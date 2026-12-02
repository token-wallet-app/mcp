import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

import { CONFIG_DIR } from '../config.js'
import { captureStatusQuota } from './status-quota.js'
import type { QuotaSnapshot } from './types.js'

const runFile = promisify(execFile)
const cliName = process.platform === 'win32' ? 'agy.exe' : 'agy'
const quotaProbeEnv = 'TOKENWALLET_ANTIGRAVITY_QUOTA_PROBE'
export function isAntigravityQuotaProbe() {
  return process.env[quotaProbeEnv] === '1'
}

export const antigravityCliDir = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin')
  : path.join(os.homedir(), '.local', 'bin')
export const antigravityWorkspace = path.resolve(CONFIG_DIR, 'antigravity', 'setup-workspace')

export function findAntigravityCli() {
  const dirs = [antigravityCliDir, ...(process.env.PATH ?? '').split(path.delimiter)]
  return dirs.filter(path.isAbsolute).map(dir => path.join(dir, cliName)).find(candidate => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

const usageResponse = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({
      groups: z.array(z.object({
        buckets: z.array(z.object({
          id: z.string().min(1),
          remaining_fraction: z.number().optional(),
          remaining_amount: z.number().optional(),
          reset_time: z.string().optional(),
          disabled: z.boolean().optional(),
        })),
      })),
    }),
  }),
})

export function captureAntigravityUsage(data: unknown) {
  const result = usageResponse.safeParse(data)
  if (!result.success) return null
  const buckets = result.data.command.data.groups.flatMap(group => group.buckets)
  const quota = Object.fromEntries(buckets.map(bucket => [bucket.id, bucket]))
  return captureStatusQuota('antigravity', { product: 'antigravity', quota }, 'antigravity-cli')
}

const quotaArgs = ['--print', '/usage', '--output-format', 'json']

// Give agy a hidden console on Windows so commands it launches can inherit it.
const runWindowsQuotaProbe = `
$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$start = [System.Diagnostics.ProcessStartInfo]::new($env:TOKENWALLET_AGY_EXE, '${quotaArgs.join(' ')}')
$start.UseShellExecute = $false
$start.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = $utf8
$start.StandardErrorEncoding = $utf8
$process = [System.Diagnostics.Process]::Start($start)
try {
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  if (!$process.WaitForExit(18000)) {
    $process.Kill()
    exit 1
  }
  [Console]::Out.Write($stdout.GetAwaiter().GetResult())
  [Console]::Error.Write($stderr.GetAwaiter().GetResult())
  exit $process.ExitCode
} finally {
  $process.Dispose()
}
`

function probeQuota(cli: string) {
  // Agy can load the user's MCP servers even for /usage. Propagate a marker
  // so a TokenWallet MCP it starts never starts its own quota query.
  const env = { ...process.env, [quotaProbeEnv]: '1' }
  const options = { cwd: antigravityWorkspace, env, windowsHide: true, maxBuffer: 1024 * 1024 }
  if (process.platform !== 'win32') return runFile(cli, quotaArgs, { ...options, timeout: 18_000 })
  return runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', runWindowsQuotaProbe], {
    ...options,
    env: { ...env, TOKENWALLET_AGY_EXE: cli },
    timeout: 23_000,
  })
}

let inFlight: Promise<QuotaSnapshot | null> | undefined

export async function refreshAntigravityQuota(cli = findAntigravityCli()) {
  if (!cli || isAntigravityQuotaProbe()) return null
  if (!inFlight) {
    inFlight = (async () => {
      await fs.promises.mkdir(antigravityWorkspace, { recursive: true })
      // /usage is handled by the CLI itself and does not start a model turn.
      const { stdout } = await probeQuota(cli)
      return captureAntigravityUsage(JSON.parse(stdout))
    })().catch(() => null).finally(() => { inFlight = undefined })
  }
  return inFlight
}
