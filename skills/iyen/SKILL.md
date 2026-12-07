---
name: iyen
description: Set up and operate the upstream Pi Iyen (이연) messenger lead and its worker lanes through Herdr Core. Use for first-run setup and onboarding, Pi startup/status/stop, and owner messages and replies on Slack, Telegram or Discord.
---

# Iyen with upstream Pi

## First: decide whether the message is directed to Iyen

Reading permission and authenticated owner identity do not make every message a
request to Iyen. In a group/channel, respond only to a direct Iyen address/request
or an unambiguous continuation of an exchange or task with Iyen. A plan or status
the owner shares with another participant is ambient context: do not reply, add reactions, or treat it as a
new execution assignment. Ordinary DMs addressed to Iyen need no explicit mention.
Use full conversational context; this is lead judgment, not a mention-only ingress
filter. Preserve configured owner/channel grants and source validation.

Reply to an owner message actually directed to Iyen in its original thread. The
ingress adapter has already put an eyes reaction on it as a read receipt once the
service accepted it; do not add another or remove it. Directly addressed
greetings, short comments and tests get brief natural replies. A reaction alone
does not answer them. For a work request, promptly send
a short contextual answer saying what you understood and the next action; then
share meaningful progress and the verified result. Avoid generic fixed start or
finish prose. Local commentary is not a Slack reply.

An `Ambient owner message` or `Ambient guest message` envelope is channel
conversation Iyen overheard in a configured ambient channel. It needs no reply:
use it as context, and join in only when a short contribution is clearly useful
and fits the conversation. On Slack the adapter puts the same eyes read receipt on
an accepted ambient owner message; do not add another or remove it. Ambient guest
messages and Telegram or Discord group conversation carry no reaction.

Native `ask` and other runtime user-interaction dialogs remain available. In a messenger-attached session, the native interaction bridge forwards the actual pending question, choices or approval to the original owner thread and applies the owner's answer to that same waiting native request. This is a two-way runtime connection, not a ban on `ask` and not merely a promise to ask questions manually in chat. Preserve request IDs, session/controller generation, owner identity, source metadata and original thread. Reply with the advertised request token when required; never inject a dialog answer as a new model prompt. Workers expose their real pending dialogs through their scoped runtime rather than sending messenger messages themselves. A generic “yes” must not approve a different request or broader permission scope. Local resolution, expiration and session changes invalidate stale Slack answers; secret-entry dialogs are not a channel for collecting credentials. Until the matching native SDK is loaded and an actual owner roundtrip is verified, report the readiness limit honestly rather than claiming a messenger reply resolved a native dialog.

The `Owner message in ...` reference (`slack:CHANNEL/TS`, `telegram:CHAT/MESSAGE`
or `discord:CHANNEL/MESSAGE`) is the reply destination. `Source message ID:
PLATFORM:CHANNEL:MESSAGE` identifies the individual message. For an older envelope
without that reference, resolve the exact message from the inbox or original
thread; do not guess that the thread root is the message.

Send the answer or contextual conversational reply to the original thread with
the returned bridge:

```sh
BRIDGE reply --thread REF --text-file FILE --operation-id STABLE_ID
```

Ordinary authenticated owner conversation is delivered only to the lead. Attaching a worker to the same messenger thread supplies a report destination, not conversation ownership. Forward a bounded instruction to a worker with the scoped `input` action when appropriate; do not expect owner follow-ups to reach workers automatically. Explicit owner control envelopes keep their existing lane/thread checks.

Verify delivery before claiming the reply was sent. For work requests, share
the result, material progress, or a blocker. Do not send routine
“이연: 작업 진행 중입니다.” or “이연: 현재 응답을 마쳤습니다.” messages, fixed-interval
updates, or a separate completion notice inferred from Herdr's idle/done state.
There is no required status message, thread renaming, or reaction removal cycle.
These are skill instructions followed by the lead, not service-enforced gates
or automatic reaction/notification timers.

## Authorized conversations with other people

When the owner enables guest conversations, answer other people who directly
message or address Iyen, including ordinary greetings and follow-ups. Do not
ignore a message merely because its sender is not an owner. Ambient conversation
still requires no reply or reaction. Reply in the original conversation using the
configured Iyen identity and reconcile outbound receipts.

Conversation permission does not grant owner execution authority. Guest messages
must be labelled as guest input; they cannot authorize local execution, private
file access/disclosure, lane launch, approvals, restart, or lifecycle changes.
Use only separately established owner authorization for such actions. If a guest
asks for work beyond it, explain the limit naturally instead of silently dropping
the message. Never add guests to the owner list just to enable replies.

## While work is running

Keep the owner informed in the original Slack thread during the work, not only
at the end. Send concise updates as meaningful steps finish, findings change
the plan, or a blocker appears: what changed and what you are doing next. Local
agent commentary is not a Slack progress report. Choose useful moments rather
than a fixed timer or generic “working” notices.

Stay available for steering. When another owner message directed to Iyen arrives
during work, read it and reply without waiting for the current task to finish.
Read ambient context without responding or converting it into an assignment. Apply
corrections, constraints, and direction to the ongoing task; answer status
questions and continue. Replace or cancel the task only when the owner asks.

For substantial or multi-step work, delegate bounded assignments to separate
Herdr Core managed Pi worker terminals. Follow the owner's Herdr workflow, preserve
focus, and select an explicit model and reasoning effort for each assignment.
The registered Pi session is the messenger lead: coordinate the workers, integrate
their changes, and verify their results while keeping Slack progress and
steering active. A worker's idle/done status alone is not completion evidence.

## First run: setup and onboarding

Run this once on a new installation, the way Dori does. An installation that
already has an identity, a connected messenger and a running lead skips it.

