import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import QRCode from 'qrcode'
import { z } from 'zod'

import {
  apiCreateMcpSession,
  apiPingNode,
  apiPollMcpSession,
  apiSubmitReport,
} from './api.js'
import { collectQuotaForBrand } from './collectors/index.js'
import {
  explicitProvider,
  getApiBaseUrl,
  loadConfig,
  markConnectionReported,
  providerForClient,
  providerIds,
  removePendingSession,
  savePendingSession,
  upsertBoundConnection,
  type BoundConnection,
  type PendingSession,
  type ProviderId,
} from './config.js'
import { checkForUpdates, describeUpdate, packageVersion, updatePrompt } from './update.js'

type QuotaSourceGuide = {
  method: 'local' | 'external'
  instructions: string
  requiresInitialQuota?: boolean
}

const quotaSources: Record<ProviderId, QuotaSourceGuide> = {
  openai: {
    method: 'local',
    instructions: '在同一台电脑登录 Codex 并完成一次对话，MCP 会读取本机 Codex 会话记录里的额度。',
  },
  claude: {
    method: 'local', requiresInitialQuota: true,
    instructions: '登录本机 Claude Code，或设置 Claude statusLine 采集器并完成一个回合。',
  },
  gemini: {
    method: 'local', requiresInitialQuota: true,
    instructions: '在本机登录仍支持账户额度查询的 Gemini CLI，或配置 Gemini CLI statusLine。个人 Google AI 套餐如已迁移到 Antigravity，请使用独立的 antigravity 配对。',
  },
  antigravity: {
    method: 'local', requiresInitialQuota: true,
    instructions: [
      'Antigravity IDE 或 App 对话框可以发起配对。额度由同一台电脑上的官方 Antigravity CLI（agy）提供。',
      '1. 在 Antigravity 的 MCP 配置中用 --provider antigravity 启动 TokenWallet。',
      '2. 用同一个 Google 账号登录 agy。在官方 CLI 的 /statusline 中设置 tokenwallet-statusline antigravity。该命令随 TokenWallet MCP 的 npm 包安装。',
      '3. 在 agy 对话中运行 /usage 刷新额度，随后再次调用 connect_tokenwallet 或 sync_local_quotas。',
      '状态栏配置说明：https://antigravity.google/docs/cli/statusline/',
    ].join('\n'),
  },
  'muse-code': {
    method: 'local', requiresInitialQuota: true,
    instructions: '请在本机登录 Muse Code 订阅账号（CLI 1.4.13 或更新版本），并运行 muse usage --json 确认能读到套餐额度。',
  },
  xai: {
    method: 'local', requiresInitialQuota: true,
    instructions: '在启动 MCP 的环境中配置具备账单读取权限的 XAI_MANAGEMENT_API_KEY，并确认 XAI_TEAM_ID。',
  },
  deepseek: {
    method: 'external',
    instructions: 'DeepSeek 可在钱包中用 API 密钥直接查询。通过 MCP 时，由客户端从已授权的来源读取实际余额，再用 report_quota 上报。',
  },
  openrouter: {
    method: 'external',
    instructions: 'OpenRouter 可在钱包中用 API 密钥直接查询。通过 MCP 时，由客户端从已授权的来源读取真实额度，再用 report_quota 上报。',
  },
  other: {
    method: 'external',
    instructions: '自定义卡片由客户端从已授权的额度来源读取真实余量，再调用 report_quota 上报。',
  },
}

const pairingInstructions = [
  'When the user asks to connect or pair TokenWallet, including “帮我连接TokenWallet” or “连接词元钱包”, call connect_tokenwallet immediately using the configured provider. Ask for the provider only if it cannot be resolved.',
  'After a successful call, show all three in the same reply: a visible scannable QR image, the clickable HTTPS pairing page, and the 8-character pairing code. Display the returned PNG or use the provided Markdown image URL. If the client cannot render images, keep the pairing page link and code visible and tell the user that the page shows the QR code directly below the code.',
  'Ask the user to scan the QR code or enter the returned code in TokenWallet and save the card. Use only the actual pairing details returned by the tool.',
  'If pairing or syncing fails because readings are missing, or the user asks how their client can report quotas, call check_quota_source for this provider and give its concrete setup steps. A desktop or IDE chat may use a separate local CLI for quota collection. For Antigravity, the quota comes from the official agy CLI status line on the same computer. A chat that cannot read quotas directly can still call TokenWallet tools.',
  'For an existing binding with a local collector, use sync_local_quotas. Use report_quota for externally collected readings only when their values come from an actual authorized source. Never invent quota values or reuse readings from another provider.',
].join(' ')

