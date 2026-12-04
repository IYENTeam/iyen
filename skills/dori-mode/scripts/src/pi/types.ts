import type { DoriConfig } from "../config.ts";
import type { FlowDeps } from "../done-flow.ts";
import type { Mailbox } from "../mailbox.ts";
import type { Lane, Registry } from "../registry.ts";
import type { Runner } from "../run.ts";

export type PiMachine = { binary: string; node: string; root: string; agentDir?: string };
export type PiTarget = {
  machine?: string; address: string; instance: string; sessionId: string; sessionFile: string;
  cwd: string; key: string; controlDir: string; node: string;
};
export type PiLaunch = {
  key: string; instance: string; cwd: string; on?: string; model: string; effort: string;
  sessionFile?: string; sessionId?: string; role: "lead" | "lane";
};
export type PiConfig = { common: DoriConfig; local: PiMachine; machines: Record<string, PiMachine> };
export type PiCaller = { role: "admin" | "lead" | "lane"; key?: string; instance?: string };
export type PiContext = {
  cfg: PiConfig; registry: Registry; inbox: Mailbox; outbox: Mailbox; operations: Mailbox; run: Runner;
  input(key: string, text: string, operationId: string): Promise<{ turnId: string }>;
  flow(lane: Lane): FlowDeps;
};

export type PiInputDeferred = { deferred: true; dispatched: false; operationId: string; turnId?: never };
// Only this positive host response proves that no operation was dispatched.
export const isPiInputDeferred = (result: any, operationId: string): result is PiInputDeferred =>
  result?.deferred === true && result.dispatched === false && result.operationId === operationId && result.turnId === undefined;
