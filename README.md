[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi runtime

Iyen runs its messenger lead and worker lanes with upstream Pi, coordinated
through Herdr Core (`hc`). The service owns durable registry/mail state and
exact machine-qualified session bindings. Pi owns reasoning, tools and native
turns. An idle terminal or inbox ACK is not a delivery receipt.

## Quick start

This sets up one machine as the operator: it runs the service, the Pi lead and
the Slack connection. Every step below was run end to end on a fresh Linux box.

### 1. Prerequisites

git, Python 3, Node.js with npm, and [Herdr Core](https://herdr.dev/core/)
(`hc`, or `herdr-core`). The installer adds bun and upstream Pi itself.

### 2. Install

```sh
curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash
# or, from a clone of this repository: bash install.sh
```

The installer clones the repository to `~/.dori/src`, links the `iyen` and
`dori-mode` skills into `~/.agents/skills`, installs the `iyen` CLI into
`~/.bun/bin`, puts upstream Pi 1.8.0 in `~/.local/share/iyen/upstream-pi` (it
never uses a `pi` already on PATH, so SenPI/OMO keeps its own), and writes
`~/.config/iyen/pi.json` when it does not exist. Open a new shell afterwards so
`~/.bun/bin` is on PATH, then check:

```sh
iyen doctor   # expect "ok": true
```

### 3. Log in to a model provider

```sh
~/.local/share/iyen/upstream-pi/node_modules/.bin/pi
# inside Pi: /login, choose a provider, finish the login, then /quit
```

On a machine without a browser, pick the "copy code" login and paste the code
back. Pi notes that a Claude subscription used from a third-party harness is
billed per token from Claude extra usage, not from the plan limits.

### 4. Create a messenger bot

Pick one or more messengers. For each, create the bot and collect its token(s) and
your own user ID ([details per messenger](skills/dori-mode/references/setup.md#messengers)):

- **Slack:** <https://api.slack.com/apps> → **Create New App** → **Paste a manifest** with
  [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json) → **Install**.
  Copy the Bot User OAuth Token (`xoxb-`). Basic Information → App-Level Tokens → generate
  one with `connections:write` (`xapp-`). Your ID: profile → ⋯ → Copy member ID.
- **Telegram:** message @BotFather `/newbot` and copy the token. For group conversation,
  `/setprivacy` → Disable. Your ID: message @userinfobot. Send your new bot one message.
- **Discord:** <https://discord.com/developers/applications> → New Application → Bot: reset
  and copy the token, enable **Message Content Intent**. OAuth2 → URL Generator: `bot` with
  View Channels, Send Messages, Read Message History and Add Reactions; open the URL to
  invite it. Your ID: Developer Mode → right-click yourself → Copy User ID.

### 5. Connect

Store each token from stdin (it stays in `~/.config/iyen/secrets.env`, mode 600), then
connect the messenger. `iyen setup` checks the token, writes the config and, with
`--greeting`, sends you a first message from the bot:

```sh
printf %s 'xoxb-...' | iyen setup secret --name DORI_SLACK_TOKEN
printf %s 'xapp-...' | iyen setup secret --name DORI_SLACK_APP_TOKEN
iyen setup slack --owner U0123456789 --greeting "Hi, I'm Iyen. I'm connected."

printf %s '123:ABC...' | iyen setup secret --name DORI_TELEGRAM_TOKEN
iyen setup telegram --owner 123456789

printf %s 'MTIz...' | iyen setup secret --name DORI_DISCORD_TOKEN
iyen setup discord --owner 123456789012345678
```

Add `--ambient CHANNEL_ID` (repeatable) for channels whose ordinary conversation Iyen
should follow as context, and `--guests` to let people other than the owner talk to
it. Iyen puts an eyes reaction on every message addressed to it once received.

### 6. Run and test

```sh
# Terminal 1: the service (keep it running, e.g. in an hc terminal or a process supervisor)
iyen serve

# Terminal 2: start the lead, then check it
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # expect target.verified true, delivery "ready", every ingress "running"
```

Send the bot a direct message. The lead answers in the same thread. To stop, stop
the lead's hc terminal and then `iyen serve`.

### Troubleshooting

- `iyen health` shows an ingress `failed`: run that adapter by hand to see its error,
  e.g. `iyen ingress telegram` (Ctrl+C to stop).
- `env: 'bun': No such file or directory` inside an hc terminal: the hc server
  started before bun was installed. Pass PATH explicitly
  (`hc run -- env PATH="$PATH" iyen serve`) or restart hc.
- `Managed Pi launch outcome unknown`: an earlier start left a host terminal.
  Keep that terminal and retry `iyen pi` with the same arguments so the service
  can reconcile it; do not delete it first.
- By default, messages from people who are not owners are ignored unless you ran setup with `--guests` or opted into the restricted Slack work pilot.
- Voice messages are not transcribed.

## Slack work pilot

Add `slackWork` to the `slack` ingress entry in local `pi.json`. Example with fictional IDs:

```json
{
  "channelOwnerUserIds": { "CEXAMPLE": ["UDELEGATE"] },
  "guestWork": ["CEXAMPLE"],
  "scopedReviewUserIds": ["UREVIEWER"]
}
```

Use the Slack app's bot token for pilot replies. A channel delegate can run
`iyen work pause <lane-key>` in the Slack thread assigned to a non-lead lane.
Guests can run `iyen work text-stats <text>` in a configured channel. This uses
no model or shell and posts only the counts, as the bot in the source thread.
Restricted free-form messages are not forwarded to the lead. The global owner
keeps the existing conversation and control paths. With `slackWork` enabled,
role-bot replies are also refused, even for existing handoffs. Do not enable
this pilot on an ingress that must deliver handoff replies to the lead.

Explicit requests for protected operations are recorded in
`<stateDir>/pi/slack-work/owner-decisions.json`. The file is an operator review
ledger, not an execution queue or a thread-state transition. The pilot has no
review/media executor, automatic approval, cross-thread delivery, or isolated
general-purpose guest lane. Keep those paths disabled until separately verified.

### Offline guest sandbox (optional Linux pilot)

Set `isolatedTextStats: true` in `slackWork` to run `text-stats` in a disposable
container. This requires a trusted local Docker daemon already available at
`/var/run/docker.sock` and the `guestSandboxImage` digest in
`skills/dori-mode/scripts/src/pi/guest-sandbox.ts` preloaded by an operator.
Do not grant Docker access to the guest worker or add privileges to a service
solely to enable this pilot. The launcher is trusted; the worker receives only
text on stdin and has no host mounts, host environment, or network access. It
returns only counts to the ingress process, which owns the same-thread bot reply.
An unavailable or busy sandbox returns `executor-unavailable` without retrying
on the host or forwarding to the lead. Leaving the option unset preserves the
original model-free pilot. No subscription or API model is invoked in either mode.

On a Linux test host with the pinned image already present, run
`IYEN_TEST_GUEST_DOCKER=1 bun test test/guest-sandbox.test.ts test/pi-common.test.ts`
from `skills/dori-mode/scripts` to test the real Docker and Slack ingress boundary.
This does not verify production isolation or subscription billing. Keep general
model-backed guest work disabled until a dedicated route enforces subscription-only
access and fails closed on quota exhaustion without paid fallback.

## Advanced setup

The installer installs upstream Pi 1.8.0 by default (`IYEN_PI_VERSION`,
`IYEN_PI_PREFIX`); set `IYEN_PI_BINARY` to use an existing upstream Pi CLI. The
installer and host resolve symlinks and verify the npm package name, version,
CLI entry and reported version; a wrapper or SenPI/OMP binary is rejected. When
Herdr Core is installed only as `herdr-core`, the installer links
`~/.local/bin/hc` to it. The installer creates `pi.json` only when absent and
preserves an existing file. A full config with a remote worker machine:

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

Herdr Core manages local sessions too. Without `--on`, Iyen uses `local`; with
`--on worker`, it uses `machines.worker`. Install Node.js and original Pi and
configure provider authentication on that target. Discover names with
`hc machine ls --json`; remote paths and cwd belong to the remote filesystem.
The service stays on the operator machine. A remote failure never selects local
as a fallback. `agentDir` optionally selects an absolute native Pi profile on
each target; use a separate profile if SenPI shares your default provider state.

Configuration: `${XDG_CONFIG_HOME:-$HOME/.config}/iyen/pi.json` or `IYEN_PI_CONFIG`.
`IYEN_PI_STATE_DIR` overrides the separate Pi state store. Keep historical stores
read-only. See [Pi setup](skills/dori-mode/references/setup.md); use absolute
executables as above when adapting the [example](skills/dori-mode/references/config.example.json).

```sh
iyen paths
iyen doctor
iyen serve
# In another operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

Add `--on MACHINE` to select a configured Herdr Core machine. Run `iyen help`
for installed command arguments. Inside a Pi session use the exact scoped
bridge supplied by the service. A shipped `dori` executable invokes the same
Pi dispatcher. `iyen codex`, `iyen omp`, old Python activation/connect scripts,
legacy service launchers and the legacy lead-pane installer are removed.

To open the current already-bound interactive native lead, run `iyen open` in an
operator terminal while `iyen serve` is running. It verifies service health and
the exact HC address, instance, session and cwd, then attaches with inherited
stdio. Detach with HC's `Ctrl+\`; the lead and its ownership remain in place.
This command creates no session and performs no handoff. It takes no target or
launch options and is unavailable through a scoped Pi bridge.

`iyen pi --model MODEL --effort LEVEL ...` starts or resumes a managed RPC lead;
that mode has no interactive TUI for `iyen open`. Use `iyen status lead` and
`iyen health` to inspect it. To select an interactive native lead, explicitly
prepare it with `iyen prepare` and bind its exact identity with `iyen lead-attach`;
switching an existing binding requires explicit handoff or detach. Missing or
unverified bindings and RPC leads cause `iyen open` to fail without changing
ownership. See [native Pi preparation](skills/dori-mode/references/pi-native-prepare.md).

## Messenger policy and work

Only actual owner requests authorize execution. In groups, ambient conversation
is context; direct requests and continuations receive a contextual answer in
the original thread. After reading a directed Slack message, add an `eyes`
reaction with Iyen's configured identity. A reaction, local commentary, idle
status or source storage ACK does not replace a messenger reply.

All owner conversation routes to the lead. The lead delegates bounded work with
explicit cwd/worktree, file ownership, model/effort and Done conditions, then
checks actual artifacts and tests before integration. Reports and native input
receipts do not prove task completion. Preserve owner holds, exact native
interaction IDs, guest authority limits and configured ingress grants.

Use stable operation IDs and reconcile unknown mail/input outcomes before any
retry. Do not automatically resend a historical prompt or use ordinary text to
answer a pending approval. Secret-entry dialogs are not messenger credential
collection channels.

## Historical compatibility

Old Codex/OMP config, persona, registry/journal, mail, receipt and session history
remain archival data. Shared schemas and helpers retain read compatibility;
legacy migration only inventories historical lanes and refuses apply. These
records never identify a live Pi target. Keep old stores separate and read-only;
no old session startup, attach, handoff or automatic mail replay is supported.
Repository changes do not migrate an operational installation or stop a live lead.

- [Pi setup](skills/dori-mode/references/setup.md)
- [Commands and controls](skills/dori-mode/references/scripts.md)
- [Sessions and completion](skills/dori-mode/references/sessions.md)
- [Historical compatibility](skills/dori-mode/references/legacy-compat.md)
- [Iyen skill and messenger policy](skills/iyen/SKILL.md)
- [Onboarding](skills/dori-mode/references/onboarding.md)

## Validation

```sh
cd skills/dori-mode/scripts
bun test
bun run typecheck
```

Use isolated fixture state for checks. Operational provider, messenger and remote
machine smoke tests require the intended isolated installation and authorization.
Historical specifications under `docs/specs/` describe earlier designs.

MIT.