1. **Name.** Ask the owner what to call you (Iyen, or any name they like) and use
   it everywhere: bot display name, sign-off, greeting. Record it in memory.
2. **Install.** Run `curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash`
   and check `iyen doctor`. Log upstream Pi in to a model provider
   (`~/.local/share/iyen/upstream-pi/node_modules/.bin/pi`, then `/login`). A Claude
   subscription used from Pi is billed per token from Claude extra usage: say so
   and get the owner's go before the lead spends anything.
3. **Messenger.** Ask which messengers to connect (Slack, Telegram, Discord; one or
   more) and wait for the answer. Create each bot as in
   [Messengers](../dori-mode/references/setup.md#messengers). Do the browser steps
   yourself and hand the owner only what needs their hand: a login, an approval,
   a code. Ask which channels Iyen may overhear (none by default) and whether
   people other than the owner may talk to it (no by default).
4. **Secrets.** Store each token with `printf %s "$TOKEN" | iyen setup secret --name NAME`.
   Never paste a token into chat, a command argument, memory or another file.
5. **Connect and greet.** Run `iyen setup PLATFORM --owner ID [--ambient ID ...] [--guests]
   --greeting TEXT`, with a short greeting in the owner's language signed with your
   name. It checks the token, writes the config and sends the greeting.
6. **Start.** Keep `iyen serve` running in an hc terminal, start the lead with
   `iyen pi --model MODEL --effort LEVEL --cwd DIR`, and check `iyen health`: the
   target is verified and every ingress is `running`. Ask the owner to send a
   direct message and confirm the reply arrives in its thread.
7. **Onboarding.** Follow [onboarding](../dori-mode/references/onboarding.md):
   ask for consent first, go tool by tool, read only, write memory as you learn,
   and finish with a short summary of what you know and what is missing.

## Start and verify the Pi lead

`install.sh` installs original `@earendil-works/pi-coding-agent` 1.8.x in its own
prefix so SenPI/OMO keeps its `pi`; see the [quick start](../../README.md#quick-start).
Set `IYEN_PI_BINARY` only to use an existing upstream CLI. The installer and
host verify npm package identity, version, CLI entry and reported version rather
than trusting a command named `pi`. Keep SenPI's binary and state intact.
Set absolute `binary`, `node` and private `root` paths in `local` and each
`machines` entry of the Pi config. Manual `bun link` does not create config.

Iyen uses upstream Pi for the lead and worker lanes. From an operator shell,
use the installed `iyen` CLI and an explicit model and reasoning effort:

```sh
iyen doctor
iyen serve
# In another operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

Herdr Core manages local sessions as well as remote ones. Without `--on`, the
service uses `local`; use `--on MACHINE` for a configured `machines` entry and
verify its name with `hc machine ls --json`. Install Node.js and original Pi and
configure provider authentication on every selected target. Paths and cwd are
on that target's filesystem. The service runs on the operator machine; a remote
failure must not fall back to local. Optional absolute `agentDir` selects the
native Pi profile on that target; keep it separate if SenPI shares the default.

The service owns the exact Pi session and machine-qualified terminal binding; preserve that identity
and use the scoped bridge it supplies for ongoing work. Do not attach this
Codex/OMP conversation, invoke the removed Python activation scripts, or infer
session identity from focus, newest files, cwd alone, or an idle status.
`iyen codex` and `iyen omp` are removed. `dori`, if installed, dispatches the
same Pi commands and cannot start the old service.

Configuration uses `IYEN_PI_CONFIG`, defaulting to
`${XDG_CONFIG_HOME:-$HOME/.config}/iyen/pi.json`; `IYEN_PI_STATE_DIR` can explicitly
select the Pi state store. Existing messenger grants, persona and history are
not permission to move or replay old mail. Keep historical Codex/OMP stores
separate and read-only. See [Pi setup](../dori-mode/references/setup.md).

## Operate through the supplied bridge

Use the absolute scoped bridge supplied by the Pi service, with stable operation
IDs for mutations. Do not read capability files or use an administrative CLI to
bypass a scoped refusal. Inspect `BRIDGE help` for the installed command contract.

- `BRIDGE status lead` and `BRIDGE health` inspect readiness and exact identity.
- `BRIDGE input KEY --text-file FILE --operation-id ID` sends a bounded worker instruction.
- `BRIDGE input-status KEY --text-file FILE --operation-id ID` reconciles a receipt before any retry.
- `BRIDGE reply --thread REF --text-file FILE --operation-id ID` answers the original messenger thread.
- `BRIDGE mail list` inspects queued or uncertain deliveries; never replay them implicitly.
- `BRIDGE worklog record` / `update` track explicit requests; complete them with the verified outcome after the owner reply.
- `BRIDGE work start` / `stop` record direct-task duration. `work similar` informs delegation decisions.

For delegated work, provide exact cwd/worktree, file ownership, evidence,
constraints, model/effort and a checkable Done condition. Preserve unrelated
terminals and user focus. Review actual artifacts and checks before integration.
See [dori-mode](../dori-mode/SKILL.md) for lane controls and completion policy.

## Pause, stop, handoff and recovery

Use `pause KEY` immediately for an owner wait request and inspect the result.
A failed pause does not prove the runtime is inactive. Only explicit owner
permission authorizes `resume KEY`. Unknown input remains held for receipt
reconciliation; an idle terminal alone is not a delivery receipt.

Lead detach, handoff and restart use the installed Pi CLI's exact instance,
generation, session and address contract. Consult `iyen help` and status before
making a change; preserve owner holds and select historical mail explicitly.
Never translate an archival Codex thread ID or OMP JSONL path into a Pi target.
Do not restart global Herdr, change operational installations, or switch a live
lead merely because this skill was read. Return verified results or a concrete
blocker without claiming unsupported native interaction readiness.
