import { createHmac } from "node:crypto";
import { parseThreadRef } from "../messenger/ingress-core.ts";
import { LANE_KEY } from "../registry.ts";
import { doneSyntaxErrors } from "../signals.ts";

/**
 * One work item per messenger thread (or thread branch). Its only state record
 * is the `th.*` label set of an hc terminal: the lane terminal while a lane runs,
 * otherwise a finished "holder" terminal that exists only to carry the labels.
 */
export const STATES = ["received", "active", "waiting_owner", "blocked", "handed_off", "done"] as const;
export type ThreadState = typeof STATES[number];
export const WAITS = ["decision", "review", "hand", "info"] as const;
export const BLOCKS = ["network", "model", "machine", "overdue", "external", "exited", "stalled"] as const;
export const ENDS = ["completed", "cancelled", "declined"] as const;
export const VERBS = ["receive", "take", "progress", "wait", "need", "ask", "answer", "block", "handoff", "propose", "done", "reopen", "resume"] as const;
export type Verb = typeof VERBS[number];
export type Labels = Readonly<Record<string, string>>;
/** watcher is the service's own monitor; it never confirms completion or posts. */
export type Actor = { readonly role: "admin" | "lead" | "lane" | "watcher"; readonly key?: string };
export type Request = {
  readonly verb: Verb; readonly id: string; readonly title?: string; readonly owner?: string; readonly wait?: string;
  readonly askTs?: string; readonly nextAsk?: number; readonly block?: string; readonly to?: string; readonly end?: string;
  readonly evidence?: string; readonly parent?: string; readonly note?: string; readonly answerTs?: string;
};

export class TransitionError extends Error {}
const fail = (message: string): never => { throw new TransitionError(message); };

export const SIGNED = "th.sig";
const MAX_VALUE = 256;
const TS = /^\d+\.\d+$/;
export const isWorkId = (id: string): boolean => {
  const m = /^(.+?)(?:~(\d{1,3}))?$/.exec(id);
  return Boolean(m && parseThreadRef(m[1]!) && (m[2] === undefined || Number(m[2]) >= 2));
};
export const threadOf = (id: string): string => id.replace(/~\d+$/, "");
const ownerOk = (owner: string) => owner === "lead" || owner === "owner" || /^bot:[a-z0-9_-]{1,40}$/.test(owner) ||
  owner.startsWith("lane:") && LANE_KEY.test(owner.slice(5));
const toOk = (to: string) => isWorkId(to) || to.startsWith("lane:") && LANE_KEY.test(to.slice(5)) ||
  /^bot:[a-z0-9_-]{1,40}:/.test(to) && isWorkId(to.replace(/^bot:[a-z0-9_-]{1,40}:/, ""));
export const botTicket = (to: string | undefined): string | undefined => {
  const m = to ? /^bot:[a-z0-9_-]{1,40}:(.+)$/.exec(to) : null;
  return m && isWorkId(m[1]!) ? m[1] : undefined;
};

const short = (value: string | undefined, field: string): string => {
  if (typeof value !== "string" || !value.trim()) return fail(`${field} required`);
  if (value.length > MAX_VALUE || /[\0\r\n]/.test(value)) return fail(`${field} must be a short single-line reference`);
  return value;
};
const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[], field: string): T =>
  allowed.includes(value as T) ? value as T : fail(`${field} must be one of ${allowed.join(", ")}`);
const waitKind = (wait: string) => oneOf(wait.split(":")[0], WAITS, "wait kind");

const STATE_FIELDS: Record<ThreadState, readonly string[]> = {
  received: [], active: [], waiting_owner: ["th.wait", "th.ask_ts", "th.next_ask", "th.nudged"], blocked: ["th.block"],
  handed_off: ["th.to"], done: ["th.end", "th.evidence"],
};
const ALL_STATE_FIELDS = Object.values(STATE_FIELDS).flat();

export const stateOf = (labels: Labels | undefined): ThreadState | undefined =>
  labels && STATES.includes(labels["th.state"] as ThreadState) ? labels["th.state"] as ThreadState : undefined;

const allowed: Record<Verb, { from: readonly (ThreadState | "none")[]; roles: readonly Actor["role"][] }> = {
  receive: { from: ["none"], roles: ["admin", "lead", "watcher"] },
  take: { from: ["none", "received", "blocked", "waiting_owner", "handed_off"], roles: ["admin", "lead"] },
  progress: { from: ["active"], roles: ["admin", "lead", "lane"] },
  wait: { from: ["none", "received", "active", "blocked"], roles: ["admin", "lead"] },
  need: { from: ["active"], roles: ["admin", "lead", "lane"] },
  ask: { from: ["waiting_owner"], roles: ["admin", "lead"] },
  answer: { from: ["waiting_owner"], roles: ["admin", "lead"] },
  block: { from: ["active"], roles: ["admin", "lead", "lane", "watcher"] },
  handoff: { from: ["received", "active", "blocked"], roles: ["admin", "lead"] },
  propose: { from: ["active", "waiting_owner"], roles: ["admin", "lead", "lane"] },
  done: { from: ["received", "active", "waiting_owner", "blocked", "handed_off"], roles: ["admin", "lead"] },
  reopen: { from: ["done"], roles: ["admin", "lead"] },
  resume: { from: ["blocked"], roles: ["watcher"] },
};

/**
 * Validates the caller's role, the current state and the required fields, and
 * returns the complete next `th.*` label set (unsigned). Completion evidence is
 * re-read by the caller of this function before the result is written.
 */
