#!/usr/bin/env node
import { timingSafeEqual, createHash } from 'node:crypto'
import http from 'node:http'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

import { createAntigravitySetup } from './antigravity-setup.js'
import { apiSubmitReport } from './api.js'
import { isAntigravityQuotaProbe, refreshAntigravityQuota } from './collectors/antigravity.js'
import { collectQuotaForBrand } from './collectors/index.js'
import { explicitProvider, getApiBaseUrl, loadConfig, markConnectionReported, type ProviderId } from './config.js'
import { createTokenWalletMcpServer } from './server.js'

function parseArgs() {
  const argv = process.argv.slice(2)
  const useHttp = argv.includes('--http') || process.env.MCP_TRANSPORT === 'http'
  const portIdx = argv.indexOf('--port')
  const port =
    (portIdx >= 0 && Number(argv[portIdx + 1])) ||
    Number(process.env.PORT) ||
    8788
  return { useHttp, port }
}

function startLocalAutoReporter(provider: ProviderId) {
  if (provider === 'antigravity' && isAntigravityQuotaProbe()) return
  const lastFingerprintByCard = new Map<string, string>()
  const tick = async () => {
    try {
      const cfg = loadConfig(provider)
      if (cfg.connections.length === 0) return
      const baseUrl = getApiBaseUrl(provider)
      const [conn] = cfg.connections
      const fresh = provider === 'antigravity' ? await refreshAntigravityQuota() : null
      const snap = fresh ?? await collectQuotaForBrand(provider)
      if (!snap?.meters.length) return
      const sig = JSON.stringify(
        [
          snap.plan, snap.accountHint,
          [...snap.meters].sort((a, b) => a.meterKey.localeCompare(b.meterKey)).map((m) => [
            m.meterKey, m.product, m.label, m.kind, m.window, m.modelGroup,
            m.remaining, m.total, m.unit, m.resetsAt, m.observedAt ?? snap.observedAt,
          ]),
        ],
      )
      const connection = JSON.stringify([baseUrl, conn.nodeId, conn.cardId])
      if (lastFingerprintByCard.get(connection) === sig) return
      const result = await apiSubmitReport(baseUrl, conn.writeToken, {
        plan: snap.plan,
        accountHint: snap.accountHint,
        observedAt: snap.observedAt,
        meters: snap.meters,
      }).catch(() => null)
      if (!result) return
      markConnectionReported(conn.cardId, Date.now(), provider)
      lastFingerprintByCard.clear()
      lastFingerprintByCard.set(connection, sig)
    } catch {
      // Ignore transient network errors during background sync
    }
  }
  let active: Promise<void> | undefined
  const sync = () => active ??= tick().finally(() => { active = undefined })
  const run = async () => {
    await sync()
    setTimeout(() => void run(), 60_000 + Math.floor(Math.random() * 3_000)).unref()
  }
  void run()
  return () => { void (active ? active.then(sync) : sync()) }
}

async function startStdio() {
  const server = createTokenWalletMcpServer(startLocalAutoReporter, createAntigravitySetup(), refreshAntigravityQuota)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error(`[tokenwallet-mcp] stdio ready (API: ${getApiBaseUrl()})`)
}

async function startHttp(port: number) {
  const secret = process.env.TOKENWALLET_HTTP_TOKEN?.trim()
  if (!secret) throw new Error('HTTP MCP 需要为此实例设置独立 TOKENWALLET_HTTP_TOKEN，并在客户端使用 Bearer 认证。')
  const digest = (s: string) => createHash('sha256').update(s).digest()
  const expected = digest('Bearer ' + secret)
  const httpServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const acceptHeader = String(req.headers.accept || '')
    const isBrowserHealthCheck =
      req.method === 'GET' &&
      (pathname === '/health' || (pathname === '/' && !acceptHeader.includes('text/event-stream')))

    if (isBrowserHealthCheck) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          ok: true,
          service: 'tokenwallet-mcp',
          transport: 'streamable-http',
          mcpEndpoint: '/',
          apiBaseUrl: getApiBaseUrl(),
        }),
      )
      return
    }

    if (pathname === '/' || pathname === '/mcp') {
      if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' })
        res.end()
        return
      }
      try {
        const server = createTokenWalletMcpServer()
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        })
        res.on('close', () => {
          void transport.close()
          void server.close()
        })
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch (err) {
        console.error('[tokenwallet-mcp] HTTP error:', err)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Internal server error' }))
        }
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Not Found. Use / or /mcp for Streamable HTTP MCP.' }))
  })

  const host = process.env.HOST || '0.0.0.0'
  httpServer.listen(port, host, () => {
    console.log(`[tokenwallet-mcp] Streamable HTTP listening on http://${host}:${port}/mcp`)
    console.log(`[tokenwallet-mcp] TokenWallet API: ${getApiBaseUrl()}`)
  })
}

explicitProvider()
const { useHttp, port } = parseArgs()
if (useHttp) {
  await startHttp(port)
} else {
  await startStdio()
}
