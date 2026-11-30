# CLI and runtime

The Bun/TypeScript package exposes dori. The lead attaches to the existing Codex conversation and shared daemon; worker TUIs run in Herdr with dedicated app-server endpoints; dori serve owns lifecycle state, monitor schedules and durable input/output ledgers. Herdr owns tabs, TUI start/resume, prompts, interactive controls and exit. The off-pane host uses an allowlisted Unix WebSocket observer; it cannot start/resume threads, submit turns, or answer approvals. Managed agents use the required `dori_runtime.control` stdio MCP tool; operator CLI and host control use local sockets. See sessions.md for Done signal grammar.

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

Unit tests use fake transports and clocks. The process integration test starts isolated fixture Codex/Herdr executables and Unix sockets; it never calls a model or messenger API.

## Configuration

Use ~/.dori/config.json or DORI_CONFIG. DORI_STATE_DIR overrides state placement. Config schemaVersion is 2. Legacy execution fields are rejected with a migration instruction.

| Field | Default / meaning |
|---|---|
| runtime.kind / binary / requiredVersion | codex / codex / 0.163.0 |
| runtime.externalBinary | optional CLI path for the borrowed shared daemon; defaults to runtime.binary |
| runtime.roles.lead / lane | compatibility defaults for existing workers; each new launch requires explicit model and effort |
| runtime.sandbox / approvalPolicy | workspace-write / on-request |
| runtime.startupTimeoutMs / rpcTimeoutMs | 30000 / 15000 |
| runtime.heartbeatIntervalMs / heartbeatTimeoutMs | 5000 / 20000 |
| stateDir | ~/.dori/state; registry, mailboxes and direct-task timers |
| workThresholdSec | 120 seconds; historical duration at or above this means delegate next time |
| defaultCwd / laneWorkspace | home / current Herdr workspace |
| leadWorkspace | optional lead workspace; falls back to laneWorkspace when omitted; also applies to recovery |
| autoPostReports | false; explicitly opt in to freshness-based raw report posting |
| nudgeAfterMin / postAfterMin / closeAfterMin | 15 / 20 / 5 |
| heavySlots / heavyMaxLoad | 1 / 80 |
| guard | load 150/80, free memory 20%, disk 50GB, 20 panes |
| hooks | threadReply, threadDone, transcribe argv templates |
| ingress | owner-filtered, replayable JSON-line source processes |

Models must be IDs from Codex model/list. Provider/model routes and silent model fallback are not supported. Managed worker startup requires the pinned version and doctor checks startup, authentication metadata, model selection and local tools without calling a model.

## Commands

Run dori help for all flags.

- `work start --title T [--tag TAG ...] [--thread REF] [--operation-id UUID]`: start a direct-task timer; return `{workThresholdSec,work}`. `work` contains a UUID id, title, tags, optional thread and `startedAt`. Repeat a start with the same UUID and content to retrieve its original record safely; changed content is refused.
- `work stop ID`: persist `endedAt` and `elapsedSec`, returning the record and threshold. Unknown or already-stopped ids fail without changing the record.
- `work similar [--title T] [--tag TAG ...]`: require a title or tag; return `{workThresholdSec,matches}` across completed direct tasks and completed lane cycles. Matching uses normalized words, character bigrams and tags. Running direct timers are excluded. Completed cycles remain discoverable after a lane reopens; execution ends at the final done claim when recorded, excluding the review window. Legacy lanes without claims use open-to-close time. History reads do not modify lane records.

Timers are private readable JSON at `<stateDir>/work/<id>.json` and survive service restarts. The service serializes timer writes. Start after the intake lookup and before work; stop immediately before the final reply and include start/end timestamps and elapsed seconds. Similarity supplies duration facts, not a routing verdict: delegate if similar work took at least the configured threshold; otherwise use the skill’s direct/complex-work rules. Resource HOLD is a recorded intent; only a deliberate identical lead retry can start it.

Managed MCP clients use `dori_runtime.control` actions `work-start` (`title,tags?,thread?,operationId` with a stable UUID), `work-stop` (`id`), and `work-similar` (`title?,tags?`). These are lead/operator-only; lanes cannot read or change direct-task timers. Operators use the CLI above, which calls the same service. No sandbox CLI or extra network permission is needed.


