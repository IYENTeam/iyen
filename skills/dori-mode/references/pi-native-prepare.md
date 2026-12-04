# Preparing an upstream Pi TUI

`src/pi/native.ts` exports:

```ts
prepareNativePi(cfg: PiConfig, {
  on?: string,
  cwd: string,
  model: string,
  effort: string,
}): Promise<{
  address: string;
  instance: string;
  sessionId: string;
  target: PiTarget;
  native: true;
}>
```

The operator prepares one ordinary interactive upstream Pi 1.8.x TUI in HC. It does not attach a lead or send any prompt. Run `iyen prepare --cwd /absolute/path --model PROVIDER/MODEL --effort high`, then pass its address and session ID to `iyen lead-attach`. `target` is compatible with `inspectPiTerminal`, `callPi` and `stopPi` from `transport.ts`.

The selected machine must explicitly configure absolute `node`, official `binary`, and private `root` paths. An optional `agentDir` selects that machine's existing native Pi profile. Credentials are never copied. Native tools, discovered extensions, settings and the interactive terminal remain available. The launcher verifies the installed package name, supported version and actual CLI entrypoint. There is one Pi process, running its normal TUI; there is no background RPC Pi writer.

Preparation deploys `host.mjs`, `native-launch.mjs`, and `native-extension.mjs` into the machine's private root. An isolated instance directory contains the control spool, scoped `iyen` executable and Pi sessions. HC receives the same identity/fingerprint labels as the existing transport, plus `dori.pi.mode=native`. The returned address comes from HC. The extension reports `getSessionId()` and `getSessionFile()` from Pi's official readonly session manager; neither a process name nor a guessed session UUID establishes identity. Preparation attests the live model, thinking effort and extension capabilities before setting the session labels.

`native-extension.mjs` implements the existing host spool actions:

| Action | Native behavior |
| --- | --- |
| `inspect` | Exact session identity, current model/effort, runtime state and capability flags. |
| `input`, `operation` | Official `sendUserMessage`, one-use correlation envelope stripped by the input hook, exact official message object/entry identity, and fsynced JSONL receipt. Reused operation IDs never replay an uncertain input. |
| `hold` | Persistently fence service extension input, call official `abort`, and require idle state and no queued messages before confirmation. |
| `release` | Require idle state, no queue, no failed runtime and no blocking native UI prompt. |
| `approvals` | Observe official TUI UI-prompt events. Entries include `expiresAt` and `replySupported:false`. An expired entry does not make a still-blocking UI prompt input-ready. |
| `approval` | Unsupported: the official native API exposes no remote UI response method. Answer in the exact TUI. `capabilities.approvalReply` is false. |
| `stop` | Acknowledge the spool request, then invoke official graceful shutdown. Existing `stopPi` separately verifies terminal exit. |
| `control`, `take-control`, `finish-control` | Scoped service requests through the `iyen_control` tool or scoped CLI, with exact IDs, bounded expiry and idempotent result acknowledgement. Expired requests cannot be completed or delivered again. |

The native API does not expose queue clearing (`capabilities.clearQueue=false`). A hold encountering queued work fails closed with its input fence retained; it does not claim that queued work was cleared. Hold fences service input; a human retains normal terminal controls. A blocking prompt must be answered in the TUI. Capability checks reject an incompatible official extension context.

Session switch, fork and tree navigation are cancelled while this address is bound. Quitting or reloading the extension marks its manifest stopped. Prepared instances are single-use: an existing lease/manifest is retained for reconciliation, never treated as permission to relaunch or infer a replacement. Startup uncertainty reports the exact address, instance and control directory; it does not launch again or kill a guessed process. Spool requests are bound to the instance and extension boot ID and expire before execution after 30 seconds. Input receipts have a 30-second acquisition window; scoped service requests expire after 115 seconds.

Validation is in `test/pi-native.test.ts` and `test/pi-native-transport.test.ts`. The first checks the official extension contract, receipts, unsupported approvals, expiry and fail-closed behavior. The second executes real deployment programs against an isolated HC boundary, including remote qualification, exact labels and uncertain-launch reconciliation. An isolated real Pi 1.8.0 TUI was also exercised through a PTY with a deterministic in-process provider and an empty disposable auth profile, without network or messenger traffic. Full HC end-to-end validation requires a host allowed to start HC's socket; this worker's sandbox blocked both the normal HC lock and a temporary HC core.
