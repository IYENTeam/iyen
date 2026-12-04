# Historical compatibility boundary

The product lead and worker runtime is upstream Pi. Executable Codex/OMP lead
startup, attachment, reconnect, handoff and restart implementations are removed,
as are the old Python activation/connect scripts, launcher profiles and the
legacy lead-pane shim/installer. The old service and its watchdog/doctor cannot
be started from the supported CLI. A shipped `dori` executable dispatches Pi.

Retain these historical data readers and shared components:

- Config discovery and schema readers for existing installations and persona paths.
- Registry/journal history, statuses, claims, archival session IDs and revisions.
- Mailbox entries, operation IDs, receipt shapes and unknown delivery records.
- Runtime/OMP contract types used to deserialize historical records.
- Shared flow/control, binding fences, timing, reporting and messenger utilities.
- The read-only legacy `migrate` inventory helper; apply is refused.

These are data compatibility, not a way to resume an old runtime. Preserve old
config/state directories, attachment and restart journals, native session files,
capabilities and migration backups without rewriting or deleting them. Do not
convert archival IDs into Pi targets or replay queued/unknown historical mail.
Configure a separate Pi installation; any selective transfer requires explicit
owner authorization, exact identity and delivery evidence.

The Oracle mailbox adapter is a source adapter, not a lead launcher. It requires
an explicitly supplied supported scoped Pi bridge and exact verified binding;
its presence does not authorize switching or operating a live lead.

Historical specifications under `docs/specs/` remain design records. They do
not advertise supported executable entrypoints.
