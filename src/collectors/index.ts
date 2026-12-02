import { readLatestCodexQuota } from '../codex-reader.js'
import { collectClaudeQuota } from './claude.js'
import { collectCustomQuota } from './custom.js'
import { collectGeminiQuota } from './gemini.js'
import { collectMuseCodeQuota } from './muse-code.js'
import { collectXaiQuota } from './xai.js'
import { readStatusQuota } from './status-quota.js'
import type { QuotaSnapshot } from './types.js'

export type { QuotaSnapshot } from './types.js'

async function collectWithStatusFallback(brand: 'claude' | 'gemini', collect: () => Promise<QuotaSnapshot | null>) {
  const cached = readStatusQuota(brand)
  if (cached && Date.now() - cached.observedAt <= 60_000) return cached
  return (await collect().catch(() => null)) ?? cached
}

export async function collectQuotaForBrand(brand: string): Promise<QuotaSnapshot | null> {
  switch (brand) {
    case 'openai': {
      const codex = readLatestCodexQuota()
      if (!codex) return null
      return {
        brand: 'openai',
        plan: codex.plan,
        observedAt: codex.observedAt,
        source: 'codex',
        meters: codex.meters,
      }
    }
    case 'claude':
      return collectWithStatusFallback('claude', collectClaudeQuota)
    case 'gemini':
      return collectWithStatusFallback('gemini', collectGeminiQuota)
    case 'antigravity':
      return readStatusQuota('antigravity')
    case 'muse-code':
      return collectMuseCodeQuota()
    case 'xai':
      return collectXaiQuota()
    case 'deepseek':
    case 'openrouter':
    case 'other':
      return collectCustomQuota(brand)
    default:
      return null
  }
}
