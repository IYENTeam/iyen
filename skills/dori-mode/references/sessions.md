# Pi session lifecycle

The lead and lanes run upstream Pi through Herdr Core. A runtime binding includes
its exact machine-qualified terminal address, instance, Pi session ID/file,
working directory and generation. Verify that binding before input or control;
never use the latest session, active tab, cwd alone or an arbitrary idle terminal.

Start the lead with `iyen pi --model MODEL --effort LEVEL [--on MACHINE]`.
Use the supplied scoped bridge for worker `launch`, `input`, `input-status`,
`pause`, `resume`, `recover`, `reopen`, `report` and completion controls.
Use `iyen help` for exact lead detach, handoff and restart arguments.
Codex/OMP lead attachment and their Python helpers are removed.

Stable operation IDs and durable receipts reconcile repeated requests. Unknown
startup or input is not permission to launch a second session or resend a prompt.
Owner pause, approval, completion review and unresolved delivery remain barriers.
A request to wait pauses immediately; resume requires explicit owner permission.

A worker's done claim, native turn ending or idle status does not establish its
Done conditions. Check artifacts, tests and external signals. Retain worktree
branch/SHA and runtime history before verified cleanup. Preserve unrelated
terminals and focus. See [completion protocol](done-protocol.md).

Historical Codex/OMP identifiers and mail remain archival. They never authorize
new Pi attachment or automatic delivery. Inspect them read-only; do not change
an operational installation as part of repository checks.
