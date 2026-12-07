import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicJson } from "../journal.ts";
import type { SlackWorkPolicy } from "../config.ts";

export type Platform = "slack" | "telegram" | "discord";
/**
 * dm, mention and reply are addressed to Iyen; ambient is channel conversation it only overhears;
 * handoff is a role bot's reply in a ticket thread the lead handed work to.
 */
export type MessageKind = "dm" | "mention" | "reply" | "ambient" | "handoff";

export type IngressEvent = {
  readonly id: string;
  readonly thread: string;
  readonly user: string;
  readonly text: string;
  readonly authority?: "guest" | "bot";
  readonly metadata: { readonly platform: Platform; readonly channel: string; readonly messageId: string; readonly kind: MessageKind; readonly slackChannelType?: string };
};
export type Candidate = Omit<IngressEvent, "authority">;

export const candidate = (platform: Platform, channel: string, messageId: string, root: string, user: string, text: string, kind: MessageKind): Candidate => ({
  id: `${platform}:${channel}:${messageId}`,
  thread: threadRef(platform, channel, root),
  user,
  text,
  metadata: { platform, channel, messageId, kind },
});

export const threadRef = (platform: Platform, channel: string, root: string): string => `${platform}:${channel}/${root}`;

const REFS: Readonly<Record<Platform, RegExp>> = {
  slack: /^slack:([CDG][A-Z0-9]+)\/(\d+\.\d+)$/,
  telegram: /^telegram:(-?\d+)\/(\d+)$/,
  discord: /^discord:(\d+)\/(\d+)$/,
};

export const parseThreadRef = (ref: string): { platform: Platform; channel: string; root: string } | null => {
  for (const [platform, pattern] of Object.entries(REFS) as [Platform, RegExp][]) {
    const m = pattern.exec(ref);
    if (m) return { platform, channel: m[1]!, root: m[2]! };
  }
  return null;
};

export type IngressPolicy = { readonly owners: readonly string[]; readonly allowGuests: boolean; readonly ambientChannels: readonly string[]; readonly slackWork?: SlackWorkPolicy };

/**
 * Mirrors the service's admission rule so a message the service would reject never
 * reaches it: the service restarts an adapter on every rejected frame.
 */
export const admit = (event: Candidate, policy: IngressPolicy): IngressEvent | null => {
  if (event.metadata.kind === "ambient" && !policy.ambientChannels.includes(event.metadata.channel)) return null;
  if (event.metadata.kind === "handoff") return { ...event, authority: "bot" };
  if (policy.owners.includes(event.user)) return event;
  if (policy.slackWork && event.metadata.platform === "slack" && event.metadata.kind !== "ambient") return { ...event, authority: "guest" };
  return policy.allowGuests ? { ...event, authority: "guest" } : null;
};

export class IngressSpool {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); }
  list(): IngressEvent[] { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : []; }
  get(id: string): IngressEvent | undefined { return this.list().find(row => row.id === id); }
  add(event: IngressEvent): boolean {
    const rows = this.list();
    if (rows.some(row => row.id === event.id)) return false;
    atomicJson(this.path, [...rows, event]);
    return true;
  }
  remove(id: string): void {
    const rows = this.list();
    const next = rows.filter(row => row.id !== id);
    if (next.length !== rows.length) atomicJson(this.path, next);
  }
}

export type IngressPipeDeps = {
  spool: IngressSpool;
  policy: IngressPolicy;
  /** Writes one frame to the service. Nothing else may go to stdout. */
  emit: (line: string) => void;
  react: (event: IngressEvent) => Promise<void>;
  log: (line: string) => void;
};

/**
 * An event is spooled before it is emitted and leaves the spool only when the
 * service acknowledges it, so an adapter crash re-emits instead of losing it.
 */
export const ingressPipe = (deps: IngressPipeDeps) => ({
  replay(): void { for (const event of deps.spool.list()) deps.emit(JSON.stringify(event)); },
  offer(found: Candidate | null): boolean {
    const event = found && admit(found, deps.policy);
    if (!event) return false;
    if (!deps.spool.add(event)) return false;
    deps.emit(JSON.stringify(event));
    return true;
  },
  async drain(acks: AsyncIterable<string>): Promise<void> {
    for await (const line of acks) {
      if (!line.trim()) continue;
      let id: unknown;
      try { id = JSON.parse(line).ack; } catch { deps.log("INGRESS_BAD_ACK"); continue; }
      if (typeof id !== "string") continue;
      const event = deps.spool.get(id);
      deps.spool.remove(id);
      if (event && event.metadata.kind !== "ambient" && event.metadata.kind !== "handoff")
        await deps.react(event).catch(error => deps.log(`INGRESS_REACTION_FAILED ${id} ${error instanceof Error ? error.message : String(error)}`));
    }
  },
});
