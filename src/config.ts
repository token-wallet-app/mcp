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
const providerIds = ['openai', 'claude', 'gemini', 'muse-code', 'xai', 'deepseek', 'openrouter', 'other'] as const
export type ProviderId = typeof providerIds[number]

export function configuredProvider(): ProviderId {
  const index = process.argv.indexOf('--provider')
  const value = index < 0 ? process.env.TOKENWALLET_PROVIDER : process.argv[index + 1]
  const provider = providerIds.find(id => id === value)
  if (!provider) throw new Error('请在本客户端的 MCP 启动参数中指定 --provider，或设置 TOKENWALLET_PROVIDER。支持：' + providerIds.join(', '))
  return provider
}

export function getApiBaseUrl(): string {
  const cfg = loadConfig()
  return (process.env.TOKENWALLET_API_URL || cfg.apiBaseUrl || DEFAULT_API_URL).replace(/\/+$/, '')
}

export function loadConfig(): McpConfig {
  const provider = configuredProvider()
  const file = path.join(CONFIG_DIR, provider, 'config.json')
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

export function saveConfig(config: McpConfig): void {
  const directory = path.join(CONFIG_DIR, configuredProvider())
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
}

export function savePendingSession(session: PendingSession): void {
  const cfg = loadConfig()
  const now = Date.now()
  const active = cfg.pendingSessions.filter(
    (s) => s.sessionId !== session.sessionId && s.expiresAt > now,
  )
  active.unshift(session)
  cfg.pendingSessions = active.slice(0, 10)
  saveConfig(cfg)
}

export function removePendingSession(sessionId: string): void {
  const cfg = loadConfig()
  cfg.pendingSessions = cfg.pendingSessions.filter((s) => s.sessionId !== sessionId)
  saveConfig(cfg)
}

export function upsertBoundConnection(conn: BoundConnection): void {
  const cfg = loadConfig()
  cfg.connections = [conn]
  saveConfig(cfg)
}

export function markConnectionReported(cardId: string, reportedAt = Date.now()): void {
  const cfg = loadConfig()
  const target = cfg.connections.find((c) => c.cardId === cardId)
  if (target) {
    target.lastReportedAt = reportedAt
    saveConfig(cfg)
  }
}
