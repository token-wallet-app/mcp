import { readLatestCodexQuota } from '../codex-reader.js'
import { collectClaudeQuota } from './claude.js'
import { collectGeminiQuota } from './gemini.js'
import { collectMuseCodeQuota } from './muse-code.js'
import { collectXaiQuota } from './xai.js'
import { readStatusQuota } from './status-quota.js'
import type { QuotaSnapshot } from './types.js'

export type { QuotaSnapshot } from './types.js'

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
      return readStatusQuota('claude') ?? collectClaudeQuota()
    case 'gemini':
      return readStatusQuota('gemini') ?? collectGeminiQuota()
    case 'antigravity':
      return readStatusQuota('antigravity')
    case 'muse-code':
      return collectMuseCodeQuota()
    case 'xai':
      return collectXaiQuota()
    default:
      return null
  }
}
