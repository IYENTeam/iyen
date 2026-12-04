#!/usr/bin/env bun
import { runPiCli } from "./pi/cli.ts";
export { piHelp as help } from "./pi/cli.ts";

if (import.meta.main) {
  try { process.exitCode = await runPiCli(); }
  catch (error) { console.error(error instanceof Error ? error.message : "Iyen command failed"); process.exitCode = 1; }
}
