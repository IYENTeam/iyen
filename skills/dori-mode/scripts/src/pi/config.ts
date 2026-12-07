import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { chmodSync, existsSync, readFileSync, realpathSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { expandHome, parseConfig } from "../config.ts";
import { run } from "../run.ts";
import type { PiConfig, PiMachine } from "./types.ts";

export const piConfigPath = () => process.env.IYEN_PI_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "iyen", "pi.json");

export const SECRET_NAMES = ["DORI_SLACK_TOKEN", "DORI_SLACK_APP_TOKEN", "DORI_TELEGRAM_TOKEN", "DORI_DISCORD_TOKEN"] as const;
export const secretsPath = () => join(dirname(piConfigPath()), "secrets.env");

/** Messenger tokens live in one private file next to the config; variables already set in the environment win. */
export function loadPiSecrets(path = secretsPath(), env: Record<string, string | undefined> = process.env): void {
  if (!existsSync(path)) return;
  if (statSync(path).mode & 0o077) throw new Error(`${path} must be readable only by its owner (chmod 600)`);
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && env[m[1]!] === undefined) env[m[1]!] = m[2]!.trim();
  }
}

export function writePiSecret(name: string, value: string, path = secretsPath()): void {
  if (!(SECRET_NAMES as readonly string[]).includes(name)) throw new Error(`Unknown secret ${name}; expected one of ${SECRET_NAMES.join(", ")}`);
  if (!value || /[\r\n]/.test(value)) throw new Error("A secret must be one nonempty line");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(line => line && !line.startsWith(`${name}=`)) : [];
  writeFileSync(path, [...lines, `${name}=${value}`].join("\n") + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

function canonicalParent(path: string): string {
  const dir = dirname(path);
  return join(existsSync(dir) ? realpathSync(dir) : canonicalParent(dir), basename(path));
}

function machine(raw: Partial<PiMachine>, defaults?: PiMachine): PiMachine {
  const value = { ...defaults, ...raw };
  for (const field of ["binary", "node", "root"] as const) {
    const path = value[field];
    if (typeof path !== "string" || !path || /[\0\r\n]/.test(path) || path.startsWith("-")) throw new Error(`Invalid Pi machine ${field}`);
  }
  if (!isAbsolute(value.root!)) throw new Error("Pi host root must be absolute on the selected machine");
  if (value.agentDir !== undefined && (typeof value.agentDir !== "string" || !isAbsolute(value.agentDir))) throw new Error("Pi agentDir must be absolute on the selected machine");
  return value as PiMachine;
}

export async function loadPiConfig(path = piConfigPath()): Promise<PiConfig> {
  const file = Bun.file(path);
  const raw = await file.exists() ? await file.json() : {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid Iyen Pi configuration");
  if (raw.runtime?.kind && raw.runtime.kind !== "pi") throw new Error("Expected an Iyen Pi configuration");
  const base = dirname(resolve(path));
  const stateDir = resolve(base, expandHome(process.env.IYEN_PI_STATE_DIR ?? raw.stateDir ?? "pi-state"));
  const common = parseConfig({ ...raw, runtime: { ...raw.runtime, kind: "pi", requiredVersion: raw.runtime?.requiredVersion ?? "1.8.0" }, stateDir });
  common.stateDir = stateDir;
  common.personaDir = resolve(base, expandHome(raw.personaDir ?? "persona"));
  common.defaultCwd = resolve(base, expandHome(raw.defaultCwd ?? process.cwd()));
  if (raw.machines != null && (typeof raw.machines !== "object" || Array.isArray(raw.machines))) throw new Error("Expected a map of hc machines");
  const machines: Record<string, PiMachine> = Object.create(null);
  for (const [name, entry] of Object.entries(raw.machines ?? {})) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error("Invalid hc machine name");
    machines[name] = machine(entry as PiMachine);
  }
  const local = machine(raw.local ?? {}, { binary: Bun.which("pi") ?? "pi", node: Bun.which("node") ?? "node", root: join(stateDir, "hosts") });
  for (const key of ["node","binary"] as const) if (!isAbsolute(local[key])) local[key] = Bun.which(local[key]) ?? local[key];
  local.root = canonicalParent(local.root);
  common.runtime.binary = local.binary;
  return { common, local, machines };
}

export async function piDoctor(cfg: PiConfig) {
  const hc = await run(["hc", "machine", "ls", "--json"], { timeoutMs: 10000 });
  const checks = await Promise.all([[undefined, cfg.local] as const, ...Object.entries(cfg.machines)].map(async ([name, m]) => {
    try {
      if (![m.binary, m.node, m.root].every(isAbsolute) || m.root === "/") throw new Error("Executable and private root paths must be absolute");
      const probe = Bun.spawn(["hc", "exec", ...(name ? ["--on", name] : []), "--stdin", "--", m.node, "--input-type=module", "-", "verify", m.binary], {
        stdin: new Blob([readFileSync(new URL("./host.mjs", import.meta.url))]), stdout: "pipe", stderr: "ignore", timeout: 15_000,
      });
      const [out, code] = await Promise.all([new Response(probe.stdout).text(), probe.exited]);
      if (code !== 0) throw new Error("Check hc connectivity, Node, and upstream @earendil-works/pi-coding-agent 1.8.x");
      const {node, version} = JSON.parse(out);
      return { machine: name ?? "local", ok: true, binary: m.binary, node, version };
    } catch (error) {
      return { machine: name ?? "local", ok: false, binary: m.binary, detail: error instanceof Error ? error.message : "Pi probe failed" };
    }
  }));
  return { ok: hc.code === 0 && checks.every(c => c.ok), hc: hc.code === 0, checks };
}

export function handlePiWatchdog(cfg: PiConfig, mode: string, apply: boolean) {
  if (mode !== "install" || process.platform !== "darwin") throw new Error("Use iyen watchdog loop with the host process supervisor");
  const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const label = "dev.iyen.pi-watchdog";
  const destination = join(homedir(), "Library/LaunchAgents", label + ".plist");
  const argv = [process.execPath, resolve(import.meta.dir, "../iyen.ts"), "watchdog", "loop"];
  const env = { IYEN_PI_CONFIG: resolve(piConfigPath()), IYEN_PI_STATE_DIR: cfg.common.stateDir, PATH: process.env.PATH ?? "" };
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${argv.map(v => "<string>"+xml(v)+"</string>").join("")}</array><key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k,v])=>"<key>"+k+"</key><string>"+xml(v)+"</string>").join("")}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer></dict></plist>\n`;
  if (apply) { mkdirSync(dirname(destination), { recursive: true }); writeFileSync(destination, plist, { mode: 0o600 }); }
  return { label, destination, plist, written: apply, activated: false };
}
