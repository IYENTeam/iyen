export const EVENT_KINDS = ["milestone", "blocker", "question", "halted", "done"] as const;
export type EventKind = typeof EVENT_KINDS[number];
export type RunStatus = "queued" | "running" | "waiting" | "blocked" | "done" | "cancelled";
/** Only these statuses schedule further steps; every other status needs the lead. */
export const ACTIVE: ReadonlySet<RunStatus> = new Set(["queued", "running"]);

export type CreateRun = {
  launch_id: string;
  lane_id: string;
  brief: string;
  done_conditions: string[];
  /** Logical lead-side address. Never a callback URL: the lead polls. */
  reply_to: string;
  allowed_tools: string[];
};
export type RunEvent = { seq: number; kind: EventKind; summary: string; evidence_refs: string[]; created_at: string };
export type RunView = { run_id: string; status: RunStatus; step: number; last_seq: number; events: RunEvent[]; more: boolean };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/;
const text = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${name} must be nonempty text (max ${max})`);
  return value;
};
const list = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value) || value.length > 64 || value.some(v => typeof v !== "string" || !v.trim() || v.length > 512)) throw new Error(`${name} must be a list of strings`);
  return [...value];
};

export function parseCreate(raw: unknown): CreateRun {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("JSON object required");
  const body = raw as Record<string, unknown>;
  for (const field of ["launch_id", "lane_id"]) if (typeof body[field] !== "string" || !ID.test(body[field] as string)) throw new Error(`${field} is invalid`);
  const reply_to = text(body.reply_to, "reply_to", 256);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(reply_to)) throw new Error("reply_to is a logical address, not a callback URL");
  const allowed_tools = list(body.allowed_tools, "allowed_tools");
  if (allowed_tools.some(name => !/^[A-Za-z0-9_.-]{1,64}$/.test(name))) throw new Error("allowed_tools has an invalid tool name");
  return {
    launch_id: body.launch_id as string, lane_id: body.lane_id as string,
    brief: text(body.brief, "brief", 128 * 1024), done_conditions: list(body.done_conditions, "done_conditions"),
    reply_to, allowed_tools,
  };
}

export const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);

export async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