- serve: one state writer, socket owner, monitor supervisor. A second owner is refused.
- `dori health`: Reports event monitor liveness (`events.live`), whether the saved lead pane was found (`target.verified` and `target.paneMissing`), and manual recovery commands in `next`.
- lead / lead-attach --thread-id UUID --pane ID --cwd DIR: attach the verified current Codex session as the lead. Returns its absolute generation-scoped bridge. No new lead TUI or backend is created. Repeating the same identity is idempotent.
- After a successful re-attach, run `dori status lead` in the operator environment for the same profile. Use the returned `bridge` for the verified attachment; a replacement invalidates the previous wrapper. This lookup does not rotate credentials or change the lead. A `Forbidden` from a previously working scoped wrapper can also indicate it was revoked. For Oracle mailbox recovery and manual reconciliation, follow the [adapter runbook](../../iyen/scripts/oracle_mailbox/README.md).
- lead-detach --thread-id UUID: detach only the expected lead, revoke its bridge, and preserve the user session and daemon.
- After a supported daemon update, repeat lead-attach for the same UUID, pane, cwd and socket. It verifies the new binary/version while preserving attachment credentials, historical exclusions and eligible queued messages. Unknown delivery is never replayed. Public runtime.external.holdReason explains a hold; the ingress adapter's internal ACK confirms storage, not receipt by the lead.
- An attached lead receives eligible queued messages while idle or working, with approval/input/hold barriers; exact persisted user-message receipts confirm delivery. Unknown results are not replayed. Startup revalidates attachments without launching Codex. Managed pause/resume/close/recover commands do not apply to attached leads.
- launch KEY: validate Done, enforce resources, optionally create an owned worktree, create tab/host, persist thread.id, submit brief. Supply explicit --model and --effort and a stable --operation-id. Held launches never retry from service ticks or restart.
- input KEY --text-file FILE: structured input; active turns are steered. Paused inputs remain queued.
- report KEY --kind KIND --text-file FILE --event-id ID: milestone/blocker/question/done event. A done report alone does not claim completion.
- reply --thread REF --text-file FILE --operation-id ID: durable messenger hook send, available to lead/operator.
- pause/resume/claim-done/object-done/close: lifecycle operations; see done-protocol.md. Pausing a running turn without a native goal persists a continuation marker. Explicit resume queues one stable instruction to inspect confirmed state and continue unfinished work before clearing dispatch. Idle pauses and native-goal resumes do not start an extra turn; automatic releases do not enqueue continuation. Inspect mail for any unknown continuation outcome instead of replaying the original task.
- recover KEY: create a replacement host only after the old process is gone. It reuses a known thread or imports a legacy handoff into a new one. A thread created before registration is recovered from the host checkpoint. If creation itself is ambiguous, inspect Codex history and use recover KEY --thread-id ID; an already-known identity cannot be replaced.
- reopen KEY: new cycle on the same recorded thread, restoring an owned worktree when necessary.
- sync [--write]: read runtime/pane drift; write refreshes verified runtime state, never replaces a conflicting identity.
- watch/freshness/dead-panes/guard: compatibility status queries. The daemon owns the actual schedules; these do not launch duplicate loops.
- herdr-core (`hc`) is required: the service refuses to start without a working `herdr-core connect` event subscription, and Codex lanes launch in labelled hc terminals (`dori.managed=1`, `dori.lane=<key>`). OMP worker lanes have been removed; attached OMP leads remain supported.
- approval list: current pending server requests and generation-qualified IDs.
- approval respond ID --response-file FILE: legacy structured host requests only. Interactive TUI requests must be answered by the owner in the real Herdr pane; the observer never answers them.
- mail list: inbox, outbox, launch operations and sanitized failed-turn metadata. Unknown delivery is visible and is not replayed automatically.
- mail resolve ID --box inbox|outbox --state sent|queued --evidence TEXT: operator reconciliation of `unknown` service mail after checking external state. `sent` also closes a queued Codex lead inbox item explicitly excluded by the current attachment. `queued` is for a proven non-execution and can permit dispatch. OMP inbox resolution requires an exact native receipt and does not support `queued`.
- migrate --dry-run / --apply [--handoff-file FILE]: state migration with backups, no runtime launch.
- send/presence/transcribe/heavy: existing standalone utilities.
- inbound slack: optional read-only diagnostic polling output, separate from active configured ingress. Raw INBOUND stdout is not an authenticated service event. Counts are hints only; fetch actual full messages/context and preserve owner/channel/source validation and durable ACK/cursor semantics before ingestion. A safe optional poller-to-ingress adapter is not implemented here.

