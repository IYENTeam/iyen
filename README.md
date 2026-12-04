[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi runtime

Iyen runs its messenger lead and worker lanes with upstream Pi, coordinated
through Herdr Core (`hc`). The service owns durable registry/mail state and
exact machine-qualified session bindings. Pi owns reasoning, tools and native
turns. An idle terminal or inbox ACK is not a delivery receipt.

## Install and start

Requirements: Bun, Node.js, upstream Pi, Herdr Core, and configured provider and
messenger authentication. Use git for repository work and gh for GitHub signals.

```sh
cd skills/dori-mode/scripts
bun install --frozen-lockfile
bun link
```

Configure `${XDG_CONFIG_HOME:-~/.config}/iyen/pi.json` (or `IYEN_PI_CONFIG`) using
[the Pi setup guide](skills/dori-mode/references/setup.md) and the
[example](skills/dori-mode/references/config.example.json). Select a separate Pi
state store; `IYEN_PI_STATE_DIR` can override it. Do not overwrite old settings.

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
