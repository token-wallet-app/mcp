import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenwallet-provider-test-'))
process.env.TOKENWALLET_MCP_HOME = dir
const { collectQuotaForBrand } = await import('../src/collectors/index.js')
const { captureStatusQuota } = await import('../src/collectors/status-quota.js')
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('legacy Codex launch reuses its existing binding and advertises the update prompt', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { createTokenWalletMcpServer } = await import('../src/server.js')
  const { packageVersion } = await import('../src/update.js')
  delete process.env.TOKENWALLET_PROVIDER
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ connections: [
    { brand: 'openai', provider: 'ChatGPT', cardId: 'legacy-card', nodeId: 'legacy-node',
      writeToken: 'legacy-token', connectedAt: 1 },
    { brand: 'gemini', provider: 'Gemini', cardId: 'other-card', nodeId: 'other-node',
      writeToken: 'other-token', connectedAt: 1 },
  ] }))
  let checks = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://registry.npmjs.org/tokenwallet-mcp/latest') {
      assert.equal(new Headers(init.headers).get('authorization'), null)
      checks++
      return Response.json({ version: '9.10.0' })
    }
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer legacy-token')
    return Response.json({ ok: true })
  })
  const ready: string[] = []
  const server = createTokenWalletMcpServer(provider => { ready.push(provider) })
  const client = new Client({ name: 'codex-mcp-client', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  try {
    assert.deepEqual(ready, ['openai'])
    assert.equal(checks, 1)
    const info = await client.callTool({ name: 'list_connections', arguments: {} })
    assert.ok(!info.isError)
    assert.match(JSON.stringify(info), /legacy-card/)
    assert.doesNotMatch(JSON.stringify(info), /other-card|legacy-token/)
    const update = await client.callTool({ name: 'check_tokenwallet_updates', arguments: {} })
    assert.deepEqual(update.structuredContent, {
      installedVersion: packageVersion, latestVersion: '9.10.0', updateAvailable: true,
    })
    const prompt = await client.getPrompt({ name: 'update_tokenwallet' })
    assert.match(JSON.stringify(prompt), /npx -y --prefer-online tokenwallet-mcp@latest/)
  } finally {
    await client.close()
    await server.close()
    fs.rmSync(path.join(dir, 'config.json'), { force: true })
  }
})

test('npm version checks share a lookup, refresh on demand and tolerate registry failure', async t => {
  const { createUpdateChecker } = await import('../src/update.js')
  const check = createUpdateChecker('1.9.0')
  let checks = 0
  t.mock.method(globalThis, 'fetch', async () => {
    checks++
    if (checks > 1) throw new Error('registry unavailable')
    return Response.json({ version: '1.10.0' })
  })
  const concurrent = check()
  assert.equal(check(), concurrent)
  assert.deepEqual(await concurrent, {
    installedVersion: '1.9.0', latestVersion: '1.10.0', updateAvailable: true,
  })
  assert.equal((await check()).updateAvailable, true)
  assert.equal(checks, 1)
  assert.deepEqual(await check(true), {
    installedVersion: '1.9.0', latestVersion: null, updateAvailable: false,
  })
  assert.equal(checks, 2)
})