export const transition = (current: Labels | undefined, req: Request, actor: Actor, now: number): Record<string, string> => {
  const verb = oneOf(req.verb, VERBS, "verb");
  if (!isWorkId(req.id)) fail(`Invalid work id ${req.id}; use PLATFORM:CHANNEL/ROOT[~N]`);
  const from = stateOf(current) ?? "none";
  if (current && current["th.id"] !== req.id) fail("Record belongs to another work id");
  if (verb === "receive" && current) return { ...current };
  const rule = allowed[verb];
  if (!rule.roles.includes(actor.role)) fail(`${actor.role} cannot ${verb} work`);
  if (!rule.from.includes(from)) fail(`Cannot ${verb} work in state ${from}`);
  // A lane acts only on the work it currently holds, never on the lead's or another lane's.
  if (actor.role === "lane" && current?.["th.owner"] !== `lane:${actor.key}`) fail("Lane can only report on work it owns");
  const next: Record<string, string> = { ...(current ?? { "th.managed": "1", "th.id": req.id, "th.kind": "holder" }) };
  delete next[SIGNED];
  const enter = (state: ThreadState, owner?: string) => {
    for (const key of ALL_STATE_FIELDS) if (!STATE_FIELDS[state].includes(key)) delete next[key];
    if (next["th.state"] !== state) next["th.since"] = String(now);
    next["th.state"] = state;
    if (owner !== undefined) next["th.owner"] = short(owner, "owner");
    if (!next["th.owner"]) next["th.owner"] = "lead";
    if (!ownerOk(next["th.owner"]!)) fail(`Invalid owner ${next["th.owner"]}`);
  };
  if (req.title !== undefined) next["th.title"] = short(req.title, "title");
  if (req.parent !== undefined) { if (!isWorkId(req.parent)) fail("parent must be a work id"); next["th.parent"] = req.parent; }
  const nextAsk = () => {
    if (!Number.isSafeInteger(req.nextAsk) || req.nextAsk! <= now) fail("next-ask must be a future time");
    return String(req.nextAsk);
  };
  const askTs = () => TS.test(req.askTs ?? "") ? req.askTs! : fail("ask-ts must be the Slack ts of the question");
  switch (verb) {
    case "receive": enter("received", "lead"); break;
    case "take": enter("active", req.owner ?? (from === "none" || from === "received" ? "lead" : next["th.owner"])); delete next["th.resumes"]; delete next["th.alerted"]; break;
    case "progress": next["th.note"] = short(req.note, "note"); break;
    case "wait": {
      const wait = short(req.wait, "wait"); waitKind(wait);
      enter("waiting_owner", "owner");
      Object.assign(next, { "th.wait": wait, "th.ask_ts": askTs(), "th.next_ask": nextAsk() });
      break;
    }
    case "need": {
      const wait = short(req.wait, "wait");
      if (!["hand", "info"].includes(waitKind(wait))) fail("A lane can only ask for owner handwork or information");
      // The lead relays the request in the original thread and records ask_ts then.
      enter("waiting_owner", "owner"); next["th.wait"] = wait;
      break;
    }
    case "ask": next["th.ask_ts"] = askTs(); next["th.next_ask"] = nextAsk(); delete next["th.nudged"]; break;
    case "answer":
      if (!next["th.wait"]?.startsWith("decision:") && !next["th.wait"]?.startsWith("review:") && !next["th.wait"]?.startsWith("info:") && !next["th.wait"]?.startsWith("hand:")) fail("Nothing is awaited");
      if (!TS.test(req.answerTs ?? "")) fail("answer-ts must be the Slack ts of the owner's answer");
      enter("active", "lead"); next["th.answer_ts"] = req.answerTs!;
      break;
    case "block": {
      const block = oneOf(req.block, BLOCKS, "block");
      if (actor.role === "watcher" && !["exited", "stalled", "overdue"].includes(block)) fail("Watcher records only observed stops");
      enter("blocked"); next["th.block"] = block;
      break;
    }
    case "resume": enter("active"); next["th.resumes"] = String(Number(current?.["th.resumes"] ?? 0) + 1); break;
    case "handoff": { const to = short(req.to, "to"); if (!toOk(to)) fail(`Invalid handoff target ${to}`); enter("handed_off"); next["th.to"] = to; break; }
    case "propose": {
      const claim = short(req.evidence, "evidence");
      const errors = doneSyntaxErrors(claim);
      if (errors.length) fail(`Evidence is not checkable: ${errors.join("; ")}`);
      next["th.claim"] = claim;
      break;
    }
    case "done": {
      const end = oneOf(req.end, ENDS, "end");
      const evidence = short(req.evidence, "evidence");
      if (end === "completed") {
        const errors = doneSyntaxErrors(evidence);
        if (errors.length) fail(`Completion evidence is not checkable: ${errors.join("; ")}`);
      }
      enter("done", "lead"); next["th.end"] = end; next["th.evidence"] = evidence; delete next["th.claim"];
      break;
    }
    case "reopen": enter("active", "lead"); next["th.reopened"] = short(req.note, "note"); break;
  }
  next["th.rev"] = String(Number(current?.["th.rev"] ?? 0) + 1);
  return next;
};

export const threadLabels = (labels: Labels | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => key.startsWith("th.")).sort(([a], [b]) => a.localeCompare(b)));
const mac = (key: Uint8Array, labels: Labels) => createHmac("sha256", key)
  .update(JSON.stringify(Object.entries(threadLabels(labels)).filter(([k]) => k !== SIGNED))).digest("hex").slice(0, 32);
export const sign = (key: Uint8Array, labels: Labels): Record<string, string> => ({ ...threadLabels(labels), [SIGNED]: mac(key, labels) });
/** Labels written by anything other than the transition command fail this check. */
export const verified = (key: Uint8Array, labels: Labels): boolean => labels[SIGNED] === mac(key, labels);