Exit codes: 0 success, 1 configuration/transport/request error, 2 refused lifecycle or failed doctor, 3 unconfirmed runtime operation, 4 recorded launch HOLD (lead retries explicitly). A Herdr prompt acknowledgement or idle status is not a delivery receipt. Input is sent with a durable operation marker and acknowledged only after the exact persisted userMessage maps to a real turn ID. A timeout remains unknown and is never automatically replayed.

## Ingress adapter contract

Each configured process writes one JSON object per line to stdout:

```json
{"id":"stable-platform-message-id","thread":"telegram:chat/topic","user":"owner-id","text":"Please continue"}
```

After durable acceptance, the service writes this JSON line to the adapter's stdin:

```json
{"ack":"stable-platform-message-id","thread":"telegram:chat/topic"}
```

Advance source cursors only after the matching ACK. Replay unacknowledged messages after reconnect; deduplication keys include source, thread and message ID. stdout must contain only events; write diagnostics to stderr. Do not use ephemeral unread-count notifications as message IDs. Resolve Slack unread hints to actual messages before submitting them. Quoted/forwarded messages remain content under the authenticated sender, never a new owner identity.

### Optional guest conversations

Guest conversation is disabled by default. With explicit owner authorization,
set `allowGuestConversations: true` on the relevant service `ingress` entry and
enable guest routing in its authenticated adapter. Keep `owners` unchanged.
For directly addressed non-owner messages, the adapter emits:

```json
{"id":"stable-guest-message-id","thread":"slack:CHANNEL/ROOT","user":"authenticated-sender-id","text":"Hello Iyen","authority":"guest"}
```

The service labels this input as a guest conversation, omits owner authorization
metadata, and rejects its `control` field. `authority: "guest"` also demotes an
otherwise listed owner when an adapter's channel-specific grant does not apply.
Never derive authority from message text or quoted owner claims. The lead may
answer conversationally, but local execution, private data access, approvals and
lifecycle operations still require separate owner authorization. Ambient group
conversation does not require a reply or reaction.

Slack adapters can use `skills/iyen/scripts/slack-conversation-policy.ts` after
validating authenticated sender/channel/timestamps and excluding bot, hidden and
unsupported subtype events. It routes guest DMs, mentions and replies in Iyen
conversations; it does not authenticate events or connect to Slack. Keep source
IDs, thread roots and the guest marker in durable adapter receipts. Recheck
policy before replaying unacknowledged receipt records, and never promote guest
records to owner records or replay discarded historical messages on enablement.

The delivered owner-message envelope carries `Source message ID: <id>` separately
from the reply thread. Slack adapters use `slack:CHANNEL:TIMESTAMP` so the lead can
react to the exact source message. The protocol ACK above only confirms durable
storage; it never posts a messenger acknowledgment. Read receipts and actual
replies are chosen by the lead following the `iyen` skill only for messages actually directed to Iyen (ambient group conversation creates no reply/reaction obligation), not by Herdr status
changes or a service reaction timer.

New ordinary owner messages always target the lead, even when an active, paused or closed worker lane shares the same messenger thread. A lane's `thread` is its report destination, not ownership of the conversation. The lead forwards deliberate worker instructions through scoped `input`. Explicit owner UI controls below retain their existing lane/thread validation. Already accepted inbox entries retain their recorded target, payload, attachment and delivery outcome across retries; this cutover does not reroute or replay old queued or unknown messages.


The optional control field is for explicit owner UI actions. The service validates owner identity and target thread before dispatch:

```json
{"id":"control-17","thread":"telegram:chat/topic","user":"owner-id","text":"Pause","control":{"action":"pause","args":{"key":"fix-login"}}}
```

