import fs from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR } from '../config.js'
import { toEpochMs, type QuotaSnapshot } from './types.js'
import type { MeterReportItem } from '../api.js'

export const statusBrands = ['gemini', 'claude', 'antigravity'] as const
export type StatusBrand = typeof statusBrands[number]

interface StatusData {
  product?: string
  plan_tier?: string
  quota?: Record<string, { remaining_fraction?: number; remaining_amount?: number; reset_time?: string; disabled?: boolean }>
  rate_limits?: Record<string, { used_percentage?: number; resets_at?: number }>
}

export function captureStatusQuota(brand: StatusBrand, data: StatusData, source = brand + '-statusline'): QuotaSnapshot | null {
  const observedAt = Date.now()
  const meters: MeterReportItem[] = []
  if ((brand === 'gemini' && !data.product) || (brand !== 'claude' && data.product === brand)) {
    const decimalScale = brand === 'antigravity' ? 100 : 10
    for (const [id, bucket] of Object.entries(data.quota ?? {})) {
      if (!bucket || bucket.disabled) continue
      const fraction = bucket.remaining_fraction
      const amount = bucket.remaining_amount
      const percent = typeof fraction === 'number' && fraction >= 0 && fraction <= 1
      const remaining = percent ? Math.round(fraction * 100 * decimalScale) / decimalScale : amount
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) continue
      meters.push({
        meterKey: id, product: brand, label: id, kind: percent ? 'percent' : 'count',
        remaining,
        total: percent ? 100 : undefined, unit: percent ? '%' : undefined,
        resetsAt: toEpochMs(bucket.reset_time), observedAt,
      })
    }
  } else if (brand === 'claude') {
    for (const [id, window] of [['five_hour', '5h'], ['seven_day', 'week']] as const) {
      const bucket = data.rate_limits?.[id]
      const used = bucket?.used_percentage
      if (typeof used !== 'number' || !(used >= 0 && used <= 100)) continue
      meters.push({
        meterKey: window === 'week' ? '7d' : '5h', product: 'claude-code',
        label: window === 'week' ? '每周额度' : '5 小时', kind: 'percent', window,
        remaining: Math.round((100 - used) * 10) / 10, total: 100, unit: '%',
        resetsAt: toEpochMs(bucket?.resets_at), observedAt,
      })
    }
  }
  if (!meters.length) return null
  const plan = brand === 'antigravity' && typeof data.plan_tier === 'string' ? data.plan_tier.trim() : undefined
  const snapshot = { brand, source, meters, observedAt, ...(plan ? { plan } : {}) }
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  const file = path.join(CONFIG_DIR, brand + '-quota.json')
  const tmp = file + '.' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
  fs.renameSync(tmp, file)
  return snapshot
}

export function readStatusQuota(brand: StatusBrand): QuotaSnapshot | null {
  try {
    const snapshot: QuotaSnapshot = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, brand + '-quota.json'), 'utf8'))
    if (snapshot.brand !== brand || !Array.isArray(snapshot.meters) || !snapshot.meters.length) return null
    const now = Date.now()
    const meters = snapshot.meters.filter(m => m.resetsAt === undefined || m.resetsAt > now)
    return meters.length ? { ...snapshot, meters } : null
  } catch {
    return null
  }
}
