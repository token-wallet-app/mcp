import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import QRCode from 'qrcode'
import { z } from 'zod'

import {
  apiCreateMcpSession,
  apiPingNode,
  apiPollMcpSession,
  apiSubmitReport,
} from './api.js'
import { collectQuotaForBrand, type QuotaSnapshot } from './collectors/index.js'
import { customQuotaInstructions, isCustomQuotaProvider } from './collectors/custom.js'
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
import { meterSchema } from './quota-schema.js'
import { checkForUpdates, describeUpdate, packageVersion, updatePrompt } from './update.js'

type QuotaSourceGuide = {
  instructions: string
  requiresInitialQuota?: boolean
}

const quotaSources: Record<Exclude<ProviderId, 'deepseek' | 'openrouter' | 'other'>, QuotaSourceGuide> = {
  openai: {
    instructions: '在同一台电脑登录 Codex 并完成一次对话，MCP 会读取本机 Codex 会话记录里的额度。',
  },
  claude: {
    requiresInitialQuota: true,
    instructions: [
      '登录本机 Claude Code 后重试。如果仍读不到额度，可用 npm install -g tokenwallet-mcp@latest 安装采集器。',
      '在 Claude Code 的 /statusline 中配置 tokenwallet-statusline claude，并在会话中完成一次对话。',
      '官方状态栏说明：https://code.claude.com/docs/en/statusline',
    ].join('\n'),
  },
  gemini: {
    requiresInitialQuota: true,
    instructions: '在本机 Gemini CLI 中使用有 Gemini Code Assist 额度的 Google 账号登录，再重试。个人 Google AI 套餐如已迁移到 Antigravity，请在 Antigravity 中使用独立的 antigravity 配对。',
  },
  antigravity: {
    requiresInitialQuota: true,
    instructions: [
      '在 Antigravity 对话中说「帮我连接 TokenWallet」，让本机 MCP 通过官方 Antigravity CLI（agy）读取额度。',
      '如果 MCP 无法在本机运行安装或打开终端，请在同一台电脑安装 agy，用同一 Google 账号登录，在 /statusline 中设置 tokenwallet-statusline antigravity，再打开 /usage。',
      '状态栏配置说明：https://antigravity.google/docs/cli/statusline/',
    ].join('\n'),
  },
  'muse-code': {
    requiresInitialQuota: true,
    instructions: '请在本机登录 Muse Code 订阅账号（CLI 1.4.13 或更新版本），并运行 muse usage --json 确认能读到套餐额度。',
  },
  xai: {
    requiresInitialQuota: true,
    instructions: '在启动 MCP 的环境中配置具备账单读取权限的 XAI_MANAGEMENT_API_KEY，并确认 XAI_TEAM_ID。',
  },
}

function quotaSourceGuide(provider: ProviderId): QuotaSourceGuide {
  return isCustomQuotaProvider(provider) ? { instructions: customQuotaInstructions(provider) } : quotaSources[provider]
}

const pairingInstructions = [
  'When the user asks to connect or pair TokenWallet by name, including “帮我连接 TokenWallet”, “帮我连接TokenWallet”, or “连接词元钱包”, call connect_tokenwallet immediately using the configured provider. For a request that only says “帮我连接”, clarify which product the user wants to connect. Ask for the provider only if it cannot be resolved.',
  'After a successful call, show all three in the same reply: a visible scannable QR image, the clickable HTTPS pairing page, and the 8-character pairing code. Display the returned PNG or use the provided Markdown image URL. If the client cannot render images, keep the pairing page link and code visible and tell the user that the page shows the QR code directly below the code.',
  'Ask the user to scan the QR code or enter the returned code in TokenWallet and save the card. Use only the actual pairing details returned by the tool.',
  'For Antigravity, connect_tokenwallet first tries to prepare the official agy CLI and its status line on the same computer. If it reports a step still in progress or a step the user needs to do, relay that specific message. Retry when the setup is ready or the user confirms the requested step.',
  'If other providers cannot supply readings, or the user asks how their client can report quotas, call check_quota_source and use the steps for that provider. A desktop or IDE chat may use a separate local CLI for quota collection.',
  'For a custom provider, or when asked to set up automatic quota reporting to TokenWallet, call check_quota_source. For custom readings it gives the exact local quota.json path and format. Use report_quota for an immediate report or arrange for updated readings from the authorized provider to be written to that path for periodic reporting.',
  'For an existing binding with a local collector, use sync_local_quotas. Never invent quota values or reuse readings from another provider.',
].join(' ')

const activePollTimers = new Map<string, ReturnType<typeof setTimeout>>()