test('Gemini MCP sees only its own binding and returns a receipt without meter values', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { createTokenWalletMcpServer } = await import('../src/server.js')
  const { configuredProvider, upsertBoundConnection, loadConfig } = await import('../src/config.js')
  delete process.env.TOKENWALLET_PROVIDER
  assert.throws(configuredProvider)
  for (const provider of ['grok', 'siliconflow', 'cursor', 'qianwen']) {
    process.env.TOKENWALLET_PROVIDER = provider
    assert.throws(configuredProvider)
  }
  const geminiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenwallet-gemini-empty-'))
  process.env.GEMINI_CLI_HOME = geminiHome
  delete process.env.GEMINI_OAUTH_TOKEN
  const foreign = { brand: 'openai', provider: 'ChatGPT', cardId: 'foreign-card',
    nodeId: 'foreign-node', writeToken: 'foreign-token', connectedAt: 1 }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ connections: [foreign] }))
  process.env.TOKENWALLET_PROVIDER = 'openai'
  upsertBoundConnection(foreign)
  process.env.TOKENWALLET_PROVIDER = 'gemini'
  assert.deepEqual(loadConfig().connections, [])
  upsertBoundConnection({ ...foreign, brand: 'gemini', provider: 'Gemini',
    cardId: 'own-card', writeToken: 'own-token' })
  let reports = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer own-token')
    if (init.body) {
      const data = JSON.parse(String(init.body))
      if (data.meters) {
        assert.equal(data.meters[0].remaining, 37.6)
        reports++
      }
    }
    return Response.json({ ok: true })
  })
  const server = createTokenWalletMcpServer()
  const client = new Client({ name: 'fixture', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  try {
    const source = await client.callTool({ name: 'check_quota_source', arguments: {} })
    assert.equal(source.structuredContent?.provider, 'gemini')
    assert.equal(source.structuredContent?.status, 'setup_required')
    assert.match(String(source.structuredContent?.instructions), /Gemini CLI/)
    const beforeCollection = await client.callTool({ name: 'connect_tokenwallet', arguments: {
      meters: [{ meterKey: 'pro', label: 'Gemini Pro', kind: 'percent', remaining: 100 }],
    } })
    assert.equal(beforeCollection.isError, true)
    assert.match(JSON.stringify(beforeCollection), /Gemini CLI/)
    captureStatusQuota('gemini', { product: 'gemini', quota: { pro: { remaining_fraction: 0.376 } } })
    for (const name of ['check_connection_status', 'list_connections', 'sync_local_quotas']) {
      const reply = await client.callTool({ name, arguments: {} })
      assert.ok(!reply.isError)
      assert.doesNotMatch(JSON.stringify(reply), /ChatGPT|foreign-|37\.6/)
    }
    for (const name of ['connect_tokenwallet', 'sync_local_quotas']) {
      const reply = await client.callTool({ name, arguments: { provider: 'openai' } })
      assert.equal(reply.isError, true)
    }
    const rejected = await client.callTool({ name: 'report_quota', arguments: {
      cardId: 'foreign-card', meters: [{ meterKey: 'pro', label: 'Gemini Pro', kind: 'percent', remaining: 12 }],
    } })
    assert.equal(rejected.isError, true)
    assert.equal(reports, 1)
  } finally {
    await client.close()
    await server.close()
    fs.rmSync(geminiHome, { recursive: true, force: true })
    delete process.env.GEMINI_CLI_HOME
    delete process.env.TOKENWALLET_PROVIDER
  }
})