const meterSchema = z.object({
  meterKey: z.string().min(1).describe('Unique meter key, e.g. "5h", "7d", "balance:USD"'),
  product: z.string().optional().describe('Product identifier, e.g. "chatgpt", "codex", "claude-code"'),
  label: z.string().min(1).describe('Human-readable label, e.g. "5 小时", "每周额度", "可用余额"'),
  kind: z.enum(['percent', 'count', 'balance']).describe('"percent" for 0-100% quotas, "balance" for currency/credits'),
  window: z.enum(['5h', 'day', 'week', 'month', 'rolling']).optional(),
  modelGroup: z.string().optional(),
  remaining: z.number().describe('Remaining amount or percentage (0-100)'),
  total: z.number().optional().describe('Total quota if applicable (e.g. 100 for percent)'),
  unit: z.string().optional().describe('Unit such as "%", "USD", "CNY", "credits"'),
  resetsAt: z.number().optional().describe('Reset timestamp in epoch milliseconds'),
})

const activePollTimers = new Map<string, ReturnType<typeof setTimeout>>()

async function tryPollPendingSession(session: PendingSession, provider: ProviderId): Promise<BoundConnection | null> {
  const baseUrl = getApiBaseUrl(provider)
  try {
    const res = await apiPollMcpSession(baseUrl, session.sessionId, session.pollToken)
    if (res.status === 'authorized' && res.writeToken && res.cardId && res.nodeId) {
      const bound: BoundConnection = {
        cardId: res.cardId,
        nodeId: res.nodeId,
        brand: session.brand,
        provider: session.provider,
        writeToken: res.writeToken,
        fingerprintSalt: res.fingerprintSalt,
        connectedAt: Date.now(),
      }
      upsertBoundConnection(bound, provider)
      removePendingSession(session.sessionId, provider)
      stopBackgroundPoll(session.sessionId)
      return bound
    }
    if (res.status === 'expired') {
      removePendingSession(session.sessionId, provider)
      stopBackgroundPoll(session.sessionId)
    }
  } catch {
    // Ignore transient network errors during background polling
  }
  return null
}

function stopBackgroundPoll(sessionId: string) {
  const timer = activePollTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    activePollTimers.delete(sessionId)
  }
}

function startBackgroundPoll(session: PendingSession, provider: ProviderId) {
  stopBackgroundPoll(session.sessionId)
  const schedule = (attempt: number) => {
    const delay = attempt < 3 ? 3_000 : attempt < 6 ? 6_000 : 15_000
    const timer = setTimeout(async () => {
      if (Date.now() >= session.expiresAt) {
        removePendingSession(session.sessionId, provider)
        stopBackgroundPoll(session.sessionId)
        return
      }
      await tryPollPendingSession(session, provider)
      if (activePollTimers.get(session.sessionId) === timer) schedule(attempt + 1)
    }, Math.min(delay, Math.max(0, session.expiresAt - Date.now())))
    timer.unref()
    activePollTimers.set(session.sessionId, timer)
  }
  schedule(0)
}

async function syncAllPendingSessions(provider: ProviderId): Promise<BoundConnection[]> {
  const cfg = loadConfig(provider)
  const newlyBound: BoundConnection[] = []
  for (const session of cfg.pendingSessions) {
    const bound = await tryPollPendingSession(session, provider)
    if (bound) newlyBound.push(bound)
  }
  return newlyBound
}

