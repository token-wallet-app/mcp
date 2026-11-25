import type { MeterReportItem } from '../api.js'
import type { QuotaSnapshot } from './types.js'

interface XaiPrepaidBalanceResponse {
  total?: { val?: string | number }
}

export async function collectXaiQuota(): Promise<QuotaSnapshot | null> {
  const mgmtKey = process.env.XAI_MANAGEMENT_API_KEY?.trim()
  const teamId = process.env.XAI_TEAM_ID?.trim()
  if (!mgmtKey || !teamId) return null

  const res = await fetch(
    `https://management-api.x.ai/v1/billing/teams/${encodeURIComponent(teamId)}/prepaid/balance`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${mgmtKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    },
  ).catch(() => null)

  if (!res) throw new Error('无法连接 xAI Management API，请检查本机网络。')
  if (!res.ok) throw new Error('xAI 账单查询失败（HTTP ' + res.status + '），请检查团队 ID 和管理密钥的账单读取权限。')
  const data = (await res.json().catch(() => null)) as XaiPrepaidBalanceResponse | null
  if (!data) return null

  const raw = data.total?.val
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^-?\d+$/.test(raw))) return null
  const cents = Number(raw)
  if (!Number.isSafeInteger(cents)) return null

  // Prepaid credits are negative entries on the USD-cent ledger.
  const now = Date.now()
  const meters: MeterReportItem[] = [
    {
      meterKey: 'balance:USD',
      product: 'xai',
      label: '可用余额',
      kind: 'balance',
      remaining: Math.max(0, -cents / 100),
      unit: 'USD',
      observedAt: now,
    },
  ]

  return {
    brand: 'xai',
    observedAt: now,
    source: 'xai-billing',
    meters,
  }
}