async function tryPollPendingSession(session: PendingSession, provider: ProviderId, onBound?: () => void): Promise<BoundConnection | null> {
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
      onBound?.()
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

function startBackgroundPoll(session: PendingSession, provider: ProviderId, onBound?: () => void) {
  stopBackgroundPoll(session.sessionId)
  const schedule = (attempt: number) => {
    const delay = attempt < 3 ? 3_000 : attempt < 6 ? 6_000 : 15_000
    const timer = setTimeout(async () => {
      if (Date.now() >= session.expiresAt) {
        removePendingSession(session.sessionId, provider)
        stopBackgroundPoll(session.sessionId)
        return
      }
      await tryPollPendingSession(session, provider, onBound)
      if (activePollTimers.get(session.sessionId) === timer) schedule(attempt + 1)
    }, Math.min(delay, Math.max(0, session.expiresAt - Date.now())))
    timer.unref()
    activePollTimers.set(session.sessionId, timer)
  }
  schedule(0)
}

async function syncAllPendingSessions(provider: ProviderId, onBound?: () => void): Promise<BoundConnection[]> {
  const cfg = loadConfig(provider)
  const newlyBound: BoundConnection[] = []
  for (const session of cfg.pendingSessions) {
    const bound = await tryPollPendingSession(session, provider, onBound)
    if (bound) newlyBound.push(bound)
  }
  return newlyBound
}

export function createTokenWalletMcpServer(
  onProviderReady?: (provider: ProviderId) => (() => void) | void,
  prepareAntigravity?: () => Promise<string | undefined>,
  refreshAntigravity?: () => Promise<QuotaSnapshot | null>,
): McpServer {
  const configured = explicitProvider()
  let selected: ProviderId | undefined
  let onBound: (() => void) | undefined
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
      onBound = onProviderReady?.(provider) || undefined
      if (onProviderReady) {
        for (const session of loadConfig(provider).pendingSessions) startBackgroundPoll(session, provider, onBound)
      }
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
    const guide = quotaSourceGuide(provider)
    const snapshot = await collectQuotaForBrand(provider).catch(() => null)
    const status = snapshot?.meters.length ? 'ready' : isCustomQuotaProvider(provider) ? 'external' : 'setup_required'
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
      const { requiresInitialQuota, instructions } = quotaSourceGuide(provider)
      let localQuota = requiresInitialQuota || !args.meters?.length ? await collectQuotaForBrand(provider) : null
      if (provider === 'antigravity' && !localQuota?.meters.length && prepareAntigravity) {
        const action = await prepareAntigravity()
        if (action) return { isError: true, content: [{ type: 'text', text: action }] }
        localQuota = await collectQuotaForBrand(provider)
      }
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
      startBackgroundPoll(pending, provider, onBound)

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
        isCustomQuotaProvider(provider) || (!localQuota && !args.meters?.length)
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
        const bound = await tryPollPendingSession(s, provider, onBound)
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
      await syncAllPendingSessions(provider, onBound)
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
        'Collect quotas from locally installed AI clients or configured custom quota sources and push them to bound TokenWallet cards.',
      inputSchema: {
        provider: providerInput,
        cardId: z.string().optional().describe('Optional specific bound cardId'),
      },
    },
    async ({ cardId, provider: requested }) => {
      const provider = getProvider(requested)
      await syncAllPendingSessions(provider, onBound)
      const cfg = loadConfig(provider)
      const baseUrl = getApiBaseUrl(provider)
      const conn = cfg.connections.find(c => c.brand === provider && (!cardId || c.cardId === cardId))
      if (!conn) return { isError: true, content: [{ type: 'text', text: '当前实例没有匹配的绑定。' }] }
      const refreshed = provider === 'antigravity' && refreshAntigravity ? await refreshAntigravity() : null
      const snapshot = refreshed ?? await collectQuotaForBrand(provider)
      if (!snapshot) return { isError: true, content: [{ type: 'text', text: quotaSourceGuide(provider).instructions }] }
      await apiSubmitReport(baseUrl, conn.writeToken, {
        plan: snapshot.plan, accountHint: snapshot.accountHint,
        observedAt: snapshot.observedAt, meters: snapshot.meters,
      })
      markConnectionReported(conn.cardId, Date.now(), provider)
      const message = provider === 'antigravity' && refreshAntigravity && !refreshed
        ? '已上报本机最后一次读取的额度。请确认官方 Antigravity CLI 仍处于登录状态，再试一次。'
        : '额度已同步至钱包。'
      return { content: [{ type: 'text', text: message }] }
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
      await syncAllPendingSessions(provider, onBound)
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