test('Custom card pairing directs users to the custom card and accepts externally collected quota', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { createTokenWalletMcpServer } = await import('../src/server.js')
  process.env.TOKENWALLET_PROVIDER = 'other'
  const expiresAt = Date.now() + 60_000
  const meter = { meterKey: 'week', label: '每周额度', kind: 'percent', window: 'week', remaining: 0 }
  let reports = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/mcp/sessions')) {
      const body = JSON.parse(String(init.body))
      assert.equal(body.provider, 'other')
      assert.equal(body.displayName, 'Local Agent')
      assert.equal(body.meters, undefined)
      return Response.json({
        sessionId: 'custom-session', code: 'ABCDEFGH', pollToken: 'poll-token', provider: 'other',
        displayName: 'Local Agent', qrPayload: 'https://example.invalid/connect?provider=other&code=ABCDEFGH',
        webLink: 'https://example.invalid/connect?provider=other&code=ABCDEFGH',
        deepLink: 'tokenwallet://edit?provider=other&code=ABCDEFGH', expiresAt,
      })
    }
    if (url.endsWith('/mcp/sessions/custom-session/poll')) {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer poll-token')
      return Response.json({ status: 'authorized', cardId: 'custom-card', nodeId: 'custom-node', writeToken: 'write-token' })
    }
    assert.ok(url.endsWith('/reports'))
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer write-token')
    const [reported] = JSON.parse(String(init.body)).meters
    const { observedAt, ...reading } = reported
    assert.ok(observedAt > 0)
    assert.deepEqual(reading, meter)
    reports++
    return Response.json({ ok: true, cardId: 'custom-card' })
  })
  const server = createTokenWalletMcpServer()
  const client = new Client({ name: 'custom-agent', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  try {
    assert.match(client.getInstructions() ?? '', /帮我连接TokenWallet/)
    const prompt = await client.getPrompt({ name: 'connect_tokenwallet' })
    assert.match(JSON.stringify(prompt), /call connect_tokenwallet.*scannable QR image.*HTTPS pairing page.*8-character pairing code/)
    const pairing = await client.callTool({
      name: 'connect_tokenwallet', arguments: { displayName: 'Local Agent' },
    })
    assert.ok(!pairing.isError)
    assert.match(JSON.stringify(pairing), /添加卡片 → 自定义卡片/)
    assert.match(JSON.stringify(pairing), /report_quota/)
    const pairingUrl = 'https://example.invalid/connect?provider=other&code=ABCDEFGH'
    const qrImageUrl = 'https://example.invalid/connect/qr?provider=other&code=ABCDEFGH'
    assert.deepEqual(pairing.structuredContent, {
      pairingCode: 'ABCDEFGH', pairingUrl, qrImageUrl, expiresAt,
      deepLink: 'tokenwallet://edit?provider=other&code=ABCDEFGH',
    })
    const content = pairing.content as Array<{ type: string; data?: string; text?: string; mimeType?: string }>
    const image = content.find(item => item.type === 'image')
    assert.equal(image?.mimeType, 'image/png')
    assert.equal(Buffer.from(image?.data ?? '', 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const reply = content.find(item => item.type === 'text')?.text ?? ''
    assert.ok(reply.includes(`![TokenWallet 配对二维码](${qrImageUrl})`))
    assert.ok(reply.includes(`[打开 TokenWallet 配对页面](${pairingUrl})`))
    assert.match(reply, /配对码：ABCDEFGH/)
    assert.doesNotMatch(JSON.stringify(pairing), /poll-token/)

    const localSync = await client.callTool({ name: 'sync_local_quotas', arguments: {} })
    assert.equal(localSync.isError, true)
    assert.match(JSON.stringify(localSync), /report_quota/)
    assert.match(JSON.stringify(localSync), /quota\.json/)
    assert.equal(reports, 0)

    const report = await client.callTool({
      name: 'report_quota', arguments: { meters: [meter] },
    })
    assert.ok(!report.isError)
    assert.equal(reports, 1)

    fs.writeFileSync(path.join(dir, 'other', 'quota.json'), JSON.stringify({ observedAt: Date.now(), meters: [meter] }))
    const source = await client.callTool({ name: 'check_quota_source', arguments: {} })
    assert.equal(source.structuredContent?.status, 'ready')
    assert.equal(source.structuredContent?.source, 'custom-local')
    const collected = await client.callTool({ name: 'sync_local_quotas', arguments: {} })
    assert.ok(!collected.isError)
    assert.equal(reports, 2)
  } finally {
    await client.close()
    await server.close()
    delete process.env.TOKENWALLET_PROVIDER
  }
})

test('custom profiles have independent bindings and can run a configured read-only collector', async () => {
  const { loadConfig, providerConfigDir, upsertBoundConnection } = await import('../src/config.js')
  process.argv.push('--profile', 'example-supplier')
  try {
    assert.deepEqual(loadConfig('other').connections, [])
    const profile = providerConfigDir('other')
    assert.equal(profile, path.join(dir, 'other', 'profiles', 'example-supplier'))
    upsertBoundConnection({
      brand: 'other', provider: 'Example Supplier', cardId: 'example-card', nodeId: 'example-node',
      writeToken: 'example-token', connectedAt: Date.now(),
    }, 'other')
    assert.equal(loadConfig('other').connections[0].cardId, 'example-card')
    fs.writeFileSync(path.join(profile, 'quota-source.json'), JSON.stringify({
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({meters:[{meterKey:"balance",label:"Balance",kind:"balance",remaining:0}]}))'],
    }))
    const snapshot = await collectQuotaForBrand('other')
    assert.equal(snapshot?.meters[0].remaining, 0)
    assert.ok(snapshot && snapshot.observedAt > 0)
  } finally {
    process.argv.splice(-2)
  }
  assert.equal(loadConfig('other').connections[0]?.cardId, 'custom-card')
})

test('Gemini CLI OAuth quota collector reads Pro and Flash buckets', async t => {
  process.env.GEMINI_OAUTH_TOKEN = 'ya29.fixture'
  const stale = Date.now() - 120_000
  fs.writeFileSync(path.join(dir, 'gemini-quota.json'), JSON.stringify({
    brand: 'gemini', source: 'gemini-statusline', observedAt: stale,
    meters: [{ meterKey: 'pro', label: 'Gemini Pro', kind: 'percent', remaining: 100, observedAt: stale }],
  }))
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ya29.fixture')
    if (url.endsWith(':loadCodeAssist')) {
      return Response.json({
        cloudaicompanionProject: 'proj-123',
        paidTier: { name: 'AI Pro' },
      })
    }
    assert.ok(url.endsWith(':retrieveUserQuota'))
    assert.deepEqual(JSON.parse(String(init.body)), { project: 'proj-123' })
    return Response.json({
      buckets: [
        { modelId: 'gemini-2.5-pro', remainingFraction: 0.824, resetTime: '2026-11-25T00:00:00Z' },
        { modelId: 'gemini-2.5-flash', remainingFraction: 0.95, resetTime: '2026-11-25T00:00:00Z' },
      ],
    })
  })
  try {
    const snap = await collectQuotaForBrand('gemini')
    assert.equal(snap?.brand, 'gemini')
    assert.equal(snap?.plan, 'AI Pro')
    assert.deepEqual(
      snap?.meters.map(m => [m.meterKey, m.remaining]),
      [['pro', 82.4], ['flash', 95]],
    )
  } finally {
    delete process.env.GEMINI_OAUTH_TOKEN
    fs.unlinkSync(path.join(dir, 'gemini-quota.json'))
  }
})