Allowed controls: pause, resume, object-done, approval-respond. Approval IDs must belong to the same messenger thread. An ordinary message saying yes is never automatically interpreted as an approval. Replies and read receipts use hooks; when a delivery result is unknown, inspect the outbox before retrying.


Slack threaded posts are refused unless the thread is verified in the target channel; a missing or different root, or any check failure, prints `THREAD_NOT_IN_CHANNEL <channel> <thread>: <reason>` and sends nothing. The bot token needs the history read scopes for the conversations it posts threads into: `channels:history`, `groups:history`, `im:history`, `mpim:history`.

## Approval response examples

Command/file change: {"decision":"accept"}, {"decision":"decline"}, or {"decision":"cancel"}. Only one-shot decisions are accepted.

User input: {"answers":{"question-id":{"answers":["answer"]}}}; IDs must match the pending questions.

Permissions: {"permissions":{},"scope":"turn"} declines additional access. Explicit grants must be a subset of the request; turn/session scopes are supported. The service never broadens a grant.

MCP elicitation: {"action":"accept","content":{...}}, or action decline/cancel. Unsupported server request kinds receive a protocol error rather than implicit approval.

## Storage and recovery

state/lanes includes the lead record as lead.json. state/journal is append-only and fsynced before snapshot ACK. Host bootstrap and credentials are private files under state/hosts; runtime files record thread identity and local pause barriers. inbox/outbox/operations preserve queued, sending, sent and unknown outcomes. A crash changes incomplete sending entries to unknown on startup.

The default command sandbox can block Unix socket connections. Do not broaden network access for lifecycle operations: the required stdio MCP server calls the service with a lane-scoped capability. The local managed CLI wrapper is for operator tooling and supplies context from a private file even when parent shell filters remove variables.