export function createTokenWalletMcpServer(onProviderReady?: (provider: ProviderId) => void): McpServer {
  const configured = explicitProvider()
  let selected: ProviderId | undefined
  const server = new McpServer({
    name: 'tokenwallet-mcp',
    version: packageVersion,
  }, { capabilities: { logging: {} }, instructions: pairingInstructions })
  const providerInput = (configured ? z.literal(configured) : z.enum(providerIds)).optional()
    .describe('Provider for this instance. Required only when the client cannot be identified automatically.')
  const resolveProvider = (requested?: ProviderId) => {
    const provider = selected ?? configured ?? providerForClient(server.server.getClientVersion()?.name) ?? requested
    if (!provider) throw new Error('请在工具参数中指定 provider，或在 MCP 配置中指定 --provider。')
    if (requested && requested !== provider) throw new Error(`当前 MCP 已使用 ${provider}，请确认 provider。`)
    return provider
  }
  const getProvider = (requested?: ProviderId) => {
    const provider = resolveProvider(requested)
    if (!selected) {
      selected = provider
      onProviderReady?.(provider)
    }
    return provider
  }
  server.server.oninitialized = () => {
    if (configured || providerForClient(server.server.getClientVersion()?.name)) getProvider()
    void checkForUpdates().then((status) => {
      if (status.updateAvailable) {
        return server.sendLoggingMessage({ level: 'notice', logger: 'tokenwallet-mcp', data: describeUpdate(status) })
      }
    }).catch(() => {})
  }

  server.registerTool('check_tokenwallet_updates', {
    title: 'Check for TokenWallet MCP updates',
    description: 'Compare the running version with the latest stable npm release. Use when asked to check, upgrade, or update TokenWallet MCP.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const status = await checkForUpdates(true)
    return { content: [{ type: 'text', text: describeUpdate(status) }], structuredContent: { ...status } }
  })

  server.registerPrompt('update_tokenwallet', {
    title: 'Update TokenWallet MCP',
    description: 'Upgrade the existing TokenWallet MCP without pinning a version, preserving provider and connection settings.',
  }, () => ({ messages: [{ role: 'user', content: { type: 'text', text: updatePrompt } }] }))

  server.registerPrompt('connect_tokenwallet', {
    title: 'Connect TokenWallet / 连接词元钱包',
    description: 'Create a pairing session and show its QR code, clickable pairing page, and 8-character code.',
  }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: pairingInstructions } }],
  }))

  server.registerTool('check_quota_source', {
    title: 'Check the TokenWallet quota source',
    description: 'Check how this provider supplies quota readings and get exact setup steps when pairing or syncing cannot find them. Does not create a pairing or report quota.',
    inputSchema: { provider: providerInput },
    outputSchema: {
      provider: z.enum(providerIds),
      status: z.enum(['ready', 'setup_required', 'external']),
      source: z.string().optional(),
      instructions: z.string(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ provider: requested }) => {
    const provider = resolveProvider(requested)
    const guide = quotaSources[provider]
    const snapshot = guide.method === 'local' ? await collectQuotaForBrand(provider).catch(() => null) : null
    const status = guide.method === 'external' ? 'external' : snapshot?.meters.length ? 'ready' : 'setup_required'
    const message = status === 'ready'
      ? '已读取额度。可调用 connect_tokenwallet 配对，或用 sync_local_quotas 更新已绑定卡片。'
      : status === 'external' ? '此供应商使用外部额度来源。' : '目前未读取到本机额度。'
    return {
      content: [{ type: 'text', text: `${message}\n${guide.instructions}` }],
      structuredContent: { provider, status, source: snapshot?.source, instructions: guide.instructions },
    }
  })

  server.registerTool(
    'connect_tokenwallet',
    {
      title: 'Connect to TokenWallet App',
      description: pairingInstructions,
      outputSchema: {
        pairingCode: z.string(),
        pairingUrl: z.string().url(),
        qrImageUrl: z.string().url(),
        deepLink: z.string().url(),
        expiresAt: z.number(),
      },
      inputSchema: {
        provider: providerInput,
        displayName: z.string().optional().describe('Optional card display name'),
        nodeLabel: z.string().optional().describe('Friendly name for this client/machine, e.g. "MacBook ChatGPT"'),
        source: z.string().optional().describe('Client source identifier, e.g. "chatgpt", "codex", "claude-code", "gemini-cli"'),
        plan: z.string().optional().describe('Subscription plan name, e.g. "Plus", "Pro", "AI Pro"'),
        accountHint: z.string().optional().describe('Optional masked account hint, e.g. "u***@gmail.com"'),
        meters: z.array(meterSchema).optional().describe('Optional initial quota meters to populate immediately upon scan'),
      },
    },
    async (args) => {
      const provider = getProvider(args.provider)
      const updateCheck = checkForUpdates()
      const baseUrl = getApiBaseUrl(provider)
      const { requiresInitialQuota, instructions } = quotaSources[provider]
      const localQuota = requiresInitialQuota || !args.meters?.length ? await collectQuotaForBrand(provider) : null
      if (requiresInitialQuota && !localQuota?.meters.length) {
        return { isError: true, content: [{ type: 'text', text: `目前未读取到本机额度。\n${instructions}` }] }
      }
      const created = await apiCreateMcpSession(baseUrl, {
        provider,
        displayName: args.displayName,
        nodeLabel: args.nodeLabel,
        source: args.source ?? localQuota?.source ?? 'mcp',
        plan: args.plan ?? localQuota?.plan,
        accountHint: args.accountHint ?? localQuota?.accountHint,
        meters: localQuota?.meters ?? args.meters,
      })

      if (created.provider !== provider) throw new Error('中转服务返回了不同的供应商，请检查服务版本。')
      const pending: PendingSession = {
        sessionId: created.sessionId,
        mcpCode: created.code,
        pollToken: created.pollToken,
        brand: created.provider,
        provider: created.displayName,
        deepLink: created.deepLink,
        webLink: created.webLink,
        expiresAt: created.expiresAt,
        createdAt: Date.now(),
      }
      savePendingSession(pending, provider)
      startBackgroundPoll(pending, provider)

      const qrDataUrl = await QRCode.toDataURL(created.qrPayload, {
        width: 320,
        margin: 4,
      })
      const base64Png = qrDataUrl.replace(/^data:image\/png;base64,/, '')
      const qrImage = new URL('/connect/qr', created.webLink)
      qrImage.search = new URLSearchParams({ provider: created.provider, code: created.code }).toString()
      const qrImageUrl = qrImage.href
      const expiresInMin = Math.max(1, Math.round((created.expiresAt - Date.now()) / 60_000))
      const cardLabel = provider === 'other' ? '自定义卡片' : created.displayName

      const update = await updateCheck
      const summary = [
        `请在 TokenWallet App 中打开「添加卡片 → ${cardLabel} → 扫描二维码」，或手动输入配对码。有效期约 ${expiresInMin} 分钟。`,
        '',
        `![TokenWallet 配对二维码](${qrImageUrl})`,
        `[打开 TokenWallet 配对页面](${created.webLink})`,
        `配对码：${created.code}`,
        '',
        provider === 'other' || (!localQuota && !args.meters?.length)
          ? instructions
          : '',
        '配对页面在配对码下方也会显示二维码。扫码或输入配对码后，可调用 `check_connection_status` 确认连接。',
        ...(update.updateAvailable ? ['', describeUpdate(update)] : []),
      ].join('\n')

      return {
        structuredContent: {
          pairingCode: created.code,
          pairingUrl: created.webLink,
          qrImageUrl,
          deepLink: created.deepLink,
          expiresAt: created.expiresAt,
        },
        content: [
          {
            type: 'image',
            data: base64Png,
            mimeType: 'image/png',
          },
          {
            type: 'text',
            text: summary,
          },
        ],
      }
    },
  )

  server.registerTool(
    'check_connection_status',
    {
      title: 'Check TokenWallet Connection Status',
      description: 'Poll pending QR pairing sessions and report currently connected TokenWallet cards.',
      inputSchema: {
        provider: providerInput,
        sessionId: z.string().optional().describe('Optional specific pending sessionId to poll'),
      },
    },
    async ({ sessionId, provider: requested }) => {
      const provider = getProvider(requested)
      const cfg = loadConfig(provider)
      const targets = sessionId
        ? cfg.pendingSessions.filter((s) => s.sessionId === sessionId)
        : cfg.pendingSessions
      const newlyBound: BoundConnection[] = []
      for (const s of targets) {
        const bound = await tryPollPendingSession(s, provider)
        if (bound) newlyBound.push(bound)
      }

      const updated = loadConfig(provider)
      const lines: string[] = []
      if (newlyBound.length > 0) {
        lines.push(`新完成绑定 ${newlyBound.length} 张卡片：`)
        for (const c of newlyBound) {
          lines.push(`- ${c.provider} (${c.brand}) · cardId=${c.cardId}`)
        }
      } else if (updated.pendingSessions.length > 0) {
        lines.push(`仍有 ${updated.pendingSessions.length} 个等待扫码的会话（最新连接码：${updated.pendingSessions[0].mcpCode}）。`)
      } else {
        lines.push('当前没有等待中的扫码会话。')
      }

      lines.push('')
      lines.push(`已绑定卡片总数：${updated.connections.length}`)
      for (const c of updated.connections) {
        lines.push(`- ${c.provider} (${c.brand}) · cardId=${c.cardId}`)
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
      }
    },
  )

  server.registerTool(
    'report_quota',
    {
      title: 'Report Quota to TokenWallet',
      description: 'Report quota or balance values already read from an authorized source. Use sync_local_quotas for providers with a local collector.',
      inputSchema: {
        cardId: z.string().optional().describe('Target cardId; may be omitted when exactly one card matches'),
        provider: providerInput,
        plan: z.string().optional().describe('Optional updated plan name, e.g. "Plus", "Pro"'),
        accountHint: z.string().optional().describe('Optional masked account hint'),
        meters: z.array(meterSchema).min(1).describe('One or more quota meters to report'),
      },
    },
    async (args) => {
      const provider = getProvider(args.provider)
      await syncAllPendingSessions(provider)
      const cfg = loadConfig(provider)
      const matches = cfg.connections.filter((c) => (!args.cardId || args.cardId === c.cardId) && provider === c.brand)
      const conn = matches.length === 1 ? matches[0] : undefined

      if (!conn) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: '请用 list_connections 查看卡片，并指定正确的 cardId 后重试。',
            },
          ],
        }
      }

      const baseUrl = getApiBaseUrl(provider)
      const now = Date.now()
      const res = await apiSubmitReport(baseUrl, conn.writeToken, {
        plan: args.plan,
        accountHint: args.accountHint,
        observedAt: now,
        meters: args.meters.map((m) => ({
          ...m,
          observedAt: now,
        })),
      })
      markConnectionReported(conn.cardId, now, provider)

      return {
        content: [
          {
            type: 'text',
            text: `已上报 ${conn.provider}（cardId=${res.cardId}）最新额度，同步完成。`,
          },
        ],
      }
    },
  )

  server.registerTool(
    'sync_local_quotas',
    {
      title: 'Sync Real Local AI Client Quotas',
      description:
        'Collect remaining quotas from locally installed AI clients (Codex CLI, Claude Code, Gemini CLI, Antigravity CLI, Muse Code, xAI) and push updates to bound TokenWallet cards.',
      inputSchema: {
        provider: providerInput,
        cardId: z.string().optional().describe('Optional specific bound cardId'),
      },
    },
    async ({ cardId, provider: requested }) => {
      const provider = getProvider(requested)
      await syncAllPendingSessions(provider)
      const cfg = loadConfig(provider)
      const baseUrl = getApiBaseUrl(provider)
      const conn = cfg.connections.find(c => c.brand === provider && (!cardId || c.cardId === cardId))
      if (!conn) return { isError: true, content: [{ type: 'text', text: '当前实例没有匹配的绑定。' }] }
      const snapshot = await collectQuotaForBrand(provider)
      if (!snapshot) return { isError: true, content: [{ type: 'text', text: quotaSources[provider].instructions }] }
      await apiSubmitReport(baseUrl, conn.writeToken, {
        plan: snapshot.plan, accountHint: snapshot.accountHint,
        observedAt: snapshot.observedAt, meters: snapshot.meters,
      })
      markConnectionReported(conn.cardId, Date.now(), provider)
      return { content: [{ type: 'text', text: '额度已同步至钱包。' }] }
    },
  )

  server.registerTool(
    'list_connections',
    {
      title: 'List Connected TokenWallet Cards',
      description: 'List all locally bound TokenWallet cards and verify their node connectivity.',
      inputSchema: { provider: providerInput },
    },
    async ({ provider: requested }) => {
      const provider = getProvider(requested)
      await syncAllPendingSessions(provider)
      const cfg = loadConfig(provider)
      if (cfg.connections.length === 0) {
        return {
          content: [{ type: 'text', text: '当前没有已绑定的 TokenWallet 卡片。可调用 `connect_tokenwallet` 开始绑定。' }],
        }
      }
      const baseUrl = getApiBaseUrl(provider)
      const lines: string[] = [`API 地址：${baseUrl}`, `已绑定卡片 (${cfg.connections.length})：`]
      for (const conn of cfg.connections) {
        let status = 'online'
        try {
          await apiPingNode(baseUrl, conn.writeToken)
        } catch (err) {
          status = `error: ${err instanceof Error ? err.message : 'unreachable'}`
        }
        lines.push(`- ${conn.provider} (${conn.brand}) · cardId=${conn.cardId} · 状态=${status}`)
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
      }
    },
  )

  return server
}
