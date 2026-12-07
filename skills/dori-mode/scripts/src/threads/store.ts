import type { Runner } from "../run.ts";
import type { Labels } from "./model.ts";

export type TerminalRecord = {
  readonly address: string; readonly live: boolean; readonly status: string | null; readonly statusMs: number | null;
  readonly finishedMs: number | null; readonly labels: Labels;
};
export const terminalRecord = (t: any): TerminalRecord => ({
  address: String(t.address), live: t.state === "live", status: t.status ?? null, statusMs: t.status_ms ?? null,
  finishedMs: t.finished_ms ?? null, labels: t.labels && typeof t.labels === "object" ? t.labels : {},
});

const HC = "hc";
const flags = (labels: Labels) => Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);

/** hc's `ls` summary carries no labels, so every listed terminal is read back with `get`. */
export class HcThreadStore {
  constructor(private readonly run: Runner) {}

  private async hc(args: string[]): Promise<any> {
    const r = await this.run([HC, ...args], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`hc ${args[0]} failed (${r.code}): ${(r.err || r.out).trim().slice(0, 200)}`);
    return r.out.trim() ? JSON.parse(r.out) : {};
  }

  async get(address: string): Promise<TerminalRecord | null> {
    const r = await this.run([HC, "get", "--json", address], { timeoutMs: 15_000 });
    if (r.code === 3) return null;
    if (r.code !== 0) throw new Error(`hc get failed (${r.code}): ${(r.err || r.out).trim().slice(0, 200)}`);
    return terminalRecord(JSON.parse(r.out));
  }

  async list(filter: Labels = {}): Promise<TerminalRecord[]> {
    const ls = await this.hc(["ls", "--all", "--json", ...flags({ "th.managed": "1", ...filter })]);
    const found: TerminalRecord[] = [];
    for (const t of ls.terminals ?? []) {
      const record = await this.get(String(t.address));
      if (record) found.push(record);
    }
    return found;
  }

  async createHolder(labels: Labels): Promise<string> {
    const made = await this.hc(["run", "--bg", "--json", "--no-parent", "--no-notify", "--outlive-parent", ...flags(labels), "--", "true"]);
    if (typeof made.address !== "string" || !made.address) throw new Error("hc run returned no holder address");
    return made.address;
  }

  /** Writes the full `th.*` set; keys absent from `next` are removed. */
  async write(address: string, next: Labels, previous: Labels): Promise<void> {
    const removed = Object.keys(previous).filter(key => key.startsWith("th.") && !(key in next));
    const pairs = [...Object.entries(next).map(([key, value]) => `${key}=${value}`), ...removed.map(key => `${key}=`)];
    if (pairs.length) await this.hc(["label", "--json", address, ...pairs]);
  }

  async remove(address: string): Promise<void> {
    await this.hc(["rm", "--json", address]);
  }
}
