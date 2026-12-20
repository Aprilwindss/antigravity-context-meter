# Antigravity Context Meter

一个 100% 遵循官方插件规范的 **Google Antigravity 插件 + MCP App**（零客户端侵入、无需开 CDP 调试端口、无需修改安装包），用于按会话独立可视化 **Context 上下文消耗、实时 `t/s` Token 生成速率、200K 甜点区警戒线、续航预测、Prompt Cache 命中率与按工具聚合的上下文占比**。

支持在 **对话内嵌卡片（Inline）**、**右侧辅助面板（Side Pane / `+` 菜单）** 以及 **左侧全局导航栏（Sidebar）** 中打开，自动适配 Antigravity 浅色 / 深色主题。

> 仓库已内置自包含的 `dist/` 构建产物，终端用户**无需 `npm install`、无需本地编译**，只需本机安装 Node.js 18+ 即可一键安装即用。

![Antigravity Context Meter Preview](./assets/preview.png)

---

## 一键安装（免编译即用）

### 方式 1：Antigravity CLI 官方命令（推荐）

```bash
agy plugin install https://github.com/Aprilwindss/antigravity-context-meter
```

### 方式 2：Antigravity 2.0 桌面端一行安装（无需 `agy` CLI）

- **macOS / Linux**：
  ```bash
  git clone https://github.com/Aprilwindss/antigravity-context-meter.git ~/.gemini/config/plugins/context-meter
  ```
- **Windows (PowerShell)**：
  ```powershell
  git clone https://github.com/Aprilwindss/antigravity-context-meter.git "$env:USERPROFILE\.gemini\config\plugins\context-meter"
  ```

安装完成后，Antigravity 会自动发现 `~/.gemini/config/plugins/context-meter`（无需重启客户端，下一轮对话或点击右侧边栏 **`+` → Context Meter** 即可打开）。

### 方式 3：让 Antigravity 自己帮你装

直接在 Antigravity 对话框发送：

> 帮我把 `https://github.com/Aprilwindss/antigravity-context-meter` 克隆安装到 `~/.gemini/config/plugins/context-meter` 并刷新 `context-meter_meter` 服务。

### 更新与卸载

- **更新**：进入 `~/.gemini/config/plugins/context-meter` 执行 `git pull`，然后在 Antigravity 的 **MCP Servers** 设置中刷新 `context-meter_meter`。
- **卸载**：运行 `agy plugin uninstall context-meter`，或直接删除 `~/.gemini/config/plugins/context-meter` 目录（也可在 Antigravity Customizations 页面一键卸载）。

---

## 功能特性

- **1:1 复刻左侧边栏的会话切换抽屉**：支持 `Projects`（项目文件夹可折叠/展开）与 `Conversations` 分组、侧边栏真实标题与相对时间（`now` / `5m` / `1h` / `21h`）、本地关键词搜索；内置轻量只读后台 Sidecar（`sidecars/sidebar-sync`），打开面板或展开会话列表时自动在后台静默同步官方侧边栏标题与项目归属（零 Token 消耗、无需手动点击）。
- **单会话独立锁定（Per-Conversation Lock）**：通过对话调用 `open_context_meter` 时自动锁定当前 `conversation_id`，多开会话互不串台；随时可切换「🔒 锁定本会话 / 🔄 跟随活跃会话」。
- **实时 Token 生成速率（`t/s`）**：类似网速表，展示最新轮 `t/s`、近 5 轮均速、全程均速、峰值速率，以及按模型拆分的平均输出速度。
- **有效上下文甜点区标记线（默认 200K，可调）**：在进度条上标出质量甜点区位置（支持 `128K / 200K / 300K / 500K / 关闭`），超过甜点区或 75% 时自动提示并提供一键 **复制 `/compact`** 按钮。
- **增速与续航预测（Burn Rate & Runway）**：基于最近 5 轮平均增量，实时估算距甜点区 / 窗口上限大约还能对话几轮。
- **按工具聚合的上下文占比（Tool Attribution）**：汇总整个会话里 `read_file`、`write_file`、`run_command`、`search_web` 等工具各自吃掉了多少 Token 与占比，并附带单轮 Top 5 尖峰明细。
- **多模型拆分 & 缓存失效诊断（Cache Breaks）**：按模型分别统计轮次、均速、缓存命中率与消耗，自动识别缓存断裂轮次及原因（切模型、空闲超时、`/compact` 重建等），统计缓存累计节省的输入 Token。
- **偏好持久化 & 一键导出**：甜点区阈值、窗口上限、3 秒自动刷新、默认展开态与项目折叠状态自动保存到 `${PLUGIN_DATA}/settings.json`；支持一键复制 Markdown 消耗报告。
- **纯官方合规 & 零外部网络请求**：所有前端资源打包为单个自包含 HTML，完全遵守 Antigravity MCP App 默认 CSP 安全策略。

---

## 使用方式

1. **右侧边栏常驻（最推荐）**：点击右侧辅助面板顶部 **`+`** → **Context Meter**，或在对话中说「在侧边栏打开 Context Meter」。
2. **对话内嵌速查**：直接问「看看当前上下文消耗」「当前用了多少 token」「哪个工具最吃上下文」。
3. **左侧导航栏全屏查看**：从左侧边栏进入 **Context Meter**。

---

## 数据来源（只读）

- 本地会话日志：`~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
- 侧边栏标题与项目分组：通过官方 `ConversationService/ListConversations`（由插件内置只读后台 Sidecar `sidecars/sidebar-sync` 自动同步到 `${PLUGIN_DATA}/sidebar-cache.json`，并辅以 `hooks.json` 与路径推断兜底）结合 `~/.gemini/config/projects/*.json`
- 个人偏好持久化：`${PLUGIN_DATA}/settings.json`

---

## 本地开发与构建

需要 Node.js 18+：

```bash
git clone https://github.com/Aprilwindss/antigravity-context-meter.git
cd antigravity-context-meter
npm install
npm run build
npm run install:local
```

> 修改源码后请务必运行 `npm run build` 更新 `dist/` 与 `sidecars/sidebar-sync/main.mjs` 再提交，以确保终端用户可以直接免编译安装。

---

## English Overview

**Antigravity Context Meter** is a pure, official-spec **Google Antigravity Plugin + MCP App** (no CDP injection, no binary patching) that visualizes per-conversation context consumption, live `t/s` token generation speed, customizable 200K sweet-spot warnings, burn-rate runway, prompt cache efficiency & cache-break diagnostics, tool-level context attribution, and a searchable sidebar-grouped session switcher.

### Quick Install (Zero-Build)

```bash
# Via Antigravity CLI
agy plugin install https://github.com/Aprilwindss/antigravity-context-meter

# Or directly into Antigravity 2.0 plugins directory (macOS / Linux)
git clone https://github.com/Aprilwindss/antigravity-context-meter.git ~/.gemini/config/plugins/context-meter
```

## License

[MIT](./LICENSE)
