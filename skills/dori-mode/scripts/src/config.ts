import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type ArgvTemplate = readonly string[];
export type Hooks = { readonly threadReply?: ArgvTemplate; readonly transcribe?: ArgvTemplate };
export type GuardThresholds = { readonly loadAlert: number; readonly loadOk: number; readonly memFreeMinPct: number; readonly diskFreeMinGb: number; readonly panesMax: number };
export type RoleConfig = { model: string | null; effort: string | null };
export type RuntimeConfig = {
  kind: "codex" | "omp" | "pi"; binary: string; externalBinary?: string; requiredVersion: string; startupTimeoutMs: number; rpcTimeoutMs: number;
  settingsHome?: string;
  omp?: { registryDir: string; extensionPath: string; provider: string; approvalMode: "always-ask" | "always-ask-cached" | "yolo" };
  heartbeatIntervalMs: number; heartbeatTimeoutMs: number;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
  roles: { lead: RoleConfig; lane: RoleConfig };
};
export type SlackWorkPolicy = {
  channelOwnerUserIds?: Record<string, string[]>;
  guestWork?: string[];
  scopedReviewUserIds?: string[];
  isolatedTextStats?: boolean;
};
export type IngressConfig = { id: string; command: string[]; owners: string[]; allowGuestConversations?: boolean; ambientChannels?: string[]; slackWork?: SlackWorkPolicy };
export type DoriConfig = {
  schemaVersion: 2; stateDir: string; personaDir?: string; leadWorkspace?: string; laneWorkspace: string; workspaces: readonly string[];
  ignorePanes: readonly string[]; leadPane: string; defaultCwd: string; runtime: RuntimeConfig;
  nudgeAfterMin: number; closeAfterMin: number; workThresholdSec: number; heavySlots: number; heavyMaxLoad: number;
  guard: GuardThresholds; hooks: Hooks; ingress: IngressConfig[];
};
export const defaultConfig = (home = homedir()): DoriConfig => ({
  schemaVersion: 2, stateDir: join(home, ".dori", "state"), laneWorkspace: "", workspaces: [], ignorePanes: [], leadPane: "", defaultCwd: home,
  runtime: { kind: "codex", binary: "codex", requiredVersion: "0.163.0", startupTimeoutMs: 30000, rpcTimeoutMs: 15000,
    heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 20000, sandbox: "workspace-write", approvalPolicy: "on-request",
    roles: { lead: { model: null, effort: null }, lane: { model: null, effort: null } } },
  nudgeAfterMin: 15, closeAfterMin: 5, workThresholdSec: 120, heavySlots: 1, heavyMaxLoad: 80,
  guard: { loadAlert: 150, loadOk: 80, memFreeMinPct: 20, diskFreeMinGb: 50, panesMax: 20 }, hooks: {}, ingress: [],
});
export const configPath = (home = homedir()): string => {
  if (process.env.DORI_CONFIG) return resolve(expandHome(process.env.DORI_CONFIG, home));
  if (process.env.IYEN_HOME) return resolve(expandHome(process.env.IYEN_HOME, home), "config.json");
  const current = join(home, ".dori-codex", "config.json"), legacy = join(home, ".dori", "config.json");
  return existsSync(current) || !existsSync(legacy) ? current : legacy;
};
export const expandHome = (path: string, home = homedir()): string => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
export const legacyKeys = ["agentCommand", "defaultModel", "launchKeywords", "sessionsDir", "deadPanePatterns"] as const;
export const parseConfig = (raw: Record<string, any>, home = homedir()): DoriConfig => {
  if (legacyKeys.some(k => k in raw)) throw new Error("Legacy runtime configuration: run dori migrate --dry-run, then --apply");
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 2) throw new Error("Unsupported config schemaVersion");
  const base = defaultConfig(home);
  const cfg: DoriConfig = { ...base, ...raw, runtime: { ...base.runtime, ...raw.runtime, roles: {
    lead: { ...base.runtime.roles.lead, ...raw.runtime?.roles?.lead }, lane: { ...base.runtime.roles.lane, ...raw.runtime?.roles?.lane },
  } }, guard: { ...base.guard, ...raw.guard }, hooks: { ...base.hooks, ...raw.hooks } };
  if (!["codex", "omp", "pi"].includes(cfg.runtime.kind) || !cfg.runtime.binary || !/^\d+\.\d+\.\d+$/.test(cfg.runtime.requiredVersion)) throw new Error("A pinned runtime is required");
  if (cfg.runtime.kind === "omp") {
    const omp = cfg.runtime.omp;
    if (typeof raw.runtime?.binary !== "string" || !raw.runtime.binary.startsWith("/") || !raw.runtime?.requiredVersion) throw new Error("OMP requires an explicitly pinned binary and version");
    if (!omp || ![omp.registryDir, omp.extensionPath].every(p => typeof p === "string" && p.startsWith("/")) || !omp.provider || !["always-ask", "always-ask-cached", "yolo"].includes(omp.approvalMode)) throw new Error("OMP requires explicit registryDir, extensionPath, provider and approvalMode");
    if (raw.runtime?.sandbox !== "danger-full-access") throw new Error("OMP does not implement the Codex OS sandbox; explicitly configure danger-full-access for an isolated OMP profile");
    if (!cfg.runtime.settingsHome || !cfg.runtime.settingsHome.startsWith("/") || [resolve(home, ".omp"), resolve(home, ".omp", "agent"), resolve(home, ".codex")].includes(resolve(cfg.runtime.settingsHome))) throw new Error("OMP requires an explicit isolated settingsHome (PI_CODING_AGENT_DIR)");
    if (!raw.stateDir || resolve(expandHome(process.env.DORI_STATE_DIR ?? raw.stateDir, home)) === resolve(base.stateDir)) throw new Error("OMP requires an explicit isolated stateDir");
  }
  if (cfg.runtime.externalBinary !== undefined && (typeof cfg.runtime.externalBinary !== "string" || !cfg.runtime.externalBinary.trim())) throw new Error("externalBinary must be a nonempty executable path or command");
  if (cfg.runtime.settingsHome !== undefined && (typeof cfg.runtime.settingsHome !== "string" || !cfg.runtime.settingsHome)) throw new Error("settingsHome must be a directory path");
  if (cfg.leadWorkspace !== undefined && typeof cfg.leadWorkspace !== "string") throw new Error("leadWorkspace must be a string");
  if (cfg.personaDir !== undefined && (typeof cfg.personaDir !== "string" || !cfg.personaDir.trim())) throw new Error("personaDir must be a nonempty directory path");
  if (!["read-only", "workspace-write", "danger-full-access"].includes(cfg.runtime.sandbox) || !["untrusted", "on-request", "never"].includes(cfg.runtime.approvalPolicy)) throw new Error("Invalid runtime policy");
  for (const [key, value] of Object.entries(cfg.runtime)) if (key.endsWith("Ms") && (!Number.isFinite(value) || Number(value) <= 0)) throw new Error(`Invalid ${key}`);
  if (cfg.runtime.heartbeatTimeoutMs <= cfg.runtime.heartbeatIntervalMs) throw new Error("heartbeat timeout must exceed interval");
  for (const role of Object.values(cfg.runtime.roles)) {
    if (role.model !== null && (typeof role.model !== "string" || !role.model || (cfg.runtime.kind === "codex" && role.model.includes("/")))) throw new Error("Use a Codex model ID, not a provider/model route");
    if (role.effort !== null && !(cfg.runtime.kind !== "codex" ? ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] : ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).includes(role.effort)) throw new Error("Invalid reasoning effort");
  }
  for (const n of [cfg.nudgeAfterMin, cfg.closeAfterMin, cfg.heavySlots, cfg.heavyMaxLoad]) if (!Number.isFinite(n) || n <= 0) throw new Error("Intervals and limits must be positive");
  if (!Number.isFinite(cfg.workThresholdSec) || cfg.workThresholdSec <= 0) throw new TypeError("workThresholdSec must be a positive number");
  if (!Number.isInteger(cfg.heavySlots)) throw new Error("heavySlots must be an integer");
  if (Object.values(cfg.guard).some(n => !Number.isFinite(n) || n < 0)) throw new Error("Invalid guard threshold");
  if (!Array.isArray(cfg.ingress) || cfg.ingress.some(i => !i?.id || !Array.isArray(i.command) || !i.command.length || !Array.isArray(i.owners) || !i.owners.length)) throw new Error("Ingress needs id, command argv and owners");
  const listOf = (value: unknown, pattern: RegExp) => Array.isArray(value) && value.every(id => typeof id === "string" && pattern.test(id));
  const channel = /^[CG][A-Z0-9]+$/, user = /^[UW][A-Z0-9]+$/;
  for (const source of cfg.ingress) {
    if (source.slackWork === undefined) continue;
    const policy = source.slackWork, map = policy?.channelOwnerUserIds;
    if (source.id !== "slack" || !policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).some(key => !["channelOwnerUserIds", "guestWork", "scopedReviewUserIds", "isolatedTextStats"].includes(key)) ||
      (policy.isolatedTextStats !== undefined && typeof policy.isolatedTextStats !== "boolean") ||
      (map !== undefined && (!map || typeof map !== "object" || Array.isArray(map) || Object.entries(map).some(([id, users]) => !channel.test(id) || !listOf(users, user)))) ||
      (policy.guestWork !== undefined && !listOf(policy.guestWork, channel)) ||
      (policy.scopedReviewUserIds !== undefined && !listOf(policy.scopedReviewUserIds, user))) throw new Error("Invalid Slack work policy");
  }
  if (cfg.ingress.some(i => i.allowGuestConversations !== undefined && typeof i.allowGuestConversations !== "boolean")) throw new Error("allowGuestConversations must be boolean");
  if (cfg.ingress.some(i => i.ambientChannels !== undefined && (!Array.isArray(i.ambientChannels) || i.ambientChannels.some(c => typeof c !== "string" || !c)))) throw new Error("ambientChannels must be a list of channel IDs");
  if (new Set(cfg.ingress.map(i => i.id)).size !== cfg.ingress.length) throw new Error("Ingress IDs must be unique");
  for (const hook of Object.values(cfg.hooks)) if (!Array.isArray(hook) || !hook.length || hook.some(x => typeof x !== "string")) throw new Error("Hooks must be nonempty argv arrays");
  return { ...cfg, stateDir: expandHome(process.env.DORI_STATE_DIR ?? cfg.stateDir, home), defaultCwd: expandHome(cfg.defaultCwd, home), leadPane: process.env.DORI_LEAD_PANE ?? cfg.leadPane };
};
export const loadConfig = async (path = configPath(), home = homedir()): Promise<DoriConfig> => {
  const absolute = resolve(expandHome(path, home)), root = dirname(absolute), f = Bun.file(absolute);
  const raw = await f.exists() ? await f.json() : {};
  // Omission historically means ~/.dori/state, even for a custom config path.
  // New installers write an explicit home-relative store; never redirect an
  // existing installation's implicit store just because its config moved.
  const config = parseConfig(raw, home);
  const persona = config.personaDir ?? (existsSync(join(root, "persona")) || !existsSync(join(root, "memory")) ? "persona" : "memory");
  return { ...config, stateDir: resolve(root, config.stateDir), personaDir: resolve(root, expandHome(persona, home)) };
};
// Read on each invocation: the persistent installation is independent of the
// caller's project and of the short-lived attached Codex conversation.
export const installationPaths = async (path = configPath(), home = homedir()) => {
  const config_path = resolve(expandHome(path, home)), config = await loadConfig(config_path, home);
  return { config_path, config_exists: existsSync(config_path), home_dir: dirname(config_path), state_dir: config.stateDir, persona_dir: config.personaDir! };
};
export const workspaceForRole = (config: DoriConfig, role = "lane"): string => role === "lead" ? config.leadWorkspace ?? config.laneWorkspace : config.laneWorkspace;
export const fill = (template: ArgvTemplate, values: Readonly<Record<string, string>>): string[] => template.map(part => part.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole));
