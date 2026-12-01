# TokenWallet MCP

Official MCP server for [TokenWallet](https://token-wallet.app) — connect your AI clients to the TokenWallet app and keep your token quotas in sync automatically.

[简体中文](#简体中文)

---

## Installation

### CLI (Codex CLI / Claude Code)

```bash
# Codex CLI
codex mcp add tokenwallet -- npx -y tokenwallet-mcp --provider openai

# Claude Code
claude mcp add tokenwallet -- npx -y tokenwallet-mcp --provider claude
```

### Desktop & IDE (Claude Desktop / Windsurf / Cline & more)

Add the following to your client's MCP configuration file and replace `<provider>` with the provider ID, such as `claude`.

```json
{
  "mcpServers": {
    "tokenwallet": {
      "command": "npx",
      "args": ["-y", "tokenwallet-mcp", "--provider", "<provider>"]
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
      "args": ["-y", "tokenwallet-mcp", "--provider", "<provider>"]
    }
  }
}
```

## Quick Start

1. After installation, start a conversation in your AI client and say:  
   **"Connect to TokenWallet"**
2. Open the **TokenWallet** app on your phone, tap **+** → select the platform → **Scan QR Code** (or enter the 8-character pairing code manually).
3. After pairing, view your quota in TokenWallet.

---

## 简体中文

[TokenWallet（词元钱包）](https://token-wallet.app) 官方 MCP 服务，将你的 AI 客户端连接到词元钱包 App，自动同步额度状态。

### 安装方式

#### 命令行客户端（Codex CLI / Claude Code）

```bash
# Codex CLI
codex mcp add tokenwallet -- npx -y tokenwallet-mcp --provider openai

# Claude Code
claude mcp add tokenwallet -- npx -y tokenwallet-mcp --provider claude
```

#### 桌面端与 IDE（Claude Desktop / Windsurf / Cline 等）

在对应客户端的 MCP 配置文件中加入（其他任何支持 MCP 协议的 IDE 或 AI 客户端均可按相同方式配置使用）：

```json
{
  "mcpServers": {
    "tokenwallet": {
      "command": "npx",
      "args": ["-y", "tokenwallet-mcp", "--provider", "<provider>"]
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
      "args": ["-y", "tokenwallet-mcp", "--provider", "<provider>"]
    }
  }
}
```

将配置中的 `<provider>` 替换为对应的供应商 ID，例如 `claude`。

### 快速开始

1. 安装完成后，在 AI 客户端对话中输入：  
   **「帮我连接 TokenWallet」**
2. 打开手机上的 **词元钱包（TokenWallet）** App，点击右上角 **+** → 选择对应平台 → **扫描二维码**（若无法扫码可手动输入 8 位配对码）。
3. 配对完成后，在词元钱包中查看额度。

### 发布 npm 新版本

首次使用时，在 npm 上打开 `tokenwallet-mcp` 的包设置，添加 GitHub Actions Trusted Publisher。组织填 `token-wallet-app`，仓库填 `mcp`，Workflow filename 填 `publish.yml`，Environment 留空，并允许 `npm publish`。

以后在 `main` 上确认发布内容已提交，从仓库根目录运行以下命令发布下一个补丁版本：

```bash
npm version patch
git push origin main --follow-tags
```

版本标签会触发 GitHub Actions。流水线检查标签与包版本是否一致，运行类型检查和测试，然后通过 npm Trusted Publishing 发布。普通代码推送不会触发发版。
