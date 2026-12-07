import { candidate, type Candidate, ingressPipe, type IngressPipeDeps } from "./ingress-core.ts";

export const toSlackCandidate = (event: any, selfUserId: string, knownThread: (channel: string, rootTs: string) => boolean): Candidate | null => {
  if (!event || typeof event !== "object" || !["message", "app_mention"].includes(event.type)) return null;
  if (event.subtype !== undefined && event.subtype !== "file_share") return null;
  if (event.bot_id || typeof event.user !== "string" || event.user === selfUserId) return null;
  if (typeof event.channel !== "string" || typeof event.ts !== "string" || typeof event.text !== "string") return null;
  const root = typeof event.thread_ts === "string" ? event.thread_ts : event.ts;
  const kind = event.type === "message" && event.channel_type === "im" ? "dm"
    : event.type === "app_mention" || event.text.includes(`<@${selfUserId}>`) ? "mention"
    : root !== event.ts && knownThread(event.channel, root) ? "reply"
    : "ambient";
  return candidate("slack", event.channel, event.ts, root, event.user, event.text, kind);
};

export type IngressSocket = { send(data: string): void; close(): void };
export type OpenIngressSocket = (url: string, handlers: { message(data: string): void; close(): void }) => IngressSocket;

export type SlackIngressDeps = IngressPipeDeps & {
  connectionUrl: () => Promise<string>;
  open: OpenIngressSocket;
  selfUserId: string;
  knownThread: (channel: string, rootTs: string) => boolean;
  /** The service's `{"ack": id}` lines; the adapter stops when they end. */
  acks: AsyncIterable<string>;
  sleep: (ms: number) => Promise<void>;
};

/** Slack's envelope is acknowledged only after the event is spooled. */
export const runSlackIngress = async (deps: SlackIngressDeps): Promise<void> => {
  const pipe = ingressPipe(deps);
  let stopped = false;
  let socket: IngressSocket | undefined;
  pipe.replay();

  const handle = (ws: IngressSocket, raw: string) => {
    let message: any;
    try { message = JSON.parse(raw); } catch { deps.log("SLACK_INGRESS_BAD_FRAME"); return; }
    if (message.type === "disconnect") { ws.close(); return; }
    const found = message.type === "events_api" ? toSlackCandidate(message.payload?.event, deps.selfUserId, deps.knownThread) : null;
    if (found && !deps.policy.owners.includes(found.user) && !deps.policy.allowGuests) deps.log(`SLACK_INGRESS_SKIP_NON_OWNER ${found.id}`);
    pipe.offer(found);
    if (typeof message.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: message.envelope_id }));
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

  await pipe.drain(deps.acks);
  stopped = true;
  socket?.close();
  await connections;
};
