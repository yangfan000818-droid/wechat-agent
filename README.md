# WeChat Agent Workspace

基于 Docker + Selkies WebRTC 的本地微信容器环境与多 Agent 自动回复桥接工程，支持 AMD64 与 ARM64 架构，通过本地 Pelorus HTTP API 安全隔离运行微信客户端与 AI Agent。

## 目录结构

```text
.
├── Dockerfile                  # 本地构建容器镜像（支持 INSTALL_QQ=false 精简构建）
├── docker-compose.yml          # Docker Compose 服务编排
├── .env.example                # 容器环境变量模板
├── root/                       # 容器内启动与自动登录脚本
├── skills/wechat-selkies/      # AI Agent 主动操控微信的 Skill 定义
│   └── SKILL.md
├── bridge/                     # 本地多 Agent 群聊/私聊自动回复桥接工程
│   ├── bridge.mjs              # 核心监听、队列调度、热重载与发送引擎
│   ├── ocr-senders.swift       # macOS 原生 Apple Vision 群友气泡昵称识别
│   ├── config.example.json     # 脱敏配置模板
│   ├── ctl.sh                  # 后台服务启停与状态管理
│   └── README.md               # 桥接详细使用说明
├── versions/upstream.env       # 客户端版本与校验信息
└── LICENSE                     # MIT 开源许可证
```

## 快速开始

### 1. 构建并启动本地容器

复制环境变量模板并设置非空密码 `PASSWORD`：

```bash
cp .env.example .env
# 编辑 .env 设置 PASSWORD（建议仅本机监听端口）
```

如需构建仅含微信的精简镜像（不含 QQ 与文件管理器）：

```bash
docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false -t wechat-agent:minimal .
```

或使用 Compose 启动：

```bash
docker compose up -d --build
```

启动后在浏览器访问 `https://127.0.0.1:3001`（默认用户名 `abc`，密码为 `.env` 中的 `PASSWORD`），扫码登录微信客户端。

### 2. 配置 Pelorus API 凭据

创建 `~/.wechat-selkies.netrc` 并收紧权限为 `600`：

```text
machine 127.0.0.1
login abc
password 你的PASSWORD
```

```bash
chmod 600 ~/.wechat-selkies.netrc
curl -kfsS --netrc-file ~/.wechat-selkies.netrc https://127.0.0.1:3001/api/pelorus/desktop
```

### 3. 启动本地自动回复桥接

支持接入任意沙箱化 CLI Agent（默认 `pi --no-tools`），支持严格按人排队回复、`config.json` 热重载、`/clear` 清空上下文以及 macOS 原生群友昵称识别。详细步骤见 [bridge/README.md](bridge/README.md)。

### 4. Agent Skill（主动操控模式）

可将 [skills/wechat-selkies/SKILL.md](skills/wechat-selkies/SKILL.md) 接入任意支持 Skill 的本地 Agent，用于在对话中按指令打开会话、阅读聊天或发送消息。

## 许可证

本项目基于 [MIT](LICENSE) 许可证开源。
