# TokenWallet MCP

Official MCP server for [TokenWallet](https://token-wallet.app) — connect your AI clients to the TokenWallet app and keep your token quotas in sync automatically.

[简体中文](#简体中文)

---

## Installation

### CLI (Codex CLI / Claude Code)

```bash
# Codex CLI
codex mcp add tokenwallet -- npx -y --prefer-online tokenwallet-mcp@latest --provider openai

# Claude Code
claude mcp add tokenwallet -- npx -y --prefer-online tokenwallet-mcp@latest --provider claude
```

### Desktop & IDE (Claude Desktop / Windsurf / Cline & more)

Add the following to your client's MCP configuration file and replace `<provider>` with the provider ID, such as `claude`.

```json
{
  "mcpServers": {
    "tokenwallet": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "tokenwallet-mcp@latest", "--provider", "<provider>"]
    }
  }
}
```

### VS Code

Add to your user or workspace `.vscode/mcp.json`:

```json
{
  "servers": {
    "tokenwallet": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--prefer-online", "tokenwallet-mcp@latest", "--provider", "<provider>"]
    }
  }
}
```

### Antigravity CLI quota

Add this entry under `mcpServers` in Antigravity's `~/.gemini/config/mcp_config.json`. The CLI and IDE can both use this configuration.

```json
{
  "tokenwallet-antigravity": {
    "command": "npx",
    "args": ["-y", "--prefer-online", "tokenwallet-mcp@latest", "--provider", "antigravity"]
  }
}
```

Reload the MCP server, then say **“Connect to TokenWallet”** in Antigravity. The MCP reads the official CLI's quota report. On Windows it can install and open `agy` if setup is needed. On other systems it provides the next install or launch step. If `agy` prompts for sign-in, use the same Google account as the IDE and ask to connect again. Scan the returned code in **Add Card → Antigravity** and save the card. [Official CLI setup](https://antigravity.google/docs/getting-started) · [Antigravity MCP configuration](https://antigravity.google/docs/mcp#antigravity-cli)

While the local MCP is running, it checks `agy --print /usage --output-format json` after pairing and roughly once a minute. The CLI handles this request without a model turn. [Antigravity CLI headless mode](https://antigravity.google/docs/cli/headless/)

If the tool asks you to configure the status line manually, run `npm install -g tokenwallet-mcp@latest`. Set `tokenwallet-statusline antigravity` with `/statusline` in `agy`, or merge this block into `~/.gemini/antigravity-cli/settings.json`.

```json
{
  "statusLine": {
    "type": "command",
    "command": "tokenwallet-statusline antigravity",
    "stack_with_default": true
  }
}
```

If a reading is still missing, open `/usage` in `agy` and ask to connect again. [Antigravity CLI status line](https://antigravity.google/docs/cli/statusline/)

## Quick Start

1. After installation, start a conversation in your AI client and say:  
   **"Connect to TokenWallet"**. The reply includes a scannable QR code, a clickable pairing page, and an 8-character pairing code. If your client cannot display images, open the pairing page to see the QR code beneath the code. Clients with MCP prompt support can also use `connect_tokenwallet`.
2. Open the **TokenWallet** app on your phone, tap **+** → select the platform → **Scan QR Code** (or enter the 8-character pairing code manually).
3. After pairing, view your quota in TokenWallet.

### Automatic reporting for a custom provider

Run a local MCP instance with `--provider other`. Use `--profile <name>` for each additional custom provider so the cards and their data sources stay independent. After pairing, ask the agent to set up automatic quota reporting to TokenWallet. The `check_quota_source` tool gives the exact local `quota.json` path for that instance.

Have your provider's authorized API client or CLI write a JSON snapshot with `observedAt` in Unix milliseconds and a `meters` array. Each meter needs `meterKey`, `label`, `kind`, and `remaining`. For recurring queries, you can place `quota-source.json` next to `quota.json` and specify an absolute `command` and an `args` array. Configure a read-only collector that prints the same JSON to stdout.

The MCP checks the configured source approximately once a minute while it is running and reports new readings. For a one-time reading, use `report_quota`.

### Updates

The launch command resolves npm's latest stable version whenever the client starts the MCP server. To update an older setup, tell your agent **“Update my existing TokenWallet MCP and use the latest stable release without pinning a version.”** Clients that support MCP prompts can also use `update_tokenwallet`. The `check_tokenwallet_updates` tool reports the version of the running process and the latest npm release.

---

## 简体中文

[TokenWallet（词元钱包）](https://token-wallet.app) 官方 MCP 服务，将你的 AI 客户端连接到词元钱包 App，自动同步额度状态。

### 安装方式

#### 命令行客户端（Codex CLI / Claude Code）

```bash
# Codex CLI
codex mcp add tokenwallet -- npx -y --prefer-online tokenwallet-mcp@latest --provider openai

# Claude Code
claude mcp add tokenwallet -- npx -y --prefer-online tokenwallet-mcp@latest --provider claude
```

#### 桌面端与 IDE（Claude Desktop / Windsurf / Cline 等）

在对应客户端的 MCP 配置文件中加入（其他任何支持 MCP 协议的 IDE 或 AI 客户端均可按相同方式配置使用）：

```json
{
  "mcpServers": {
    "tokenwallet": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "tokenwallet-mcp@latest", "--provider", "<provider>"]
    }
  }
}
```

#### VS Code

在用户或项目 `.vscode/mcp.json` 中加入：

```json
{
  "servers": {
    "tokenwallet": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--prefer-online", "tokenwallet-mcp@latest", "--provider", "<provider>"]
    }
  }
}
```

将配置中的 `<provider>` 替换为对应的供应商 ID，例如 `claude`。

### 快速开始

1. 安装完成后，在 AI 客户端对话中输入：  
   **「帮我连接 TokenWallet」**。回复会显示二维码、可点击的配对链接和 8 位配对码。客户端如果无法显示图片，打开配对链接即可在配对码下方看到二维码。支持 MCP 提示词的客户端也可以使用 `connect_tokenwallet`。
2. 打开手机上的 **词元钱包（TokenWallet）** App，点击右上角 **+** → 选择对应平台 → **扫描二维码**（若无法扫码可手动输入 8 位配对码）。
3. 配对完成后，在词元钱包中查看额度。

### 自定义供应商自动上报

本机启动 MCP 时使用 `--provider other`。如果要连接多个自定义供应商，可分别指定 `--profile <名称>`，让各自的卡片和额度来源独立。配对后，对 Agent 说 **「帮我配置 TokenWallet 的额度自动上报」**。`check_quota_source` 会给出该实例的本机 `quota.json` 路径和示例。

用获得授权的 API 或 CLI 读取实际额度，由采集程序将结果写入 `quota.json`。快照包含 Unix 毫秒时间 `observedAt` 和 `meters` 数组，每项额度包含 `meterKey`、`label`、`kind` 和 `remaining`。如果需要 MCP 定时主动采集，可在同目录的 `quota-source.json` 中配置只读采集程序的绝对路径 `command` 和参数数组 `args`，程序将同样格式的 JSON 输出到标准输出。

本机 MCP 运行期间约每分钟读取一次并上报新数据。单次读到额度后也可以调用 `report_quota` 立即上报。

### Antigravity CLI 额度

把上面的 [MCP 配置示例](#antigravity-cli-quota) 加到 Antigravity 配置的 `mcpServers` 下，重载 MCP 后，在 Antigravity 对话里说 **「帮我连接 TokenWallet」**。MCP 会通过官方 `agy` 查询额度。需要初始化时，Windows 上的 MCP 会尝试安装并打开 `agy`，其他系统可按 MCP 提示完成当前需要的安装或启动步骤。CLI 提示登录时，用 IDE 中的同一 Google 账号登录，再说一次「帮我连接 TokenWallet」。拿到配对码后，在词元钱包选择 **Antigravity** 扫码并保存。本机 MCP 运行时会在配对完成后立即查询，并在后台约每分钟自动查询和上报。

### 更新 MCP

配置中的 `@latest` 是 npm 的发布标签。客户端每次启动 MCP 时都会在线解析最新稳定版，无需在配置里改版本号。已经在运行的 MCP 会检查更新，并在有新版时提示重新加载。

已有安装可以直接告诉原来的 AI 助手：**「帮我升级现有的 TokenWallet MCP，以后每次连接用 npm 最新版，保留现有供应商和连接配置。」** 支持 MCP 提示词的客户端也可以选用 `update_tokenwallet`，或让助手调用 `check_tokenwallet_updates` 查看当前运行版本和 npm 最新版。

### 发布 npm 新版本

#### 首次配置

在 [npm 包设置](https://www.npmjs.com/package/tokenwallet-mcp/access) 的 **Trusted Publisher** 中选择 **GitHub Actions**，填写下表并保存。 [npm 配置文档](https://docs.npmjs.com/trusted-publishers/#for-github-actions)

| 字段 | 值 |
| --- | --- |
| Organization or user | `token-wallet-app` |
| Repository | `mcp` |
| Workflow filename | `publish.yml` |
| Environment | 留空 |
| Allowed actions | 勾选 `npm publish` |

#### 每次发版

确认工作区里的发布内容已经提交。在 MCP 仓库根目录执行以下命令。这个例子将 `1.0.1` 升到 `1.0.2`。

```bash
git switch main
git pull --ff-only origin main
npm version patch
git push --atomic origin main v1.0.2
```

`npm version patch` 会更新 `package.json` 和 `package-lock.json`，并创建版本提交和标签。以后发版时，把最后一条命令里的 `v1.0.2` 换成 `npm version` 输出的标签。

标签推送后，在 GitHub 的 **Actions → Publish to npm** 查看结果。流水线会核对标签、运行类型检查和测试，再构建并发布。成功后执行以下命令，确认输出为刚发布的版本号：

```bash
npm view tokenwallet-mcp@latest version
```
