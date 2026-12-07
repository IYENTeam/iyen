import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicJson } from "../journal.ts";
import { candidate, type Candidate, ingressPipe, type IngressPipeDeps } from "./ingress-core.ts";

export type TelegramBot = { readonly id: number; readonly username: string };

export const toTelegramCandidate = (update: any, bot: TelegramBot): Candidate | null => {
  const m = update?.message;
  if (!m?.from || m.from.is_bot || !m.chat) return null;
  const text = typeof m.text === "string" ? m.text : typeof m.caption === "string" ? m.caption : null;
  if (text === null) return null;
  const chat = String(m.chat.id), id = String(m.message_id);
  const kind = m.chat.type === "private" ? "dm"
    : text.toLowerCase().includes(`@${bot.username.toLowerCase()}`) ? "mention"
    : m.reply_to_message?.from?.id === bot.id ? "reply"
    : "ambient";
  return candidate("telegram", chat, id, id, String(m.from.id), text, kind);
};

export class UpdateCursor {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); }
  get(): number { return existsSync(this.path) ? Number(JSON.parse(readFileSync(this.path, "utf8")).offset) || 0 : 0; }
  set(offset: number): void { atomicJson(this.path, { offset }); }
}

export type TelegramIngressDeps = IngressPipeDeps & {
  bot: TelegramBot;
  getUpdates: (offset: number, timeoutSeconds: number) => Promise<any[]>;
  cursor: { get(): number; set(offset: number): void };
  /** The service's `{"ack": id}` lines; the adapter stops when they end. */
  acks: AsyncIterable<string>;
  sleep: (ms: number) => Promise<void>;
};

/** The update offset advances only after the update is spooled, so Telegram redelivers anything lost in a crash. */
export const runTelegramIngress = async (deps: TelegramIngressDeps): Promise<void> => {
  const pipe = ingressPipe(deps);
  let stopped = false;
  pipe.replay();
  void (async () => {
    while (!stopped) {
      try {
        for (const update of await deps.getUpdates(deps.cursor.get(), 25)) {
          if (stopped) return;
          pipe.offer(toTelegramCandidate(update, deps.bot));
          deps.cursor.set(update.update_id + 1);
        }
      } catch (error) {
        deps.log(`TELEGRAM_INGRESS_POLL_FAILED ${error instanceof Error ? error.message : String(error)}`);
        if (!stopped) await deps.sleep(3000);
      }
    }
  })();
  await pipe.drain(deps.acks);
  stopped = true;
};
