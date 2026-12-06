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

### 4. 创建 Slack 应用

1. <https://api.slack.com/apps> → **Create New App** → **Paste a manifest**，选择工作区并粘贴
   [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json)（可修改 `name`）。
2. **Install App** → **Install to workspace** → **允许**，复制 **Bot User OAuth Token**（`xoxb-...`）。
3. **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes**，添加
   `connections:write` 并生成，复制令牌（`xapp-...`）。
4. 查看自己的 Slack 成员 ID（个人资料 → ⋯ → **复制成员 ID**，`U...`）。只有这里列出的所有者
   才能给 Iyen 派发工作。

### 5. 配置

```sh
mkdir -p ~/.config/iyen && cat > ~/.config/iyen/slack.env <<'EOF'
DORI_SLACK_TOKEN=xoxb-...
DORI_SLACK_APP_TOKEN=xapp-...
DORI_SLACK_OWNERS=U0123456789
EOF
chmod 600 ~/.config/iyen/slack.env
```

在 `~/.config/iyen/pi.json` 中加入 Slack 适配器和回复钩子。路径必须是绝对路径，请把
`/home/you` 和所有者 ID 换成自己的值:

```json
"ingress": [{"id": "slack", "command": ["/home/you/.bun/bin/iyen", "ingress", "slack"], "owners": ["U0123456789"]}],
"hooks": {"threadReply": ["/home/you/.bun/bin/iyen", "send", "slack", "--ref", "{thread}", "--text", "{text}"]}
```

### 6. 运行与测试

```sh
# 终端 1: 服务（请常驻运行，例如放在 hc 终端或进程管理器中）
set -a; . ~/.config/iyen/slack.env; set +a
iyen serve

# 终端 2: 启动主导会话并检查
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # target.verified 为 true、delivery 为 "ready"、ingress slack 为 "running" 即正常
```

在 Slack 中搜索应用名，在 **消息** 标签页发送私信，主导会话会在同一线程回复。停止时先结束主导会话的
hc 终端，再停止 `iyen serve`。

### 故障排查

- `iyen health` 中 ingress 为 `failed`：加载 env 文件后直接运行 `iyen ingress slack` 查看错误（Ctrl+C 结束）。
- hc 终端中出现 `env: 'bun': No such file or directory`：hc 服务在安装 bun 之前就已启动。请显式传入
  PATH（`hc run -- env PATH="$PATH" iyen serve`）或重启 hc。
- `Managed Pi launch outcome unknown`：上次启动留下了主机终端。不要删除它，用相同参数重新运行
  `iyen pi`，服务会自动对账。
- 不在 `DORI_SLACK_OWNERS` 中的人发来的消息会被有意忽略。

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