test('xAI prepaid ledger cents become available USD', async t => {
  process.env.XAI_MANAGEMENT_API_KEY = 'fixture'
  process.env.XAI_TEAM_ID = 'team-a'
  let payload: unknown = { total: { val: '-2317' } }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://management-api.x.ai/v1/billing/teams/team-a/prepaid/balance')
    return Response.json(payload)
  })
  assert.equal((await collectQuotaForBrand('xai'))?.meters[0].remaining, 23.17)
  payload = { total: { val: '0' } }
  assert.equal((await collectQuotaForBrand('xai'))?.meters[0].remaining, 0)
  payload = { total: {} }
  assert.equal(await collectQuotaForBrand('xai'), null)
  assert.equal(await collectQuotaForBrand('grok'), null)
})

test('Muse Code reads subscribed local usage without starting a model turn', async () => {
  const binDir = fs.mkdtempSync(path.join(dir, 'muse-bin-'))
  const fixture = path.join(binDir, 'usage.json')
  const windows = process.platform === 'win32'
  const launcher = path.join(binDir, windows ? 'muse.cmd' : 'muse')
  const previousPath = process.env.PATH
  process.env.PATH = [binDir, previousPath].filter(Boolean).join(path.delimiter)
  process.env.TOKENWALLET_MUSE_FIXTURE = fixture
  fs.writeFileSync(launcher, windows
    ? '@echo off\r\nif not "%*"=="usage --json" exit /b 1\r\ntype "%TOKENWALLET_MUSE_FIXTURE%"\r\n'
    : '#!/bin/sh\n[ "$*" = "usage --json" ] || exit 1\ncat "$TOKENWALLET_MUSE_FIXTURE"\n',
  { mode: 0o700 })

  function setUsage(payload: unknown) {
    fs.writeFileSync(fixture, JSON.stringify({ schemaVersion: 1, ...payload as object }))
  }

  try {
    const asOfMs = Date.now()
    setUsage({ allowance: {
      tier: 'Power Usage', asOfMs,
      window: { usedPercent: 37.5, resetsAtMs: asOfMs + 60_000 },
      weekly: { usedPercent: 100, resetsAtMs: asOfMs + 86_400_000 },
    } })
    const usage = await collectQuotaForBrand('muse-code')
    assert.equal(usage?.plan, 'Power Usage')
    assert.equal(usage?.observedAt, asOfMs)
    assert.deepEqual(usage?.meters.map(m => [m.meterKey, m.window, m.remaining, m.resetsAt]), [
      ['5h', '5h', 62.5, asOfMs + 60_000],
      ['7d', 'week', 0, asOfMs + 86_400_000],
    ])

    setUsage({ allowance: { window: null, weekly: { usedPercent: 0 } } })
    assert.deepEqual((await collectQuotaForBrand('muse-code'))?.meters.map(m => [m.meterKey, m.remaining]), [
      ['7d', 100],
    ])
    setUsage({ allowance: null, reason: 'api_key' })
    assert.equal(await collectQuotaForBrand('muse-code'), null)
    setUsage({ allowance: { window: { usedPercent: -3 } } })
    assert.equal(await collectQuotaForBrand('muse-code'), null)
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    delete process.env.TOKENWALLET_MUSE_FIXTURE
  }
})