Each managed thread exposes only `dori_runtime.control` with `enabled_tools = ["control"]` and the tool-specific `tools.control.approval_mode = "approve"`. This service-owned channel handles already authorized Dori operations; service lead/lane permissions and owner-only approvals still apply. Command sandbox/approval policy, other MCP servers and managed/strict denials remain unchanged. The generic control tool is not marked read-only. These settings use the pinned Codex 0.163.0 [MCP tool policy](https://learn.chatgpt.com/docs/extend/mcp).

A successful `turn/start` response is retained as a known input receipt. Later observational status failures cannot convert it to an unknown delivery or trigger a new start; runtime events preserve completion that arrives before the response.

The socket directory is a private /tmp/dori-UID-HASH directory derived from stateDir. Control tokens are never command-line arguments. This is local-user isolation, not a security boundary against arbitrary code running as that same OS user.

Host connection loss holds its goal and turn; failed stop confirmation terminates the owned Codex process. Reconnect does not silently resume a held lane. Inspect status/mail, then explicitly resume. For unknown external sends, inspect the actual messenger before marking sent or retrying through the original reply command.

A final failed Codex turn is recorded even while the host remains healthy. Each host-instance/turn pair produces one actionable lane-to-lead notice, or a direct owner-thread notice for a failed lead. Lead notices wait for the sent input receipt to identify the originating thread, including when completion arrived before the receipt. Only fixed error categories and guidance are retained; raw error messages and command output are excluded. Notices use the durable outbox and configured threadReply hook, and uncertain notice delivery is never automatically retried. Without a hook the notice remains queued in the outbox. Failed tasks are not replayed.

The current journal retains history without rotation. Archive completed state only while the service is stopped, and keep the snapshot/journal pair together. Live connector compatibility, real model behavior and deployment-specific OS sandbox policy should be validated in a separate state directory before migrating production work.

## Optional real-protocol smoke test

```sh
DORI_LIVE_PROTOCOL=1 bun test test/integration.test.ts
```

This initializes the installed Codex 0.163.0 with a temporary home, creates a thread and verifies the required stdio MCP tool catalog. It does not start a model turn. The normal process integration still uses fixture runtimes. A network-off workspace-write command probe revealed that direct socket IPC is blocked on macOS; that is why managed agents use stdio MCP.

Protocol and configuration references: [Codex App Server](https://learn.chatgpt.com/docs/app-server), [Shell environment policy](https://learn.chatgpt.com/docs/config-file/config-advanced). Per-thread MCP setup is also checked against the locally generated version-specific schema and the opt-in smoke test.

## Managed worker runtime and recovery

`session-host` is an off-pane supervisor. It starts a dedicated app-server Unix socket, then uses `herdr agent start` to run the interactive TUI with an explicit `--remote` endpoint. The first prompt is a tiny handshake, never the full task. The exact backend-owned thread ID is verified against the handshake/resume and reported to Herdr before task dispatch. A missing or `notLoaded` thread, changed TUI occupant, unknown goal, or duplicate receipt blocks dispatch.

The sidecar inherits the established Codex settings/auth/history (default CODEX_HOME, optional `runtime.settingsHome`). It does not copy auth snapshots or replace user tools/plugins. Protected `hosts/<key>.codex/settings.json` records the settings-home path and process-scoped overrides: role model/effort, OpenAI provider, sandbox/approval, role developer instructions, required scoped Dori MCP, native goals, disabled unregistered spawning. Target-pane HERDR IDs are verified before backend hooks run. The executable shim uses an absolute resolved binary and shell input contains paths, never capability tokens. New remote TUIs receive explicit sandbox/approval flags; remote resume omits flags that Codex rejects. Before dispatching any task, the exact handshake turn’s owned rollout context must match the configured sandbox and approval policy. A banner or backend default is insufficient evidence.

Pause persists the dispatch barrier, uses native `/goal pause` and Escape through Herdr, and reads back both goal inactivity and stopped original turn. Resume reactivates only the unchanged paused goal, preserving its budget. Unknown state remains held. Automatic/user control origin is recorded by Dori; native slash-command provenance belongs to Codex's TUI. A recovery with an active goal is refused before opening the TUI. Inspect and reconcile it explicitly; do not claim a successful pause from terminal status.

Blocked transitions create one durable lead/owner notice pointing to the real TUI. Resolved transitions close that notice; a later block creates a new notice. Deliberate close waits for TUI exit before stopping its owned sidecar, and does not emit a false runtime-disconnected failure. Service-loss watchdogs retain the held barrier and interrupt or terminate only their owned backend. PID, bootstrap and checkpoint records remain for recovery; do not delete them to force a second writer.

Existing visible sessions reopen with the same recorded thread. Legacy private-RPC sessions use an operator-authenticated handoff because remote resume can preserve obsolete developer instructions. After fully stopping the old host/backend and closing its TUI, use:

```sh
dori recover WORKER_KEY --new-session --handoff-file /absolute/path/verified-handoff.md
dori status WORKER_KEY
dori mail list
dori resume WORKER_KEY
```

The handoff must identify the old thread/history path, confirmed work, pending work and unknown operations. Recovery preserves `runtimeHistory`, old bootstrap/checkpoints and the handoff under `hosts/history/`; the original Codex history remains in its established home. The new session starts held and the handoff queues durably until explicit resume. This is a new identity, not claimed thread continuity. Existing unknown inbox/outbox rows still require explicit reconciliation.

Untrusted working directories retain Codex’s real folder-trust UI. Startup reports a blocked TUI; Dori does not accept trust or write global project trust on the owner’s behalf. Use an already trusted workspace or resolve the visible trust UI explicitly before launch.

## Prompt-led commitments and recovery

See [prompt-led.md](prompt-led.md) for worklog, checkpoint and repository lesson operations, stable event IDs, observation, migration and the explicit owner-response loop. These records never schedule work.


### Failed managed Codex startup cleanup

`retire KEY --operation-id ID --evidence TEXT --expected-instance ID --expected-generation N --expected-terminal-id TERMINAL` is available to the current scoped lead for recovery-held managed Codex lanes without a registered or saved native thread. Both recorded host and private backend PIDs must be absent; missing process evidence or reused/live PIDs block cleanup. It validates the pane, tab, cwd, managed agent name and exact terminal before closing only that pane. Use `--expected-terminal-id absent` to retire an already absent pane without closing any present occupant.

Retirement preserves files and all inbox/launch receipts, including unknown outcomes. It is not Done, recovery, or permission to replay. A persisted close attempt is never blindly repeated: retry the same exact operation only to reconcile observed absence. Failed observations are not absence. The result distinguishes host/backend exit and pane absence from proof of every descendant process exiting. The lead separately verifies worktree preservation and active users before removing it.
