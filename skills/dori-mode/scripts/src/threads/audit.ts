import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IngressConfig } from "../config.ts";
import { atomicJson } from "../journal.ts";
import type { Mail } from "../mailbox.ts";
import { parseThreadRef } from "../messenger/ingress-core.ts";
import { botTicket, type Labels, stateOf, threadOf } from "./model.ts";

export const VIOLATIONS = {
  missing_id: "회장님 요청에 th.id 없음",
  missing_ask_ts: "회장님 대기에 th.ask_ts 없음",
  missing_evidence: "끝남에 th.evidence 없음",
  bot_thread_no_state: "역할 봇 티켓 스레드에 th.state 없음",
} as const;
export type ViolationType = keyof typeof VIOLATIONS;
export type Audit = { date: string; since: string; until: string; checked: { ownerRequests: number; records: number }; violations: Record<ViolationType, string[]> };

/** Owner-authored, addressed messages the lead received in the window; overheard channel talk is not a request. */
export const ownerRequestThreads = (rows: readonly Mail[], ingress: readonly IngressConfig[], since: number, until: number): string[] => [...new Set(rows
  .filter(row => row.target === "lead" && row.ownerUser && row.thread && row.source && Date.parse(row.at) >= since && Date.parse(row.at) < until &&
    ingress.some(source => source.id === row.source && source.owners.includes(row.ownerUser!)) &&
    (row.metadata as any)?.eventMetadata?.kind !== "ambient")
  .map(row => row.thread!))];

export const auditThreads = (records: readonly Labels[], ownerRequests: readonly string[], window: { date: string; since: number; until: number }): Audit => {
  const managed = records.filter(l => l["th.managed"] === "1" && l["th.id"]);
  const threads = new Set(managed.map(l => threadOf(l["th.id"]!)));
  const withState = new Set(managed.filter(l => stateOf(l)).map(l => l["th.id"]!));
  const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
  return {
    date: window.date, since: new Date(window.since).toISOString(), until: new Date(window.until).toISOString(),
    checked: { ownerRequests: ownerRequests.length, records: managed.length },
    violations: {
      missing_id: sorted(ownerRequests.filter(thread => !threads.has(threadOf(thread)))),
      missing_ask_ts: sorted(managed.filter(l => stateOf(l) === "waiting_owner" && !l["th.ask_ts"]).map(l => l["th.id"]!)),
      missing_evidence: sorted(managed.filter(l => stateOf(l) === "done" && !l["th.evidence"]).map(l => l["th.id"]!)),
      bot_thread_no_state: sorted([
        ...managed.map(l => botTicket(l["th.to"])).filter((t): t is string => Boolean(t) && !withState.has(t!)),
        ...managed.filter(l => l["th.owner"]?.startsWith("bot:") && !stateOf(l)).map(l => l["th.id"]!),
      ]),
    },
  };
};

export const permalink = (id: string): string => {
  const ref = parseThreadRef(threadOf(id));
  if (ref?.platform !== "slack") return id;
  return `https://slack.com/archives/${ref.channel}/p${ref.root.replace(".", "")}`;
};

export const renderAudit = (audit: Audit): string => [
  `규칙 점검 ${audit.date} (요청 ${audit.checked.ownerRequests}건, 작업 기록 ${audit.checked.records}건 대조)`,
  ...(Object.keys(VIOLATIONS) as ViolationType[]).map(type => {
    const targets = audit.violations[type];
    return `- ${VIOLATIONS[type]}: ${targets.length}건${targets.length ? ` — ${targets.map(permalink).join(" ")}` : ""}`;
  }),
].join("\n");

/**
 * Writes the audit and merges one rule-violation item per non-zero type into the
 * day's policy review file, which the 07:00 board turns into decision items.
 * Items from other reviewers in that file are kept; a rerun replaces only ours.
 */
export const writeAudit = (stateDir: string, audit: Audit): { auditPath: string; policyPath: string; items: number } => {
  const auditDir = join(stateDir, "threads", "audit"), policyDir = join(stateDir, "policy-review");
  mkdirSync(auditDir, { recursive: true, mode: 0o700 }); mkdirSync(policyDir, { recursive: true, mode: 0o700 });
  const auditPath = join(auditDir, `${audit.date}.json`), policyPath = join(policyDir, `${audit.date}.json`);
  atomicJson(auditPath, audit);
  const existing = existsSync(policyPath) ? JSON.parse(readFileSync(policyPath, "utf8")) : { date: audit.date, items: [] };
  const items = (Object.keys(VIOLATIONS) as ViolationType[]).filter(type => audit.violations[type].length).map(type => ({
    kind: "C", source: "thread-audit", type,
    title: `규칙 위반: ${VIOLATIONS[type]} ${audit.violations[type].length}건`,
    evidence: audit.violations[type].map(permalink),
    proposal: `대상 스레드의 작업 기록을 iyen thread 명령으로 보완한다 (${audit.violations[type].join(", ")})`,
    rec: "리드가 대상 스레드 기록 보완",
  }));
  const kept = Array.isArray(existing.items) ? existing.items.filter((item: any) => item?.source !== "thread-audit") : [];
  atomicJson(policyPath, { ...existing, date: audit.date, items: [...kept, ...items] });
  return { auditPath, policyPath, items: items.length };
};

/** The 06:30 Asia/Seoul window ending at `at`: from the previous day's 06:30 to today's. */
export const auditWindow = (at: number): { date: string; since: number; until: number } => {
  const kst = new Date(at + 9 * 3600_000);
  const today0630 = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), 6, 30) - 9 * 3600_000;
  const until = at >= today0630 ? today0630 : today0630 - 86_400_000;
  return { date: new Date(until + 9 * 3600_000).toISOString().slice(0, 10), since: until - 86_400_000, until };
};