test('status lines preserve exhaustion, units and observation time without storing session payloads', async () => {
  const input = { product: 'gemini', email: 'private@example.invalid', quota: {
    pro: { remaining_fraction: 0 }, pool: { remaining_amount: 17 }, hidden: { disabled: true, remaining_fraction: 1 },
  } }
  const gem = captureStatusQuota('gemini', input)
  assert.deepEqual(gem?.meters.map(m => [m.kind, m.remaining]), [['percent', 0], ['count', 17]])
  assert.deepEqual(await collectQuotaForBrand('gemini'), JSON.parse(JSON.stringify(gem)))
  assert.ok(!fs.readFileSync(path.join(dir, 'gemini-quota.json'), 'utf8').includes('private@'))
  const reset = Math.floor(Date.now() / 1000) + 3600
  captureStatusQuota('claude', { rate_limits: { five_hour: { used_percentage: 25, resets_at: reset } } })
  const claude = await collectQuotaForBrand('claude')
  assert.equal(claude?.meters[0].remaining, 75)
  assert.equal(claude?.meters[0].resetsAt, reset * 1000)
})

test('Antigravity MCP pairs and reports from the official status line quota payload', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { upsertBoundConnection } = await import('../src/config.js')
  const { createTokenWalletMcpServer } = await import('../src/server.js')
  assert.equal(captureStatusQuota('antigravity', { product: 'gemini', quota: { pro: { remaining_fraction: 1 } } }), null)

  const resetAt = Date.now() + 60_000
  const input = {
    product: 'antigravity', plan_tier: 'Pro', email: 'private@example.invalid',
    quota: {
      'gemini-weekly': { remaining_fraction: 0, reset_time: new Date(resetAt).toISOString() },
      'gemini-5h': { remaining_fraction: 0.7633 },
      credits: { remaining_amount: 17 },
      unavailable: { remaining_fraction: 1, disabled: true },
    },
  }
  const snapshot = captureStatusQuota('antigravity', input)
  assert.equal(snapshot?.plan, 'Pro')
  assert.deepEqual(snapshot?.meters.map(meter => [meter.meterKey, meter.kind, meter.remaining, meter.resetsAt]), [
    ['gemini-weekly', 'percent', 0, resetAt], ['gemini-5h', 'percent', 76.33, undefined],
    ['credits', 'count', 17, undefined],
  ])
  assert.ok(!fs.readFileSync(path.join(dir, 'antigravity-quota.json'), 'utf8').includes('private@'))
  upsertBoundConnection({
    brand: 'antigravity', provider: 'Antigravity', cardId: 'agy-card', nodeId: 'agy-node',
    writeToken: 'agy-token', connectedAt: 1,
  }, 'antigravity')

  let paired = false
  let reported = false
  let setupCalls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('https://registry.npmjs.org/')) return Response.json({ version: '1.0.4' })
    const body = JSON.parse(String(init.body))
    assert.equal(body.plan, 'Pro')
    assert.deepEqual(body.meters, JSON.parse(JSON.stringify(snapshot?.meters)))
    assert.ok(!String(init.body).includes('private@'))
    if (url.endsWith('/mcp/sessions')) {
      paired = true
      assert.equal(body.provider, 'antigravity')
      return Response.json({
        provider: 'antigravity', displayName: 'Antigravity', code: 'AGY12345',
        sessionId: 'agy-session', pollToken: 'unused', expiresAt: Date.now() + 60_000,
        deepLink: 'tokenwallet://edit?provider=antigravity&code=AGY12345',
        webLink: 'https://example.invalid/connect?provider=antigravity&code=AGY12345',
        qrPayload: 'https://example.invalid/connect?provider=antigravity&code=AGY12345',
      })
    }
    assert.ok(url.endsWith('/reports'))
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer agy-token')
    assert.equal(body.observedAt, snapshot?.observedAt)
    reported = true
    return Response.json({ ok: true })
  })

  const pathToCache = path.join(dir, 'antigravity-quota.json')
  const antigravityCache = fs.readFileSync(pathToCache)
  const server = createTokenWalletMcpServer(undefined, async () => {
    setupCalls++
    if (setupCalls === 1) return '请在已打开的 CLI 中确认 Google 登录。'
    fs.writeFileSync(pathToCache, antigravityCache)
  })
  const client = new Client({ name: 'antigravity-cli', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  try {
    fs.unlinkSync(pathToCache)
    const missing = await client.callTool({ name: 'check_quota_source', arguments: {} })
    assert.equal(missing.structuredContent?.status, 'setup_required')
    assert.match(String(missing.structuredContent?.instructions), /tokenwallet-statusline antigravity/)
    assert.match(String(missing.structuredContent?.instructions), /\/usage/)
    assert.equal(setupCalls, 0)
    const needsLogin = await client.callTool({ name: 'connect_tokenwallet', arguments: {} })
    assert.equal(needsLogin.isError, true)
    assert.match(JSON.stringify(needsLogin.content), /确认 Google 登录/)
    assert.equal(setupCalls, 1)
    assert.equal(paired, false)
    const pair = await client.callTool({ name: 'connect_tokenwallet', arguments: {} })
    assert.equal(pair.structuredContent?.pairingCode, 'AGY12345')
    assert.equal(paired, true)
    assert.equal(setupCalls, 2)
    const source = await client.callTool({ name: 'check_quota_source', arguments: {} })
    assert.equal(source.structuredContent?.provider, 'antigravity')
    assert.equal(source.structuredContent?.status, 'ready')
    assert.equal(source.structuredContent?.source, 'antigravity-statusline')
    assert.doesNotMatch(JSON.stringify(source), /76\.33|private@example/)
    const sync = await client.callTool({ name: 'sync_local_quotas', arguments: {} })
    assert.ok(!sync.isError, JSON.stringify(sync))
    assert.equal(reported, true)
    const readyPair = await client.callTool({ name: 'connect_tokenwallet', arguments: {} })
    assert.equal(readyPair.structuredContent?.pairingCode, 'AGY12345')
    assert.equal(setupCalls, 2)
  } finally {
    await client.close()
    await server.close()
  }
})

