[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 运行时

Iyen 的消息主会话和工作通道使用 upstream Pi，通过 Herdr Core (`hc`) 管理。
服务保存准确的机器、终端、会话标识及持久消息状态。空闲状态或收件 ACK
不能证明消息已送达原生会话，也不能证明任务完成。

## 快速开始

把一台机器设为操作机：服务、Pi 主导会话和 Slack 连接都在这台机器上运行。
以下步骤已在一台全新的 Linux 机器上从头到尾实际跑通。

### 1. 前提

git、Python 3、带 npm 的 Node.js、[Herdr Core](https://herdr.dev/core/)（`hc` 或 `herdr-core`）。
bun 和 upstream Pi 由安装器自动安装。

### 2. 安装

```sh
curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash
# 或在克隆的仓库中运行: bash install.sh
```

安装器把仓库获取到 `~/.dori/src`，把技能链接到 `~/.agents/skills`，把 `iyen` CLI 安装到
`~/.bun/bin`。upstream Pi 1.8.0 单独安装在 `~/.local/share/iyen/upstream-pi`，不会使用 PATH 上的
`pi`（SenPI/OMO 等）。`~/.config/iyen/pi.json` 仅在不存在时创建。打开新的 shell 后检查:

```sh
iyen doctor   # 显示 "ok": true 即正常
```

### 3. 登录模型提供商

```sh
~/.local/share/iyen/upstream-pi/node_modules/.bin/pi
# 在 Pi 中: /login → 选择提供商 → 完成登录 → /quit
```

没有浏览器的机器请选择 "Copy code login"，用显示的 URL 登录后粘贴代码。Pi 会提示：在 Pi 这类
第三方工具中使用 Claude 订阅时，按 token 从 Claude extra usage 计费，而不是计入套餐额度。

### 4. 创建消息机器人

选择要连接的一个或多个消息平台，分别创建机器人并准备令牌和自己的用户 ID
（[各平台详细步骤](skills/dori-mode/references/setup.md#messengers)）。

- **Slack:** <https://api.slack.com/apps> → **Create New App** → **Paste a manifest**，粘贴 [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json)
  → **Install**。复制 Bot User OAuth Token（`xoxb-`）。在 Basic Information → App-Level Tokens 中用
  `connections:write` 生成令牌（`xapp-`）。自己的 ID：个人资料 → ⋯ → 复制成员 ID。
- **Telegram:** 给 @BotFather 发送 `/newbot` 并复制令牌。如需接收群聊，`/setprivacy` → Disable。
  自己的 ID：给 @userinfobot 发消息。也请给新机器人发一条消息。
- **Discord:** <https://discord.com/developers/applications> → New Application → Bot 中重置并复制令牌，
  开启 **Message Content Intent**。OAuth2 → URL Generator 选择 `bot` 以及 View Channels、Send Messages、
  Read Message History、Add Reactions，用生成的 URL 邀请到服务器。自己的 ID：开发者模式 → 右键自己 → 复制用户 ID。

### 5. 连接

令牌通过标准输入保存（`~/.config/iyen/secrets.env`，权限 600），然后连接消息平台。`iyen setup`
会检查令牌并写入配置；加上 `--greeting` 时机器人会给你发送第一条消息。

```sh
printf %s 'xoxb-...' | iyen setup secret --name DORI_SLACK_TOKEN
printf %s 'xapp-...' | iyen setup secret --name DORI_SLACK_APP_TOKEN
iyen setup slack --owner U0123456789 --greeting "你好，我是 Iyen，已经连接好了。"

printf %s '123:ABC...' | iyen setup secret --name DORI_TELEGRAM_TOKEN
iyen setup telegram --owner 123456789

printf %s 'MTIz...' | iyen setup secret --name DORI_DISCORD_TOKEN
iyen setup discord --owner 123456789012345678
```

用 `--ambient 频道ID`（可多次）指定 Iyen 作为上下文跟随日常对话的频道；用 `--guests` 允许所有者以外的人
与其对话。Iyen 收到发给自己的消息后会加上 👀 反应；在 Slack 上，从 ambient 频道接收的所有者消息也会加上。

### 6. 运行与测试

```sh
# 终端 1: 服务（请常驻运行，例如放在 hc 终端或进程管理器中）
iyen serve

# 终端 2: 启动主导会话并检查
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # target.verified 为 true、delivery 为 "ready"、所有 ingress 为 "running" 即正常
```

给机器人发私信，主导会话会在同一线程回复。停止时先结束主导会话的 hc 终端，再停止 `iyen serve`。

### 故障排查

- `iyen health` 中 ingress 为 `failed`：直接运行该适配器查看错误（例如 `iyen ingress telegram`，Ctrl+C 结束）。
- hc 终端中出现 `env: 'bun': No such file or directory`：hc 服务在安装 bun 之前就已启动。请显式传入
  PATH（`hc run -- env PATH="$PATH" iyen serve`）或重启 hc。
- `Managed Pi launch outcome unknown`：上次启动留下了主机终端。不要删除它，用相同参数重新运行
  `iyen pi`，服务会自动对账。
- 未使用 `--guests` 时，所有者以外的人发来的消息会被有意忽略。
- 语音消息不会被转写。

## 高级配置

安装器会在缺少 bun 时自动安装，并将原版 Pi 安装到独立目录（`~/.local/share/iyen/upstream-pi`），
让 SenPI/OMO 继续使用自己的 `pi` 命令。支持的包为 `@earendil-works/pi-coding-agent` **1.8.x**，
默认安装 1.8.0（`IYEN_PI_VERSION`、`IYEN_PI_PREFIX`）。如需使用已安装的 upstream Pi，
请将 `IYEN_PI_BINARY` 设为其 CLI 绝对路径。安装器与主机会解析符号链接，并验证 npm 包名、
版本、CLI 入口和报告版本；拒绝包装脚本及 SenPI/OMP 可执行文件。若 Herdr Core 仅以
`herdr-core` 安装，安装器会创建 `~/.local/bin/hc` 链接。

将以下占位路径替换为各机器上的绝对路径，`node` 也必须使用绝对路径。
手动 `bun link` 不会创建配置。安装器仅在配置不存在时创建，保留已有文件。

```json
{
  "stateDir": "pi-state",
  "defaultCwd": "/absolute/project",
  "runtime": {"kind": "pi"},
  "local": {
    "binary": "/absolute/iyen/upstream-pi/node_modules/.bin/pi",
    "node": "/absolute/bin/node",
    "root": "/absolute/private/pi-hosts"
  },
  "machines": {
    "worker": {
      "binary": "/remote/iyen/upstream-pi/node_modules/.bin/pi",
      "node": "/remote/bin/node",
      "root": "/remote/private/pi-hosts"
    }
  }
}
```

本地会话也由 Herdr Core 管理。不带 `--on` 使用 `local`，`--on worker` 使用
`machines.worker`。在目标机器上安装 Node.js、原版 Pi 并配置提供商认证。
通过 `hc machine ls --json` 确认机器名；远程路径和 cwd 属于远程文件系统。
服务运行于操作端，远程失败不会回退本地。可选的 `agentDir` 为各目标上的绝对 Pi
配置目录；若 SenPI 共用默认认证状态，请指定独立目录。

```sh
iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

配置使用 `IYEN_PI_CONFIG` 或 `${XDG_CONFIG_HOME:-$HOME/.config}/iyen/pi.json`，
`IYEN_PI_STATE_DIR` 可选择 Pi 状态目录。远程机器使用 `--on MACHINE`。
请用 `iyen help` 查看实际命令。安装的 `dori` 也调用同一个 Pi 命令分发器。

`iyen codex`、`iyen omp`、旧 Python 激活脚本及旧主会话启动和连接路径已删除。
Codex/OMP 配置、会话、消息和日志保留为只读历史；Pi 使用独立状态。
不要把历史 ID 转换为 Pi 目标，也不要自动重放结果不确定的消息。
现有运行服务需要单独迁移。

对实际所有者请求在原线程回复，读取面向 Iyen 的 Slack 消息后使用 Iyen 账户添加
`eyes` 反应。环境对话不自动变成任务。委派时明确范围、模型、推理设置和完成条件，
并验证实际产物。

[Setup](skills/dori-mode/references/setup.md) ·
[Commands](skills/dori-mode/references/scripts.md) ·
[Historical compatibility](skills/dori-mode/references/legacy-compat.md) ·
[Iyen skill](skills/iyen/SKILL.md)

```sh
cd skills/dori-mode/scripts
bun test
bun run typecheck
```

MIT.
