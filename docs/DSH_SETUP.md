# DSH 端安装说明（另一台设备）

`qq-bridge` 仓库本身包含桥接、控制台和插件，但 **DSH 端的 `qq-chat-v2`（鲸语模式）preset 与 MCP 挂载** 不在仓库根目录，需要通过本说明安装到目标设备的 DSH 环境中。

当前适配 **DSH 0.2.1-rc.5**：桥接使用 Remote API（`POST /api/<namespace>/<method>`、`/api/remote.mux` 和 `/connect` Cookie 认证），DSH 启动 URL 的 token 会写入 `state/dsh-web.out.log` 供桥接读取。

## 安装步骤

在目标设备上：

0. **安装 DSH 0.2.1-rc.5**（当前适配版本）：

   ```bash
   npm install -g @deepseek-ai/dsh@0.2.1-rc.5
   dsh --version
   ```

1. **克隆/获取仓库**：

   ```bash
   git clone https://github.com/Lu-mi-nous/whale-talk.git
   cd qq-bridge
   ```

2. **安装依赖**：

   ```bash
   npm install
   ```

   > `postinstall` 会自动修补 `@snowluma/sdk` 的 ESM 打包 bug。

3. **创建配置文件**：

   ```bash
   cp config.example.json config.json
   ```

   > Windows CMD 用户请用：`copy config.example.json config.json`

   然后编辑 `config.json`，填写：

   - `snowluma.wsUrl` / `httpUrl`（例如 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，分别对应 OneBot WebSocket 与 HTTP API 端口）
   - `snowluma.accessToken`
   - `ownerQQ`
   - `allow.private` / `allow.groups`

4. **运行 DSH 端安装脚本**：

   ```bash
   node scripts/setup-dsh.mjs
   ```

   默认安装到 `web` profile；如果 DSH 使用其他 profile，可以传参：

   ```bash
   node scripts/setup-dsh.mjs <profile名>
   ```

   脚本会完成：

   - 安装旧版 preset 源：`~/.dsh/.agent-presets/qq-chat`、`~/.dsh/.agent-presets/qq-chat-v2`
   - DSH 0.2 额外把 `qq-chat` / `qq-chat-v2` 转换为 profile 内的 `@deepseek-ai/dsh-agent-preset` 行（`setup-dsh-v02-preset.mjs`）：`qq-chat` 供黑话学习会话使用，`qq-chat-v2` 是鲸语模式
   - 在 `~/.dsh/profiles/web/cordis.patch.yml` 挂载：
     - `mcp-snowluma`（`src/mcp-snowluma-safe.js`）
     - `mcp-snowluma-host`（`src/mcp-host-server.js`）
     - `mcp-web-search-safe`（`src/mcp-web-search-safe.js`）
   - 在 `~/.dsh/profiles/web/package.json` 注册 `qq-mode-console` 插件
   - `qq-mode-console` 在 DSH 0.2 通过插件 Config 自动生成设置卡；默认模式仍为 `whale`（鲸语模式）
   - 创建本地 `state/mode.json`（`mode: whale`）作为 DSH settings 不可用时的兜底
   - 尝试自动执行 `dsh plugin --profile web install`（当 `dsh` CLI 在 PATH 中可用时），注册 `qq-mode-console` 的 bundle 依赖；若 `dsh` 不在 PATH，缺失依赖时 DSH 会提示补跑

   > 脚本可重复运行；它会覆盖 `~/.dsh/.agent-presets/qq-chat*`、更新 MCP 路径并重建失效的插件链接。
   > 已存在的 `qq-bridge/state/mode.json` 会被保留（不覆盖用户设置）；全新安装才会写入 `mode: whale`。
   > 如果之后把 `qq-bridge` 目录移动/重新 clone 到别的路径，请重新运行一次本脚本，否则 DSH 里的 MCP/插件绝对路径会指向旧位置。
   > 也可用环境变量指定 DSH 根目录：`DSH_HOME=/path/to/.dsh node scripts/setup-dsh.mjs <profile>`。

