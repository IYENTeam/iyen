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

## Slack

`iyen ingress slack` is the Socket Mode ingress adapter; `iyen serve` runs it from the
`ingress` config. It forwards DMs to the bot and @mentions of it from the listed owners
only, keeps each event in `stateDir/slack-ingress/pending.json` until the service ACKs
it, and re-emits pending events after a restart. Replies go through `hooks.threadReply`
with the thread reference `slack:CHANNEL/THREAD_TS`.

Create the Slack app from [slack-app-manifest.json](slack-app-manifest.json): Socket
Mode on, bot events `message.im` and `app_mention`, the App Home messages tab enabled,
and bot scopes `chat:write`, `im:history`, `im:read`, `app_mentions:read` and
`channels:history`. Install it, then create an app-level token with
`connections:write`. Start `iyen serve` with:

```sh
DORI_SLACK_TOKEN=xoxb-...       # bot token
DORI_SLACK_APP_TOKEN=xapp-...   # app-level token
DORI_SLACK_OWNERS=U0123,U0456   # owner user IDs, same as ingress owners
```

```json
"ingress": [{"id": "slack", "command": ["/absolute/path/iyen", "ingress", "slack"], "owners": ["U0123"]}],
"hooks": {"threadReply": ["/absolute/path/iyen", "send", "slack", "--ref", "{thread}", "--text", "{text}"]}
```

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
