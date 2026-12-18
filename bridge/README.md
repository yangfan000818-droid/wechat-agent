# WeChat Selkies Local Agent Bridge

轻量、零第三方依赖的本地桥接服务：通过 `wechat-selkies` 的 Pelorus API 监听指定微信群聊（支持 `@小号` / 拍一拍 / 全量模式）与大号私聊，转发给任意本地沙箱化 CLI Agent（默认 `pi --no-tools`）自动回复。

## 快速开始

1. **准备配置**
   ```bash
   cd bridge
   cp config.example.json config.json
   # 编辑 config.json：填入你的 ownerName、botNames、groups 与 systemPrompt
   ```
   确保 `~/.wechat-selkies.netrc` 已配置本机 `127.0.0.1` 的登录凭据（权限建议 `chmod 600`）。

2. **编译 macOS 原生发言人识别工具（可选但推荐）**
   用于在群聊多人连续发言时识别气泡上方昵称与己方绿气泡：
   ```bash
   swiftc -O ocr-senders.swift -o ocr-senders
   ```

3. **启停与查看状态**
   ```bash
   ./ctl.sh start    # 后台启动
   ./ctl.sh status   # 查看进程状态和最近日志
   ./ctl.sh logs     # 查看最近 40 行日志
   ./ctl.sh restart  # 重启
   ./ctl.sh stop     # 停止
   ```

## 常用特性

- **`config.json` 自动热重载**：直接修改并保存 `config.json`（人设、群聊列表、字数上限、切换模型/Agent 等），服务会在下一次轮询（约 2.5 秒内）自动生效，无需重启；若 JSON 正在编辑中语法有误，会保留旧配置等待修正。
- **上下文清空指令**：在群聊发送 `@<小号昵称> /clear`（或 `清空上下文` / `/reset`），或在私聊直接发送 `/clear`，即可在不删除微信聊天记录的情况下重置该会话的上下文锚点（持久化在 `state.json`）。
- **严格排队与防误触**：多人同时 `@` 时按顺序逐条排队回复；思考期间窗口停泊在 `parkChat`（默认「文件传输助手」），长回复自动安全分块输入。
