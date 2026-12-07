# Pi commands and service controls

`iyen` is the Pi operator CLI. `dori`, if installed, runs the same dispatcher;
it cannot run the old Codex/OMP service. Use `iyen help` for the installed
argument contract and the exact service-supplied scoped bridge inside sessions.

| Commands | Purpose |
| --- | --- |
| `doctor`, `paths`, `serve`, `health`, `status [KEY]` | installation and exact Pi runtime readiness |
| `pi --model MODEL --effort LEVEL [--cwd DIR] [--on MACHINE]` | registered native Pi lead |
| `launch`, `adopt`, `can-launch` | bounded worker creation and verified adoption |
| `input`, `input-status`, `report`, `reply` | durable operations and receipts |
| `pause`, `resume`, `recover`, `reopen`, `retire` | explicit lifecycle control |
| `claim-done`, `object-done`, `close` | completion and checked cleanup |
| `thread VERB --id WORK`, `thread list`, `thread answer`, `thread audit` | work state per messenger thread (below) |
| `approval list`, `approval respond` | actual pending native interactions |
| `mail list`, `mail resolve` | explicit evidence-based reconciliation |
| `work start`, `work stop`, `work similar` | direct-work timing and reference evidence |
| `worklog`, `checkpoint`, `lesson` | commitments, stage evidence, repository reference |
| `watchdog` | Pi service diagnostics; inspect supported modes in help |
| `send`, `presence`, `transcribe`, `inbound` | configured messenger utilities |

Use stable operation/event IDs, preserve source ownership and original threads,
and reconcile unknown delivery before retrying. Never paste an approval answer
as ordinary runtime input or claim native readiness from a version string alone.

The Pi config is selected through `IYEN_PI_CONFIG` and `IYEN_PI_STATE_DIR`.
Historical `DORI_CONFIG`/`IYEN_HOME` discovery belongs to compatibility readers;
old stored tokens and IDs do not bind a Pi process. Scoped callers cannot invoke
operator startup, migration or local messenger utilities to bypass authorization.

Ingress adapters emit normalized source IDs and acknowledge only durable storage.
An ACK does not prove the lead read a message or replied. Owner messages are
routed to the lead; worker report-thread associations never capture owner
conversation. Preserve configured grants and guest authority limits. Ambiguous
input, expired native requests and stale generations stay held for reconciliation.

## Work state per thread

Each messenger thread (or branch `slack:C…/ts~2`) is one piece of work whose only
state record is the `th.*` label set of an hc terminal: the lane terminal while a
lane runs, otherwise a finished holder terminal. States are `received`, `active`,
`waiting_owner` (`th.wait` decision/review/hand/info with `th.ask_ts` and
`th.next_ask`), `blocked` (`th.block`), `handed_off` (`th.to`) and `done`
(`th.end` and `th.evidence`). There is no other work ledger; board, decision box
and re-asks read these labels.

`iyen thread` is the only writer. It checks the caller's role, the current state
and required fields, signs the result and writes it with hc. Lanes may only
`progress`, `block`, `need` (owner handwork or information) and `propose` a
completion candidate on work they hold. Only the lead completes work, and only
with `--evidence` in Done-signal syntax that reads back live; `cancelled` and
`declined` take a reference to the reason. `wait` and `ask` post the lead's
question in the work's own thread and record its ts. `thread answer` binds an
owner reply to exactly one awaited question in that thread; anything else is
refused as ambiguous.

The service follows `hc events` and reconciles from a snapshot on every
(re)connect and once a minute. It tells the lead about work left `received` for
two minutes, owner waits nobody asked about, due re-asks (once per `th.next_ask`),
and finished handoff targets. A managed lane terminal that exits or reports
`error`/`blocked` for ten minutes is recorded `blocked` and recovered once; a
second stop or a failed recovery only notifies the lead. Label changes not made
by `iyen thread` are reverted to the last signed state, removed records are
restored on a holder, and hand-made records are ignored. Stopping, recovering or
retiring a lane moves its record to a holder first; closing a lane never
completes its work.

`launch --media video|file` requires `--material`. Without it no lane, brief,
worktree or terminal is created; the work waits for the owner's information and
the lead's question is posted in the original thread.

`thread audit [--date D] [--write]` checks the 06:30 Asia/Seoul window: owner
requests without a work record, owner waits without `th.ask_ts`, done work
without `th.evidence`, and role bot ticket threads without state. `--write`
stores it under `threads/audit/` and merges one item per non-zero type into
`policy-review/<date>.json`, which the 07:00 board posts.

See [setup](setup.md), [sessions](sessions.md), [completion](done-protocol.md),
and [prompt policy](prompt-led.md). Old Codex/OMP runtime specifications describe
historical formats only, not supported launch instructions.
