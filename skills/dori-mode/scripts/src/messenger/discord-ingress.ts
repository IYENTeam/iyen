import { candidate, type Candidate, ingressPipe, type IngressPipeDeps } from "./ingress-core.ts";

const GUILDS = 1 << 0, GUILD_MESSAGES = 1 << 9, DIRECT_MESSAGES = 1 << 12, MESSAGE_CONTENT = 1 << 15;
export const DISCORD_INGRESS_INTENTS = GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT;

export const toDiscordCandidate = (message: any, botId: string): Candidate | null => {
  if (!message?.author || message.author.bot || typeof message.content !== "string" || !message.content) return null;
  if (typeof message.channel_id !== "string" || typeof message.id !== "string") return null;
  const kind = !message.guild_id ? "dm"
    : Array.isArray(message.mentions) && message.mentions.some((user: any) => user?.id === botId) ? "mention"
    : message.referenced_message?.author?.id === botId ? "reply"
    : "ambient";
  return candidate("discord", message.channel_id, message.id, message.id, message.author.id, message.content, kind);
};

export type GatewayConnection = { send(data: string): void; close(): void };
export type OpenGateway = (url: string, handlers: { message(data: string): void; close(): void }) => GatewayConnection;

export type DiscordIngressDeps = IngressPipeDeps & {
  token: string;
  gatewayUrl: () => Promise<string>;
  open: OpenGateway;
  /** The service's `{"ack": id}` lines; the adapter stops when they end. */
  acks: AsyncIterable<string>;
  sleep: (ms: number) => Promise<void>;
  every: (ms: number, tick: () => void) => () => void;
};

/** A gateway that misses a heartbeat ACK is closed and reconnected with a fresh identify. */
export const runDiscordIngress = async (deps: DiscordIngressDeps): Promise<void> => {
  const pipe = ingressPipe(deps);
  let stopped = false;
  let current: GatewayConnection | undefined;
  pipe.replay();

  const session = (url: string) => new Promise<void>(resolve => {
    let seq: number | null = null, acked = true, botId = "", stopBeat = () => {};
    const ws = deps.open(url, {
      message: raw => {
        let m: any;
        try { m = JSON.parse(raw); } catch { deps.log("DISCORD_INGRESS_BAD_FRAME"); return; }
        if (typeof m.s === "number") seq = m.s;
        if (m.op === 10) {
          stopBeat = deps.every(m.d.heartbeat_interval, () => {
            if (!acked) { deps.log("DISCORD_INGRESS_HEARTBEAT_MISSED"); ws.close(); return; }
            acked = false;
            ws.send(JSON.stringify({ op: 1, d: seq }));
          });
          ws.send(JSON.stringify({ op: 2, d: { token: deps.token, intents: DISCORD_INGRESS_INTENTS, properties: { os: process.platform, browser: "iyen", device: "iyen" } } }));
        } else if (m.op === 11) acked = true;
        else if (m.op === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
        else if (m.op === 7 || m.op === 9) ws.close();
        else if (m.op === 0 && m.t === "READY") botId = String(m.d?.user?.id ?? "");
        else if (m.op === 0 && m.t === "MESSAGE_CREATE" && botId) pipe.offer(toDiscordCandidate(m.d, botId));
      },
      close: () => { stopBeat(); resolve(); },
    });
    current = ws;
    if (stopped) ws.close();
  });

  const connections = (async () => {
    while (!stopped) {
      try {
        const url = await deps.gatewayUrl();
        if (!stopped) await session(`${url}?v=10&encoding=json`);
      } catch (error) {
        deps.log(`DISCORD_INGRESS_CONNECT_FAILED ${error instanceof Error ? error.message : String(error)}`);
      }
      current = undefined;
      if (!stopped) await deps.sleep(2000);
    }
  })();

  await pipe.drain(deps.acks);
  stopped = true;
  current?.close();
  await connections;
};
