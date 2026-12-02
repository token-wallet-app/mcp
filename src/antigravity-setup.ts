import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { promises as files } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

import { antigravityCliDir, antigravityWorkspace, findAntigravityCli, refreshAntigravityQuota } from './collectors/antigravity.js'
import { readStatusQuota } from './collectors/status-quota.js'
import { CONFIG_DIR } from './config.js'

const runFile = promisify(execFile)
const officialInstaller = 'https://antigravity.google/docs/getting-started'
const releaseOrigin = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
const retry = '完成后再说「帮我连接 TokenWallet」。'
const loginSteps = `如果 Antigravity CLI 提示登录，请用 IDE 中的同一 Google 账号，并完成界面上的确认。如仍未读取到额度，请在 CLI 中输入 /usage。${retry}`

async function installWindowsCli() {
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
  if (process.platform !== 'win32' || !arch) return undefined

  const manifest = await fetch(`${releaseOrigin}/manifests/windows_${arch}.json`, { signal: AbortSignal.timeout(15_000) })
  if (!manifest.ok) throw new Error('Unable to read the official Antigravity release manifest')
  const { url, sha512 } = await manifest.json() as { url?: string; sha512?: string }
  if (!url || new URL(url).protocol !== 'https:' || !sha512 || !/^[a-f\d]{128}$/i.test(sha512)) {
    throw new Error('Invalid Antigravity release manifest')
  }
  await files.mkdir(antigravityCliDir, { recursive: true })
  const staging = await files.mkdtemp(path.join(antigravityCliDir, '.tokenwallet-'))
  const download = path.join(staging, 'agy.exe')
  const installed = path.join(antigravityCliDir, 'agy.exe')
  try {
    const binary = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!binary.ok || !binary.body) throw new Error('Unable to download the official Antigravity CLI')
    await pipeline(Readable.fromWeb(binary.body as ReadableStream<Uint8Array>), fs.createWriteStream(download))
    const hash = createHash('sha512')
    for await (const chunk of fs.createReadStream(download)) hash.update(chunk)
    if (hash.digest('hex') !== sha512.toLowerCase()) throw new Error('Antigravity CLI checksum mismatch')

    try {
      // The validated binary becomes visible atomically. An existing installation takes precedence.
      await files.link(download, installed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return installed
  } finally {
    await files.unlink(download).catch(() => {})
    await files.rmdir(staging).catch(() => {})
  }
}

const statuslineModule = new URL('./statusline.js', import.meta.url).href
// Pass a whitespace-free module argument on Windows, including when the npm cache path contains spaces.
const customQuotaHome = process.env.TOKENWALLET_MCP_HOME
const setupDir = path.resolve(CONFIG_DIR, 'antigravity')
const quotaHomeAssignment = customQuotaHome ? `process.env.TOKENWALLET_MCP_HOME = ${JSON.stringify(path.resolve(CONFIG_DIR))};` : ''
const loader = Buffer.from(`${quotaHomeAssignment}await import(${JSON.stringify(statuslineModule)})`).toString('base64')
const preload = `data:text/javascript;base64,${loader}`
const statuslineCommand = `node --import ${process.platform === 'win32' ? preload : `'${preload}'`} -e 0 -- tokenwallet-statusline antigravity`
const statusLine = { type: 'command', command: statuslineCommand, enabled: true, stack_with_default: true }

async function writeSettings(file: string, value: object) {
  await files.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}`
  await files.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await files.rename(temporary, file).finally(() => files.unlink(temporary).catch(() => {}))
}

export async function configureAntigravityStatusline(file: string, overlay: string, persist = true) {
  if (!persist) {
    await writeSettings(overlay, { statusLine })
    return overlay
  }
  let settings: unknown = {}
  try {
    const source = await files.readFile(file, 'utf8')
    settings = JSON.parse(source.replace(/^\uFEFF/, ''))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') settings = null
  }
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    const config = settings as Record<string, unknown>
    const previous = config.statusLine as { command?: string; enabled?: boolean } | undefined
    const managed = previous && typeof previous.command === 'string' && (
      previous.command === 'tokenwallet-statusline antigravity' ||
      /^node --import '?data:text\/javascript;base64,[\w+/=]+'? -e 0 -- tokenwallet-statusline antigravity$/.test(previous.command)
    )
    if (previous?.command === statuslineCommand && previous.enabled !== false) return undefined
    if (previous === undefined || (managed && previous.enabled !== false)) {
      await writeSettings(file, { ...config, statusLine: { ...statusLine, ...previous, command: statuslineCommand } })
      return undefined
    }
  }
  // Use a session-only override when the user already has a custom or disabled status line.
  await writeSettings(overlay, { statusLine })
  return overlay
}

function powershellLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function shellLiteral(value: string) {
  return process.platform === 'win32' ? powershellLiteral(value) : `'${value.replaceAll("'", "'\\''")}'`
}

async function openWindowsCli(cli: string, workspace: string, settings: string | undefined) {
  const args = settings ? ` -ArgumentList @('--settings', ${powershellLiteral(`"${settings}"`)})` : ''
  const script = `Start-Process -FilePath ${powershellLiteral(cli)} -WorkingDirectory ${powershellLiteral(workspace)} -WindowStyle Normal${args} -ErrorAction Stop`
  await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 8_000,
  })
}

export function createAntigravitySetup() {
  let pending: Promise<string | undefined> | undefined
  let opened: { at: number; message: string } | undefined
  return async () => {
    if (readStatusQuota('antigravity')) return undefined
    if (opened && Date.now() - opened.at < 120_000) return opened.message
    if (!pending) {
      pending = (async () => {
        const cli = findAntigravityCli() ?? await installWindowsCli().catch(() => undefined)
        if (!cli) return `请先按官方说明安装 Antigravity CLI（agy）：${officialInstaller}\n${retry}`
        if (await refreshAntigravityQuota(cli)) return undefined
        if (!process.allowedNodeEnvironmentFlags.has('--import')) {
          return `请使用 Node.js 18.18 或更新版本，再重新启动 TokenWallet MCP。${retry}`
        }
        const overlay = await configureAntigravityStatusline(
          path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
          path.join(setupDir, 'setup-settings.json'),
          !customQuotaHome,
        ).catch(() => null)
        if (overlay === null) {
          return `已找到 Antigravity CLI，但写入状态栏配置失败。请运行 npm install -g tokenwallet-mcp@latest，然后在 CLI 的 /statusline 中设置 tokenwallet-statusline antigravity，再运行 /usage。${retry}`
        }
        const settingsArg = overlay ? ` --settings ${shellLiteral(overlay)}` : ''
        const launch = `${process.platform === 'win32' ? '& ' : ''}${shellLiteral(cli)}${settingsArg}`
        const openMessage = `状态栏已准备好。请在终端运行以下命令。\n\n\`\`\`\n${launch}\n\`\`\`\n\n${loginSteps}`
        if (process.platform !== 'win32') return openMessage
        try {
          await openWindowsCli(cli, antigravityWorkspace, overlay)
        } catch {
          return openMessage
        }
        const message = `已打开配置好状态栏的 Antigravity CLI 窗口。${loginSteps}`
        opened = { at: Date.now(), message }
        for (let attempt = 0; attempt < 8 && !readStatusQuota('antigravity'); attempt++) await delay(500)
        return message
      })().finally(() => { pending = undefined })
    }
    const message = await Promise.race([
      pending,
      delay(20_000, 'TokenWallet 正在准备本机 Antigravity CLI 并查询额度，请稍等片刻再试。', { ref: false }),
    ])
    return readStatusQuota('antigravity') ? undefined : message
  }
}
