[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 运行时

Iyen 的消息主会话和工作通道使用 upstream Pi，通过 Herdr Core (`hc`) 管理。
服务保存准确的机器、终端、会话标识及持久消息状态。空闲状态或收件 ACK
不能证明消息已送达原生会话，也不能证明任务完成。

需要 Bun、Node.js、upstream Pi、Herdr Core，以及提供商和消息账户认证。

将原版 Pi 安装到独立目录，让 SenPI 继续使用自己的 `pi` 命令。
支持的包为 `@earendil-works/pi-coding-agent` **1.8.x**，示例固定为 1.8.0。
安装器与主机会解析符号链接，并验证 npm 包名、版本、CLI 入口和报告版本；
拒绝包装脚本及 SenPI/OMP 可执行文件。

```sh
npm install --prefix "$HOME/.local/share/iyen/upstream-pi" @earendil-works/pi-coding-agent@1.8.0
export IYEN_PI_BINARY="$HOME/.local/share/iyen/upstream-pi/node_modules/.bin/pi"
"$IYEN_PI_BINARY" --version
# From the repository root; requires git, Bun 1.3+, Python 3, Node.js and hc:
bash install.sh
```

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
