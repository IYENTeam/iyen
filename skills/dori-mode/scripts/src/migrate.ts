import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configPath, defaultConfig, expandHome, legacyKeys } from "./config.ts";
import { LANE_KEY, statusOf } from "./registry.ts";
export type Handoff = { stoppedConfirmed: boolean; lanes: Record<string, string> };
/** Historical inventory only. Old runtime identities must never become Pi targets. */
export const migrate = async (apply: boolean, path = configPath(), _handoff?: Handoff): Promise<unknown> => {
  if (apply) throw new Error("Legacy migration is read-only; preserve the old store and configure a separate Pi installation");
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const stateDir = resolve(dirname(resolve(path)), expandHome(process.env.DORI_STATE_DIR ?? raw.stateDir ?? defaultConfig().stateDir));
  const dir = join(stateDir, "lanes");
  const lanes: any[] = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".json")).map(f => JSON.parse(readFileSync(join(dir, f), "utf8"))) : [];
  if (lanes.some(l => !LANE_KEY.test(l.key))) throw new Error("Invalid legacy lane key");
  return { dryRun: true, config: path, stateDir, removedKeys: legacyKeys.filter(k => k in raw),
    lanes: lanes.map(l => ({ key: l.key, status: statusOf(l), runtime: l.runtime?.kind ?? "legacy", needsHandoff: statusOf(l) !== "closed" })) };
};
