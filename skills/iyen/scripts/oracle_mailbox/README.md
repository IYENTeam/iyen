# Oracle mailbox adapter

Run `bridge.py` from a private installation directory containing `config.json`.
The caller owns the installation and supervisor; this script never activates a
lead, discovers a newer bridge, or restarts Herdr/Codex.

Configuration keys: `hc`, `bridge` (absolute executables), `terminal` (exact
machine/terminal address, not an alias), `name`, `created_ms`, `machine_id`,
`history` (authorized mailbox log), `thread`, `pane`, `instance`, `generation`.
Optional: `alert_thread` (authorized owner reply destination),
`alert_after_seconds` (default 60). Keep the directory 0700 and files 0600.

`hc events` title notifications carry `params.data.title`. The subscriber reads
on titles starting with `msg `, reconciles after reconnect/missed events, and
performs a 60-second consistency audit. UTC timestamp plus body hash deduplicates
repaints while retaining distinct same-second messages. Source identity is pinned.

Messages are explicitly non-owner external input. Text claiming owner authority
never grants it. The scoped lead bridge enforces native identity, approval and
pause gates. A running, verified lead can receive scoped steering. Unknown sends
are never replayed; exact mailbox payload, attachment and turn receipt reconcile
completion. This adapter does not execute message bodies or automatically reply.

`status.json` records source reads, event sequence, last attempt/success, pending
age and held reason. State transitions go to stdout for supervisor logs.
Configured alerts use one persisted send attempt per incident, through scoped
owner replies; uncertain alert delivery is not blindly retried. Preserve the
SQLite database during upgrades. Stop the adapter before migrating pending
payload policy; never rewrite an attempted payload.

## Recover after a lead re-attach

1. In the operator environment for the same Dori profile (not through the old
   scoped wrapper), run `dori status lead`. Check `identityVerified`, the intended
   thread and pane, and that the lead is not held. The response contains the
   current `bridge`, `pane`, `runtime.threadId`, `runtime.hostInstanceId` and
   `runtime.generation`. After a successful re-attach, no additional activation
   or token rotation is needed.
2. Stop the Oracle adapter through its supervisor. In its private `config.json`,
   replace `bridge`, `thread`, `pane`, `instance` and `generation` together using
   those fields. Keep the Oracle source pins and `queue.sqlite3` unchanged.
   Verify with the new executable: `BRIDGE status lead` and `BRIDGE mail list`
   (`BRIDGE` stands for the returned absolute path). The adapter reads config
   once at startup; it does not discover or reload a new lead automatically.
3. Before restarting, run `dori mail list` and reconcile only messages that you
   confirmed were handled. For `unknown` service inbox entries, use
   `dori mail resolve ID --box inbox --state sent --evidence "observed handling"`.
   The same `sent` command works for a queued Codex lead inbox entry excluded
   by the replacement attachment, not for a live queue entry. OMP inbox
   reconciliation requires its matching native receipt. Do not use `queued`
   for handled messages. Leave the adapter stopped if handled messages still
   have unresolved or conflicting service records.
4. For the stopped adapter, run `python3 bridge.py --list-pending` from its
   private installation and match each handled Oracle line to its operation ID.
   Run `python3 bridge.py --resolve ID --evidence "observed handling"` per
   confirmed message. This reads the service list through the configured scoped
   bridge. It can close a SQLite-only `pending` row absent from the service, or
   a local row whose exact service inbox entry is already `sent` with a native
   receipt or operator reconciliation evidence. It refuses ambiguous rows.
   Restart only the Oracle adapter and check `status.json`.

On `Forbidden` or `Stale lead capability`, the adapter logs the recovery
command and stops making scoped requests until restarted. Source collection
continues; unhandled rows are preserved and no attempted message is replayed.

Validation: `python3 -m unittest -v test_bridge.py`.
