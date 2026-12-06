import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicJson } from "../journal.ts";

export type SlackIngressEvent = {
  readonly id: string;
  readonly thread: string;
  readonly user: string;
  readonly text: string;
  readonly metadata: { readonly channel: string; readonly ts: string; readonly threadTs: string | null; readonly kind: "dm" | "mention" };
};

export const slackThreadRef = (channel: string, threadTs: string): string => `slack:${channel}/${threadTs}`;

export const parseSlackThreadRef = (ref: string): { channel: string; threadTs: string } | null => {
  const m = /^slack:([CDG][A-Z0-9]+)\/(\d+\.\d+)$/.exec(ref);
  return m ? { channel: m[1]!, threadTs: m[2]! } : null;
};

export const toSlackIngressEvent = (event: any, selfUserId: string): SlackIngressEvent | null => {
  if (!event || typeof event !== "object") return null;
  const dm = event.type === "message" && event.channel_type === "im";
  if (!dm && event.type !== "app_mention") return null;
  if (event.subtype !== undefined && event.subtype !== "file_share") return null;
  if (event.bot_id || typeof event.user !== "string" || event.user === selfUserId) return null;
  if (typeof event.channel !== "string" || typeof event.ts !== "string" || typeof event.text !== "string") return null;
  const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : null;
  return {
    id: `slack:${event.channel}:${event.ts}`,
    thread: slackThreadRef(event.channel, threadTs ?? event.ts),
    user: event.user,
    text: event.text,
    metadata: { channel: event.channel, ts: event.ts, threadTs, kind: dm ? "dm" : "mention" },
  };
};

export class SlackIngressSpool {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); }
  list(): SlackIngressEvent[] { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : []; }
  add(event: SlackIngressEvent): boolean {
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

export type IngressSocket = { send(data: string): void; close(): void };
export type OpenIngressSocket = (url: string, handlers: { message(data: string): void; close(): void }) => IngressSocket;

export type SlackIngressDeps = {
  connectionUrl: () => Promise<string>;
  open: OpenIngressSocket;
  selfUserId: string;
  /** Only these users' messages are forwarded; the service rejects anyone else and restarts the adapter. */
  owners: readonly string[];
  spool: SlackIngressSpool;
  /** Writes one frame to the service. Nothing else may go to stdout. */
  emit: (line: string) => void;
  /** The service's `{"ack": id}` lines; the adapter stops when they end. */
  acks: AsyncIterable<string>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
};

/**
 * Socket Mode adapter for the Pi ingress protocol. An event is written to the spool before Slack's
 * envelope is acknowledged, and leaves the spool only when the service acknowledges it, so a crash
 * at any point re-emits instead of losing the message.
 */
export const runSlackIngress = async (deps: SlackIngressDeps): Promise<void> => {
  let stopped = false;
  let socket: IngressSocket | undefined;
  for (const event of deps.spool.list()) deps.emit(JSON.stringify(event));

  const handle = (ws: IngressSocket, raw: string) => {
    let message: any;
    try { message = JSON.parse(raw); } catch { deps.log("SLACK_INGRESS_BAD_FRAME"); return; }
    if (message.type === "disconnect") { ws.close(); return; }
    let event: SlackIngressEvent | null = null;
    if (message.type === "events_api") {
      event = toSlackIngressEvent(message.payload?.event, deps.selfUserId);
      if (event && !deps.owners.includes(event.user)) { deps.log(`SLACK_INGRESS_SKIP_NON_OWNER ${event.id}`); event = null; }
      if (event && !deps.spool.add(event)) event = null;
    }
    if (typeof message.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: message.envelope_id }));
    if (event) deps.emit(JSON.stringify(event));
  };

  const connections = (async () => {
    while (!stopped) {
      try {
        const url = await deps.connectionUrl();
        if (stopped) break;
        await new Promise<void>(resolve => {
          const ws = deps.open(url, { message: data => handle(ws, data), close: resolve });
          socket = ws;
          if (stopped) ws.close();
        });
      } catch (error) {
        deps.log(`SLACK_INGRESS_CONNECT_FAILED ${error instanceof Error ? error.message : String(error)}`);
      }
      socket = undefined;
      if (!stopped) await deps.sleep(1000);
    }
  })();

  for await (const line of deps.acks) {
    if (!line.trim()) continue;
    let ack: unknown;
    try { ack = JSON.parse(line).ack; } catch { deps.log("SLACK_INGRESS_BAD_ACK"); continue; }
    if (typeof ack === "string") deps.spool.remove(ack);
  }
  stopped = true;
  socket?.close();
  await connections;
};
