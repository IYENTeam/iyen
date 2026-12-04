#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { launch } from "./launcher/index.ts";
import { nativeLead } from "./launcher/native.ts";
import { terminalLaunch } from "./launcher/terminal.ts";
export const legacyHelp = `Usage: iyen omp|codex [--config PATH] [--registry PATH] [--no-switch] [--model ID] [--effort LEVEL] [--json]
Launch or resume the exact native Iyen lead and reconnect its scoped bridge.
Profiles: \${XDG_CONFIG_HOME:-~/.config}/iyen/launchers.json (version 1).
Automatic messenger receiver switching preserves the other runtime's TUI.
--no-switch refuses an overlapping receiver instead. No session picker or --last is used.`;
export async function runLegacyLauncher() {
  const terminal = terminalLaunch();
  let output: string | undefined;
  try {
    const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
      config: { type: "string" }, registry: { type: "string" }, model: { type: "string" }, effort: { type: "string" },
      "no-switch": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) { console.log(legacyHelp); process.exit(0); }
    const kind = positionals[0];
    if (positionals.length !== 1 || kind !== "omp" && kind !== "codex") throw new Error(legacyHelp);
    const result = await launch(kind, { ...values, noSwitch: values["no-switch"] }, { nativeLead: (config, saved, record, occupied, runner, persist) => nativeLead(config, saved, record, occupied, runner, persist, terminal) });
    output = values.json ? JSON.stringify(result, null, 2) : `Iyen ${kind} ready: ${result.threadId} in ${result.pane}`;
    if (!terminal.active) { console.log(output); output = undefined; }
    else if (!values.json) output = undefined;
  } catch (error) { console.error(error instanceof Error ? error.message : "Launcher failed"); process.exitCode = 1; }
  finally { const code = await terminal.wait(); if (code !== undefined && !process.exitCode) process.exitCode = code; if (output) console.log(output); }
}

export { piHelp as help } from "./pi/cli.ts";
if (import.meta.main) {
  const { isPiScoped, runPiCli } = await import("./pi/cli.ts");
  const command = process.argv[2];
  if (!isPiScoped() && (command === "omp" || command === "codex")) await runLegacyLauncher();
  else try { process.exitCode = await runPiCli(); }
  catch (error) { console.error(error instanceof Error ? error.message : "Command failed"); process.exitCode = 1; }
}
