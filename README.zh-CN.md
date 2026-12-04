[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 运行时

Iyen 的消息主会话和工作通道使用 upstream Pi，通过 Herdr Core (`hc`) 管理。
服务保存准确的机器、终端、会话标识及持久消息状态。空闲状态或收件 ACK
不能证明消息已送达原生会话，也不能证明任务完成。

需要 Bun、Node.js、upstream Pi、Herdr Core，以及提供商和消息账户认证。

```sh
cd skills/dori-mode/scripts
bun install --frozen-lockfile
bun link

iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

配置使用 `IYEN_PI_CONFIG` 或 `${XDG_CONFIG_HOME:-~/.config}/iyen/pi.json`，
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
