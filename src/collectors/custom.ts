import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

import { providerConfigDir, type ProviderId } from '../config.js'
import { meterSchema } from '../quota-schema.js'
import type { QuotaSnapshot } from './types.js'

const runFile = promisify(execFile)
const maxOutput = 1024 * 1024
const extractorSchema = z.object({ command: z.string().min(1), args: z.array(z.string()).optional() })
const observationTime = z.number().int().positive().optional()
const snapshotSchema = z.object({
  plan: z.string().optional(),
  accountHint: z.string().optional(),
  observedAt: observationTime,
  meters: z.array(meterSchema.extend({ observedAt: observationTime })).nonempty(),
})

type CustomProvider = 'other' | 'deepseek' | 'openrouter'

export function isCustomQuotaProvider(provider: ProviderId): provider is CustomProvider {
  return provider === 'other' || provider === 'deepseek' || provider === 'openrouter'
}

function quotaPaths(provider: CustomProvider) {
  const directory = providerConfigDir(provider)
  return {
    directory,
    snapshot: path.join(directory, 'quota.json'),
    extractor: path.join(directory, 'quota-source.json'),
  }
}

export function customQuotaInstructions(provider: CustomProvider) {
  const paths = quotaPaths(provider)
  return [
    '请从你已授权的供应商 API 或 CLI 读取真实剩余额度。读到后可调用 report_quota 立即上报。',
    `要定时上报，请让 Agent 或额度采集程序把最新快照写到本机 ${paths.snapshot}。`,
    'JSON 格式为 {"observedAt": 1796184000000, "meters": [{"meterKey": "balance:USD", "label": "余额", "kind": "balance", "remaining": 12.5, "unit": "USD"}]}。示例时间和金额请替换为真实读数，observedAt 用 Unix 毫秒。',
    `如果已有可重复执行的只读采集脚本，可把其解释器或可执行文件的绝对路径和参数配置到 ${paths.extractor}，格式为 {"command": "...", "args": ["..."]}，脚本需向标准输出写入同一格式的 JSON。`,
    '本机 TokenWallet MCP 在连接期间约每分钟检查一次。将快照更新交给持续运行的采集程序，或配置 MCP 定时执行的脚本。',
  ].join('\n')
}

async function readJson(file: string): Promise<unknown> {
  const info = await stat(file)
  if (!info.isFile() || info.size > maxOutput) throw new Error('Invalid quota file')
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
}

export async function collectCustomQuota(provider: CustomProvider): Promise<QuotaSnapshot | null> {
  const paths = quotaPaths(provider)
  try {
    const extractor = await readJson(paths.extractor).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    let output: unknown
    if (extractor === undefined) {
      output = await readJson(paths.snapshot)
    } else {
      const { command, args = [] } = extractorSchema.parse(extractor)
      if (!path.isAbsolute(command)) return null
      const { stdout } = await runFile(command, args, {
        cwd: paths.directory, windowsHide: true, timeout: 15_000, maxBuffer: maxOutput,
      })
      output = JSON.parse(stdout)
    }
    const data = snapshotSchema.parse(output)
    const now = Date.now()
    const observedAt = data.observedAt ?? (extractor === undefined ? undefined : now)
    if (!observedAt) return null
    const meters = data.meters
      .filter(meter => meter.resetsAt === undefined || meter.resetsAt > now)
      .map(meter => ({ ...meter, observedAt: meter.observedAt ?? observedAt }))
    if (!meters.length) return null
    return { brand: provider, source: 'custom-local', plan: data.plan, accountHint: data.accountHint, meters, observedAt }
  } catch {
    return null
  }
}
