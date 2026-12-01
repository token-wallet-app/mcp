import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const packageVersion = (require('../package.json') as { version: string }).version
export const launchCommand = 'npx -y --prefer-online tokenwallet-mcp@latest'

const registryUrl = 'https://registry.npmjs.org/tokenwallet-mcp/latest'
const stableVersion = /^(\d+)\.(\d+)\.(\d+)$/
const checkIntervalMs = 60_000

interface UpdateStatus {
  installedVersion: string
  latestVersion: string | null
  updateAvailable: boolean
}

function isNewer(installed: string, latest: string) {
  const current = stableVersion.exec(installed)
  const remote = stableVersion.exec(latest)
  if (!current || !remote) return false
  for (let component = 1; component <= 3; component++) {
    const left = BigInt(current[component])
    const right = BigInt(remote[component])
    if (left !== right) return right > left
  }
  return false
}

export function createUpdateChecker(installedVersion = packageVersion) {
  let latest: { status: UpdateStatus; checkedAt: number } | undefined
  let pending: Promise<UpdateStatus> | undefined
  return function check(force = false): Promise<UpdateStatus> {
    if (pending) return pending
    if (!force && latest && Date.now() - latest.checkedAt < checkIntervalMs) return Promise.resolve(latest.status)
    pending = (async () => {
      let latestVersion: string | null = null
      try {
        const response = await fetch(registryUrl, {
          cache: 'no-store',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(2_000),
        })
        if (response.ok) {
          const data = await response.json() as { version?: unknown }
          if (typeof data.version === 'string' && stableVersion.test(data.version)) latestVersion = data.version
        }
      } catch {
        // Registry availability must not interrupt pairing or quota reporting.
      }
      const status = { installedVersion, latestVersion, updateAvailable: latestVersion ? isNewer(installedVersion, latestVersion) : false }
      latest = { status, checkedAt: Date.now() }
      return status
    })().finally(() => { pending = undefined })
    return pending
  }
}

export const checkForUpdates = createUpdateChecker()

export function describeUpdate(status: UpdateStatus) {
  if (!status.latestVersion) return `当前运行 ${status.installedVersion}。暂时无法访问 npm，现有连接可以继续使用。`
  if (!status.updateAvailable) return `当前运行 ${status.installedVersion}，npm 最新稳定版是 ${status.latestVersion}。`
  return `TokenWallet MCP 有新版 ${status.latestVersion}（当前 ${status.installedVersion}）。可使用 update_tokenwallet 提示词更新启动配置并重启 MCP。`
}

export const updatePrompt = [
  '请更新我当前 AI 客户端中已有的 TokenWallet MCP 配置。',
  '如果 check_tokenwallet_updates 工具可用，请先核对正在运行的版本和 npm 最新稳定版。',
  `将已有的本地 stdio 启动方式改为 ${launchCommand}，让下次启动重新解析 npm 最新稳定版。`,
  '保留现有 MCP 名称、工作目录、环境变量、连接数据和 --provider 参数。更新已有条目，避免添加重复服务器。',
  '旧配置缺少 --provider 时，按已确认的客户端或供应商补上，例如 Codex 使用 openai、Claude Code 使用 claude。',
  '重新加载 MCP 或重启客户端，再验证 MCP 握手报告的版本。如果无法重新加载，只说明需要重启，等待用户完成。',
].join('\n')
