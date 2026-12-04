import { join } from "node:path";
import { ipc, readJson, socketDir } from "../ipc.ts";
import type { PiConfig } from "./types.ts";

export const piSocket = (dir: string) => join(socketDir(dir), "iyen-pi.sock");

export async function piClient(cfg: PiConfig, action: string, args: unknown = {}, timeoutMs = 180_000) {
  if (["DORI_CONTEXT","DORI_LANE_KEY","DORI_LANE_TOKEN","IYEN_PI_CONTROL_DIR","IYEN_PI_INSTANCE"].some(k => process.env[k] !== undefined)) {
    throw new Error("Use the scoped iyen command provided by the Pi session");
  }
  const dir = cfg.common.stateDir;
  const { token } = readJson<{token:string}>(join(dir, "pi-control.json"));
  return ipc(piSocket(dir), token, action, args, timeoutMs);
}