5. **重启 DSH**：

   必须重启 DSH（或让 DSH 重新加载 profile），新 preset 和 MCP 工具才会生效。

   > 当前只保留 **`whale`（鲸语模式）**，即“文本不自动转发、AI 通过工具自主收发”。旧版模式值启动时会自动迁移为 `whale`。

## 验证是否装好

1. **DSH WebUI 设置页**：应能看到 `qq-mode-console`（或旧版 `qq-mode`）配置卡片，模式显示为 **鲸语模式（`whale`）**。
2. **新建会话时**：agent preset 列表中应能看到 `鲸语模式`（`qq-chat-v2`）。
3. **工具列表**：QQ 会话中应能看到 `mcp__snowluma__*`、`mcp__snowluma-host__*`、`mcp__web-search-safe__*` 等工具；不应看到 `dev_*` 等开发工具。

## 常见问题

- **看不到 `qq-mode-console` 设置卡片**：确认 `setup-dsh.mjs` 已把 `qq-mode-console` 加入 profile 的 `package.json` bundles，并重启 DSH；DSH 0.2 还需要项目内 `@deepseek-ai/schemastery` ≥3.18.5（`npm install` 已声明）。
- **DSH 启动后桥接一直 `dshReady:false` / token 缺失**：让 DSH 的 stdout 重定向到 `state/dsh-web.out.log`（`restart-dsh.ps1` / `start-all.ps1` 已默认这样做），或把启动 URL 中的 token 写入 `DSH_WEB_TOKEN` 环境变量。
- **DSH 0.2 新建会话报 `unknown agent preset: qq-chat-v2`**：运行 `node scripts/setup-dsh-v02-preset.mjs web` 后重启 DSH。
- **agent 卡在 `ask_user_question`**：DSH 0.2 Remote API 没有开放中提问的远端应答路径（`userQuestions/answer` 只处理 `continued`）；DSH 0.2 的 preset 已不挂 `tool-ask-user`。旧会话仍带旧工具，`/reset` 或重建会话后生效。
- **MCP 工具没有出现**：确认 `cordis.patch.yml` 中三个 MCP 条目的路径指向当前仓库，并重启 DSH。
- **preset 没有出现**：DSH 0.2 不扫描 `~/.dsh/.agent-presets`，确认 `<DSH_HOME>/profiles/<profile>/cordis.patch.yml` 中有 `# === QQ bridge DSH 0.2 preset ===` 块并包含 `preset-qq-chat` / `preset-qq-chat-v2`，运行 `node scripts/setup-dsh-v02-preset.mjs <profile>` 后重启 DSH；旧版 preset 源仍保留给 DSH 0.1 兼容。
- **启动 DSH 报 `failed to parse overlay cordis.patch.yml: YAMLException`**：多为历史版脚本残留的空数组 `[]` 引发。重新运行最新版脚本（会自动剥离）即可，或手动删除该文件里独立成行的 `[]` 后重启 DSH。
- **启动 DSH 报 `cannot resolve profile bundle "qq-mode-console"`**：profile 的 bundle 依赖尚未安装。运行 `dsh plugin --profile web install`（`web` 换成你的实际 profile 名）后重启 DSH；新版脚本会尝试自动执行这一步。
- **发送消息报 `unauthorized` / HTTP 401**：`config.json` 的 `snowluma.accessToken` 与 SnowLuma 的 OneBot 实例 token 不一致。将 SnowLuma WebUI 中 HTTP 与 WebSocket 两端的 accessToken 设为相同，再填入 `config.json`，然后重启桥。
- **发送消息报 HTTP 426（Upgrade Required）**：说明 `config.json` 里的 `snowluma.httpUrl` 指向了 **WebSocket 端口**。`httpUrl` 必须是 OneBot 的 **HTTP API 地址**（例如 `http://127.0.0.1:3000`），而 `wsUrl` 才是 WebSocket 地址（例如 `ws://127.0.0.1:3001`）。请在 SnowLuma WebUI 的 OneBot 配置里分别确认 HTTP 和 WebSocket 的端口。也可以运行诊断脚本：
   ```bash
   node scripts/check-onebot-status.mjs
   ```
