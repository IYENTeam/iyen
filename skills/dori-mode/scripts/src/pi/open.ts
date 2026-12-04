import { createHash } from "node:crypto";
import { basename, isAbsolute, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { piClient } from "./client.ts";
import type { PiConfig, PiTarget } from "./types.ts";

export type OpenLeadDeps = {
  health: (cfg: PiConfig) => Promise<any>;
  get: (address: string) => Promise<any>;
  attach: (address: string) => Promise<number>;
};
const defaults: OpenLeadDeps = {
  health: cfg => piClient(cfg, "health", {}, 15_000),
  get: async address => {
    const child = Bun.spawn(["hc", "get", "--json", address], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000, killSignal: "SIGKILL" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0 || child.signalCode) throw new Error(`hc get failed; current lead retained: ${err.trim()}`);
    try { return JSON.parse(out); } catch { throw new Error("hc get returned invalid JSON; current lead retained"); }
  },
  attach: async address => {
    const child = Bun.spawn(["hc", "attach", address], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return await child.exited;
  },
};
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !/[\0\r\n]/.test(value);
const absolute = (value: unknown): value is string => nonempty(value) && isAbsolute(value) && normalize(value) === value;
function binding(health: any): PiTarget {
  const target = health?.target?.binding;
  const match = typeof target?.address === "string" && /^(?:([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/)?t\d+[a-z0-9]*$/.exec(target.address);
  if (health?.serviceReachable !== true || health.runtime !== "pi" || health.phase !== "ready" || health.error || health.target?.verified !== true ||
    !target || !match || match[1] !== target.machine || target.key !== "lead" || !nonempty(target.instance) || !nonempty(target.sessionId) ||
    ![target.cwd, target.sessionFile, target.controlDir, target.node].every(absolute))
    throw new Error("No verified current Pi lead; run iyen serve and iyen health, then explicitly bind an interactive native lead with lead-attach. No session was created or handed off.");
  return target;
}

/** Open only the service's already-bound terminal. Never launch, relabel or change ownership. */
export async function openNativeLead(cfg: PiConfig, overrides: Partial<OpenLeadDeps> = {}): Promise<number> {
  const deps = { ...defaults, ...overrides };
  let target: PiTarget;
  try { target = binding(await deps.health(cfg)); }
  catch (cause) { throw new Error(`Cannot open current lead; check iyen serve and iyen health: ${cause instanceof Error ? cause.message : "service health unavailable"}`, { cause }); }
  const terminal = await deps.get(target.address);
  if (terminal?.labels?.["dori.pi.mode"] !== "native")
    throw new Error("Current lead is managed RPC or is not verified interactive native Pi; iyen open cannot display its TUI. Use iyen status lead / iyen health for managed RPC, or explicitly prepare and bind a native lead. No handoff performed.");
  const labels = {
    "dori.managed": "1", "dori.backend": "hc-pi", "dori.pi.mode": "native", "dori.pi.key": "lead",
    "dori.pi.instance": target.instance, "dori.pi.session-id": target.sessionId, "dori.pi.session-file": target.sessionFile,
    "dori.pi.cwd": target.cwd, "dori.pi.control-dir": target.controlDir, "dori.pi.node": target.node,
    "dori.pi.fingerprint": createHash("sha256").update(JSON.stringify([target.machine ?? "", target.instance, target.cwd, target.key, target.controlDir, target.node])).digest("hex"),
  };
  if (terminal.address !== target.address || terminal.state !== "live" || terminal.cwd !== target.cwd || terminal.keep === true || terminal.reason != null ||
    terminal.foreground?.cwd && terminal.foreground.cwd !== target.cwd ||
    !["node", "nodejs", basename(target.node)].includes(terminal.foreground?.name) ||
    Object.entries(labels).some(([key, value]) => terminal.labels?.[key] !== value))
    throw new Error("Current native lead terminal identity/session/cwd mismatch; inspect iyen health and hc get. No session or ownership changed.");
  if (!isDeepStrictEqual(binding(await deps.health(cfg)), target)) throw new Error("Current lead binding changed while opening; retry iyen open after checking iyen health. No handoff performed.");
  return deps.attach(target.address);
}
