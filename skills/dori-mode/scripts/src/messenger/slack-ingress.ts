import { candidate, type Candidate, ingressPipe, type IngressPipeDeps } from "./ingress-core.ts";

export type HandoffThread = (channel: string, rootTs: string) => boolean;

/** Iyen's own posts (by user or bot id) never come back in; other bots only from handed-off ticket threads. */
export const toSlackCandidate = (event: any, selfUserId: string, knownThread: (channel: string, rootTs: string) => boolean, handoffThread: HandoffThread = () => false, selfBotId?: string): Candidate | null => {
  if (!event || typeof event !== "object" || !["message", "app_mention"].includes(event.type)) return null;
  if (typeof event.channel !== "string" || typeof event.ts !== "string" || typeof event.text !== "string") return null;
  const root = typeof event.thread_ts === "string" ? event.thread_ts : event.ts;
  if (event.user === selfUserId || selfBotId && event.bot_id === selfBotId) return null;
  if (event.bot_id) {
    if (event.subtype !== undefined && event.subtype !== "bot_message" || root === event.ts || !handoffThread(event.channel, root)) return null;
    return candidate("slack", event.channel, event.ts, root, typeof event.user === "string" ? event.user : `bot:${event.bot_id}`, event.text, "handoff");
  }
  if (event.subtype !== undefined && event.subtype !== "file_share") return null;
  if (typeof event.user !== "string") return null;
  const kind = event.type === "message" && event.channel_type === "im" ? "dm"
    : event.type === "app_mention" || event.text.includes(`<@${selfUserId}>`) || /^iyen work[ \t]/.test(event.text.trim()) ? "mention"
    : root !== event.ts && knownThread(event.channel, root) ? "reply"
    : "ambient";
  const result = candidate("slack", event.channel, event.ts, root, event.user, event.text, kind);
  return typeof event.channel_type === "string" ? { ...result, metadata: { ...result.metadata, slackChannelType: event.channel_type } } : result;
};

export type IngressSocket = { send(data: string): void; close(): void };
export type OpenIngressSocket = (url: string, handlers: { message(data: string): void; close(): void }) => IngressSocket;

export type SlackIngressDeps = IngressPipeDeps & {
  connectionUrl: () => Promise<string>;
  open: OpenIngressSocket;
  selfUserId: string;
  knownThread: (channel: string, rootTs: string) => boolean;
  handoffThread?: HandoffThread;
  selfBotId?: string;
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
    const found = message.type === "events_api" ? toSlackCandidate(message.payload?.event, deps.selfUserId, deps.knownThread, deps.handoffThread, deps.selfBotId) : null;
    if (found && found.metadata.kind !== "handoff" && !deps.policy.owners.includes(found.user) && !deps.policy.allowGuests && !deps.policy.slackWork) deps.log(`SLACK_INGRESS_SKIP_NON_OWNER ${found.id}`);
    // Slack app_mention may omit channel_type. For restricted work, let the
    // corresponding message event supply it instead of spooling a weaker copy.
    if (!(deps.policy.slackWork && message.payload?.event?.type === "app_mention" && found &&
      !deps.policy.owners.includes(found.user) && !found.metadata.slackChannelType)) pipe.offer(found);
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
