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

See [setup](setup.md), [sessions](sessions.md), [completion](done-protocol.md),
and [prompt policy](prompt-led.md). Old Codex/OMP runtime specifications describe
historical formats only, not supported launch instructions.
