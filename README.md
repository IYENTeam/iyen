[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi runtime

Iyen runs its messenger lead and worker lanes with upstream Pi, coordinated
through Herdr Core (`hc`). The service owns durable registry/mail state and
exact machine-qualified session bindings. Pi owns reasoning, tools and native
turns. An idle terminal or inbox ACK is not a delivery receipt.

## Install and start

Requirements: Bun, Node.js, upstream Pi, Herdr Core, and configured provider and
messenger authentication. Use git for repository work and gh for GitHub signals.

Install original Pi into a separate prefix so SenPI can keep its own `pi` command.
Iyen supports `@earendil-works/pi-coding-agent` **1.8.x**; the pinned example uses
1.8.0. The installer and host resolve symlinks and verify the npm package name,
version, CLI entry and reported version; a wrapper or SenPI/OMP binary is rejected.

```sh
npm install --prefix "$HOME/.local/share/iyen/upstream-pi" @earendil-works/pi-coding-agent@1.8.0
export IYEN_PI_BINARY="$HOME/.local/share/iyen/upstream-pi/node_modules/.bin/pi"
"$IYEN_PI_BINARY" --version
# From the repository root; requires git, Bun 1.3+, Python 3, Node.js and hc:
bash install.sh
```

Set absolute paths on each selected machine. Replace the placeholders below;
`node` must also be absolute. Manual `bun link` does not create this config.
The installer creates it only when absent and preserves an existing file.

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
