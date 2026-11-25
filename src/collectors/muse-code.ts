import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'

import type { MeterReportItem } from '../api.js'
import { type QuotaSnapshot, toRemainingPercent } from './types.js'

const runFile = promisify(execFile)
const allowanceWindow = z.object({
  usedPercent: z.number().min(0).max(100),
  resetsAtMs: z.number().int().positive().nullish(),
})
const usageResponse = z.object({
  allowance: z.object({
    tier: z.string().trim().nullish(),
    window: allowanceWindow.nullish(),
    weekly: allowanceWindow.nullish(),
    asOfMs: z.number().int().positive().nullish(),
  }).nullish(),
})

export async function collectMuseCodeQuota(): Promise<QuotaSnapshot | null> {
  try {
    const windows = process.platform === 'win32'
    // The Windows installer puts a muse.cmd launcher on PATH.
    const command = windows ? process.env.ComSpec || 'cmd.exe' : 'muse'
    const args = windows ? ['/d', '/c', 'muse', 'usage', '--json'] : ['usage', '--json']
    const { stdout } = await runFile(command, args, {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    })
    const response = usageResponse.safeParse(JSON.parse(stdout))
    if (!response.success || !response.data.allowance) return null

    const { tier, window, weekly, asOfMs } = response.data.allowance
    const observedAt = asOfMs ?? Date.now()
    const meters: MeterReportItem[] = []
    const periods = [
      { reading: window, meterKey: '5h', period: '5h', label: '5 小时' },
      { reading: weekly, meterKey: '7d', period: 'week', label: '每周额度' },
    ] as const
    for (const { reading, meterKey, period, label } of periods) {
      if (!reading) continue
      const remaining = toRemainingPercent(reading.usedPercent)
      if (remaining === undefined) continue
      meters.push({
        meterKey, product: 'muse-code', label, kind: 'percent', window: period,
        remaining, total: 100, unit: '%', resetsAt: reading.resetsAtMs ?? undefined, observedAt,
      })
    }
    if (!meters.length) return null
    return { brand: 'muse-code', source: 'muse-code', plan: tier || undefined, meters, observedAt }
  } catch {
    return null
  }
}