test('Antigravity setup adds a status line, preserves customization and remains safe to retry', async () => {
  const { configureAntigravityStatusline } = await import('../src/antigravity-setup.js')
  const settings = path.join(dir, 'agy-settings.json')
  const overlay = path.join(dir, 'agy-setup-overlay.json')
  fs.writeFileSync(settings, JSON.stringify({ theme: 'dark' }))
  assert.equal(await configureAntigravityStatusline(settings, overlay), undefined)
  const configured = fs.readFileSync(settings, 'utf8')
  assert.equal(JSON.parse(configured).theme, 'dark')
  assert.match(JSON.parse(configured).statusLine.command, /-e 0 -- tokenwallet-statusline antigravity$/)
  assert.equal(await configureAntigravityStatusline(settings, overlay), undefined)
  assert.equal(fs.readFileSync(settings, 'utf8'), configured)

  const custom = JSON.stringify({ statusLine: { type: 'command', command: 'my-existing-statusline' } })
  fs.writeFileSync(settings, custom)
  assert.equal(await configureAntigravityStatusline(settings, overlay), overlay)
  assert.equal(fs.readFileSync(settings, 'utf8'), custom)
  assert.equal(JSON.parse(fs.readFileSync(overlay, 'utf8')).statusLine.command, JSON.parse(configured).statusLine.command)
})

test('Antigravity reads separate quota windows from the headless usage command', async () => {
  const { captureAntigravityUsage } = await import('../src/collectors/antigravity.js')
  assert.equal(captureAntigravityUsage({ status: 'SUCCESS', response: 'ordinary model output' }), null)
  const reset = new Date(Date.now() + 60_000)
  const snapshot = captureAntigravityUsage({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: { groups: [
        { buckets: [
          { id: 'gemini-weekly', remaining_fraction: 0.7636, reset_time: reset.toISOString() },
          { id: 'gemini-5h', remaining_fraction: 0.9401 },
        ] },
        { buckets: [
          { id: '3p-weekly', remaining_fraction: 0 },
          { id: '3p-5h', remaining_fraction: 1, disabled: true },
        ] },
      ] },
    },
  })
  assert.equal(snapshot?.source, 'antigravity-cli')
  assert.deepEqual(snapshot?.meters.map(meter => [meter.meterKey, meter.remaining, meter.resetsAt]), [
    ['gemini-weekly', 76.36, reset.getTime()], ['gemini-5h', 94.01, undefined], ['3p-weekly', 0, undefined],
  ])
})

test('Antigravity quota probes cannot start a nested query', async () => {
  const { antigravityWorkspace, refreshAntigravityQuota } = await import('../src/collectors/antigravity.js')
  const marker = 'TOKENWALLET_ANTIGRAVITY_QUOTA_PROBE'
  const previous = process.env[marker]
  process.env[marker] = '1'
  try {
    assert.equal(await refreshAntigravityQuota(process.execPath), null)
    assert.equal(fs.existsSync(antigravityWorkspace), false)
  } finally {
    if (previous === undefined) delete process.env[marker]
    else process.env[marker] = previous
  }
})
