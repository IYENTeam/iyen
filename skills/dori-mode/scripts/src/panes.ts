import type { Runner } from "./run.ts";

export type Pane = {
  readonly pane_id: string;
  readonly workspace_id: string;
  readonly tab_id?: string;
  readonly agent?: string;
  readonly agent_status?: string;
  readonly title?: string;
  readonly cwd?: string;
};

export const listPanes = async (run: Runner): Promise<Pane[]> => {
  const r = await run(["herdr", "pane", "list"]);
  if (r.code !== 0) throw new Error(`herdr pane list failed: ${r.err || r.out}`);
  return (JSON.parse(r.out) as { result: { panes: Pane[] } }).result.panes;
};

export const panePresence = async (run: Runner, pane: string, timeoutMs: number): Promise<"present" | "missing" | "unverified"> => {
  try {
    const r = await run(["herdr", "pane", "get", pane], { timeoutMs });
    if (r.code === 0) return JSON.parse(r.out)?.result?.pane?.pane_id === pane ? "present" : "unverified";
    if (JSON.parse(r.err || r.out)?.error?.code === "pane_not_found") return "missing";
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return "unverified";
};
