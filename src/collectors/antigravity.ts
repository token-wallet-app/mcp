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

let inFlight: Promise<QuotaSnapshot | null> | undefined

export async function refreshAntigravityQuota(cli = findAntigravityCli()) {
  if (!cli) return null
  if (!inFlight) {
    inFlight = (async () => {
      await fs.promises.mkdir(antigravityWorkspace, { recursive: true })
      // /usage is handled by the CLI itself and does not start a model turn.
      const { stdout } = await runFile(cli, ['--print', '/usage', '--output-format', 'json'], {
        cwd: antigravityWorkspace, windowsHide: true, timeout: 18_000, maxBuffer: 1024 * 1024,
      })
      return captureAntigravityUsage(JSON.parse(stdout))
    })().catch(() => null).finally(() => { inFlight = undefined })
  }
  return inFlight
}
