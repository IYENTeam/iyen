import type { OmpTarget, OmpReceipt } from "./omp/contract.ts";
export type RuntimeState = "starting" | "idle" | "running" | "waiting_approval" | "waiting_input" | "pausing" | "recovering" | "failed" | "stopped";
export type ExternalHoldCode = "runtime-incompatible" | "handoff-interrupted" | "runtime-version-changed" | "runtime-version-unsupported" | "runtime-unavailable" | "identity-unverified" | "attachment-inconsistent" | "rebind-interrupted" | "runtime-failed";
export type ExternalHoldReason = { code: ExternalHoldCode; message: string; evidence?: Record<string, unknown>; at: string };
export type RuntimeRef = { kind: "codex" | "omp" | "pi"; omp?: OmpAttachment; backend?: "herdr-tui" | "external-current-session" | "hc-pi"; held?: boolean; threadId?: string; activeTurnId?: string; state: RuntimeState; hostInstanceId: string; generation: number; binaryVersion: string; model?: string; effort?: string; lastHeartbeatAt?: string; external?: { socketPath: string; binary: string; bridge: string; detachedAt?: string; holdReason?: ExternalHoldReason; firstHoldReason?: ExternalHoldReason; latestHoldReason?: ExternalHoldReason; reconnectBlocked?: boolean; reconnect?: { attempts: number; nextAttemptAt: string }; rebind?: { binary: string; binaryVersion: string } } };
export type Goal = { status: string; objective: string; tokenBudget: number | null };
export type RuntimeSnapshot = { threadId: string; state: RuntimeState; activeTurnId?: string; goal: Goal | null; held?: boolean; inputReady?: boolean };
export type RuntimeControl = {
  inspect(key: string): Promise<RuntimeSnapshot>;
  input(key: string, text: string, operationId: string): Promise<RuntimeInputReceipt>;
  hold(key: string, origin: "user" | "automatic"): Promise<RuntimeSnapshot>;
  release(key: string, origin: "user" | "automatic"): Promise<RuntimeSnapshot>;
  stop(key: string): Promise<void>;
};

export type OmpAttachment = { kind: "omp"; target: OmpTarget; attachmentInstanceId: string; attachmentGeneration: number; attachedAt: string; excludedInboxIds: string[]; detachedAt?: string; token?: string; bridge?: string };
export type RuntimeInputReceipt = { turnId: string; receiptKind?: "omp-session-entry"; receipt?: OmpReceipt };
