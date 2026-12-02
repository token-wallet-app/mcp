import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface BoundConnection {
  cardId: string
  nodeId: string
  brand: string
  provider: string
  writeToken: string
  fingerprintSalt?: string
  connectedAt: number
  lastReportedAt?: number
}

export interface PendingSession {
  sessionId: string
  mcpCode: string
  pollToken: string
  brand: string
  provider: string
  deepLink: string
  webLink: string
  expiresAt: number
  createdAt: number
}

export interface McpConfig {
  apiBaseUrl: string
  connections: BoundConnection[]
  pendingSessions: PendingSession[]
}

const DEFAULT_API_URL =
  process.env.TOKENWALLET_API_URL || 'https://api.token-wallet.app/v1'
export const CONFIG_DIR = process.env.TOKENWALLET_MCP_HOME || path.join(os.homedir(), '.tokenwallet-mcp')
export const providerIds = ['openai', 'claude', 'gemini', 'antigravity', 'muse-code', 'xai', 'deepseek', 'openrouter', 'other'] as const
export type ProviderId = typeof providerIds[number]

function profileForProvider(provider: ProviderId): string | undefined {
  if (provider !== 'other') return undefined
  const index = process.argv.indexOf('--profile')
  if (index < 0) return undefined
  const profile = process.argv[index + 1]
  if (!profile || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(profile)) {
    throw new Error('--profile 须使用小写字母、数字、连字符或下划线。')
  }
  return profile
}

export function providerConfigDir(provider: ProviderId) {
  const dir = path.resolve(CONFIG_DIR, provider)
  const profile = profileForProvider(provider)
  return profile ? path.join(dir, 'profiles', profile) : dir
}

export function explicitProvider(): ProviderId | undefined {
  const index = process.argv.indexOf('--provider')
  const value = index < 0 ? process.env.TOKENWALLET_PROVIDER : process.argv[index + 1]
  if (index < 0 && !value) return undefined
  const provider = providerIds.find(id => id === value)
  if (!provider) throw new Error('请在本客户端的 MCP 启动参数中指定 --provider，或设置 TOKENWALLET_PROVIDER。支持：' + providerIds.join(', '))
  return provider
}

export function configuredProvider(): ProviderId {
  const provider = explicitProvider()
  if (!provider) throw new Error('请为 TokenWallet MCP 指定 --provider。支持：' + providerIds.join(', '))
  return provider
}

export function providerForClient(clientName: string | undefined): ProviderId | undefined {
  const parts = clientName?.toLowerCase().split(/[^a-z0-9]+/) ?? []
  if (parts.includes('codex')) return 'openai'
  if (parts.includes('claude')) return 'claude'
  if (parts.includes('antigravity')) return 'antigravity'
  if (parts.includes('gemini')) return 'gemini'
  if (parts.includes('muse') && parts.includes('code')) return 'muse-code'
  return undefined
}

export function getApiBaseUrl(provider = explicitProvider()): string {
  const url = process.env.TOKENWALLET_API_URL || (provider ? loadConfig(provider).apiBaseUrl : DEFAULT_API_URL)
  return url.replace(/\/+$/, '')
}

export function loadConfig(provider = configuredProvider()): McpConfig {
  const scoped = path.join(providerConfigDir(provider), 'config.json')
  const file = profileForProvider(provider) || fs.existsSync(scoped) ? scoped : path.join(CONFIG_DIR, 'config.json')
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<McpConfig>
      return {
        apiBaseUrl: parsed.apiBaseUrl || DEFAULT_API_URL,
        connections: Array.isArray(parsed.connections) ? parsed.connections.filter(c => c.brand === provider).slice(0, 1) : [],
        pendingSessions: Array.isArray(parsed.pendingSessions) ? parsed.pendingSessions.filter(s => s.brand === provider) : [],
      }
    }
  } catch {
    // Fall through to default config
  }
  return {
    apiBaseUrl: DEFAULT_API_URL,
    connections: [],
    pendingSessions: [],
  }
}

export function saveConfig(config: McpConfig, provider = configuredProvider()): void {
  const directory = providerConfigDir(provider)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
}

export function savePendingSession(session: PendingSession, provider = configuredProvider()): void {
  const cfg = loadConfig(provider)
  const now = Date.now()
  const active = cfg.pendingSessions.filter(
    (s) => s.sessionId !== session.sessionId && s.expiresAt > now,
  )
  active.unshift(session)
  cfg.pendingSessions = active.slice(0, 10)
  saveConfig(cfg, provider)
}

export function removePendingSession(sessionId: string, provider = configuredProvider()): void {
  const cfg = loadConfig(provider)
  cfg.pendingSessions = cfg.pendingSessions.filter((s) => s.sessionId !== sessionId)
  saveConfig(cfg, provider)
}

export function upsertBoundConnection(conn: BoundConnection, provider = configuredProvider()): void {
  const cfg = loadConfig(provider)
  cfg.connections = [conn]
  saveConfig(cfg, provider)
}

export function markConnectionReported(cardId: string, reportedAt = Date.now(), provider = configuredProvider()): void {
  const cfg = loadConfig(provider)
  const target = cfg.connections.find((c) => c.cardId === cardId)
  if (target) {
    target.lastReportedAt = reportedAt
    saveConfig(cfg, provider)
  }
}
