# Pi installation and historical state

Use upstream Pi, Node.js, Bun and Herdr Core (`hc`). Install the upstream Pi
executable on every selected machine, configure its provider authentication,
and verify `hc machine ls --json` before assigning remote work. Iyen does not
replace provider login or infer credentials from Codex/OMP settings.

```sh
cd skills/dori-mode/scripts
bun install --frozen-lockfile
bun link
```

The supported operator executable is `iyen`; a shipped `dori` executable invokes
the same Pi dispatcher. Codex/OMP launch profiles, old Python activation scripts,
old attachment/handoff service and legacy lead-pane installer are removed.

## Configuration

`IYEN_PI_CONFIG` selects the Pi JSON config. Its default is
`${XDG_CONFIG_HOME:-~/.config}/iyen/pi.json`. `IYEN_PI_STATE_DIR` overrides the
Pi state directory. Relative config paths resolve against the config directory.
Use a separate state store for Pi; historical config discovery is only for
compatibility readers, not automatic legacy lead activation.

A minimal shape (replace all absolute paths and model IDs for your installation):

```json
{
  "stateDir": "pi-state",
  "defaultCwd": "/absolute/project",
  "runtime": {
    "kind": "pi",
    "roles": {
      "lead": {"model": "MODEL", "effort": "high"},
      "lane": {"model": "MODEL", "effort": "medium"}
    }
  },
  "local": {"binary": "/absolute/upstream/node_modules/.bin/pi", "node": "/absolute/bin/node", "root": "/absolute/private/pi-hosts"},
  "machines": {
    "worker": {"binary": "/absolute/bin/pi", "node": "/absolute/bin/node", "root": "/absolute/private/pi-hosts"}
  }
}
```

Keep established owner-filtered ingress, thread hooks and persona settings only
with explicit installation authorization. Never overwrite an existing config
with this example. Machine names must match Herdr Core discovery; remote
failures must not silently fall back to local execution.

## Messengers

Iyen receives messages through one ingress adapter per messenger, which `iyen serve`
runs from the `ingress` config. Each adapter forwards direct messages, mentions and
replies to Iyen from the listed owners. It also forwards ordinary conversation from
the channels listed in `ambientChannels`, marked as ambient so the lead treats it as
context rather than an assignment. Other people's messages pass only when
`allowGuestConversations` is true, and then carry guest authority. Every event stays
in `stateDir/<id>-ingress/pending.json` until the service accepts it, and the adapter
then adds an eyes reaction to messages addressed to Iyen as a read receipt. On Slack
it also reacts to the owner's accepted ambient conversation; guest ambient messages
and Telegram or Discord group conversation get no reaction. Replies
go through `hooks.threadReply` (`iyen send --ref {thread}`); thread references look
like `slack:CHANNEL/TS`, `telegram:CHAT/MESSAGE` and `discord:CHANNEL/MESSAGE`.

Tokens live in `secrets.env` next to `pi.json` (mode 600), loaded by `iyen serve`
and the messenger commands. Store each one from stdin so it never appears in shell
history or a process list:

```sh
printf %s "$TOKEN" | iyen setup secret --name DORI_SLACK_TOKEN
```

| Messenger | Create the bot | Secrets | Owner ID |
|---|---|---|---|
| Slack | api.slack.com/apps → Create New App → Paste a manifest ([slack-app-manifest.json](slack-app-manifest.json)) → Install. Basic Information → App-Level Tokens → generate one with `connections:write`. Invite the bot to ambient channels. | `DORI_SLACK_TOKEN` (xoxb), `DORI_SLACK_APP_TOKEN` (xapp) | profile → Copy member ID (`U…`) |
| Telegram | Talk to @BotFather: `/newbot`. For group ambient conversation, `/setprivacy` → Disable, then add the bot to the group. The owner must message the bot once before it can greet them. | `DORI_TELEGRAM_TOKEN` | numeric user ID (message @userinfobot) |
| Discord | discord.com/developers → New Application → Bot: reset token, enable **Message Content Intent**. OAuth2 → URL Generator: scope `bot`, permissions View Channels, Send Messages, Read Message History, Add Reactions; open the URL to invite it. | `DORI_DISCORD_TOKEN` | Developer Mode → right-click profile → Copy User ID |

Then connect it. `iyen setup` checks the token against the messenger, writes the
`ingress` entry and reply hook into `pi.json` (replacing an earlier entry for the
same messenger), and with `--greeting` sends the owner a first direct message:

```sh
iyen setup slack --owner U0123456789 --ambient C0123456789 --greeting "Hi, I'm Iyen. I'm connected."
iyen setup telegram --owner 123456789 --ambient -1001234567890
iyen setup discord --owner 123456789012345678 --guests
```

Restart `iyen serve` afterwards; `iyen health` shows each ingress as `running`.
Voice messages are not transcribed by the adapters.

## Start and operate

```sh
iyen paths
iyen doctor
iyen serve
# In another shell:
iyen pi --model MODEL --effort high --cwd /absolute/project
iyen status lead
iyen health
```

Add `--on MACHINE` for a configured remote Pi session. Verify the exact session,
instance, generation and terminal address before lifecycle changes. A running
terminal, accepted inbox ACK or idle status is not proof of native delivery.
Use stable operation IDs, inspect receipts and preserve unknown outcomes.

The lead uses the service-supplied scoped bridge. Local administrative commands
are not a substitute for that capability. `iyen help` lists the actual installed
commands. Use the host process supervisor for `iyen serve` and, when configured,
`iyen watchdog loop`; do not activate old Codex/OMP launchd jobs.

## Historical compatibility

Keep old config, persona, registry/journal, mail, receipt, attachment, restart and
launcher journals intact. They document previous operations; they are not Pi
runtime targets. Inspect old stores read-only and configure new Pi state
separately. Never replay historical/unknown mail, resume a Codex thread, or pass
an OMP JSONL path as a Pi session. The retained legacy migration helper refuses
apply and only inventories stored lanes. See [legacy compatibility](legacy-compat.md).
