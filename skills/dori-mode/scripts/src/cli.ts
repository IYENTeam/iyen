#!/usr/bin/env bun
// The historical dori executable shares the Pi-only Iyen command dispatcher.
import { runPiCli } from "./pi/cli.ts";
try { process.exitCode = await runPiCli(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : "Pi command failed");
  process.exitCode = 1;
}
