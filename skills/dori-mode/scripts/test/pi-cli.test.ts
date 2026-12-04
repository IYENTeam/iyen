import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { isPiScoped, piHelp, piScopedHelp, runPiCli, type PiCliDeps } from "../src/pi/cli.ts";
import type { PiConfig } from "../src/pi/types.ts";
const config: PiConfig = { common: defaultConfig(), local: { binary: "/native/pi", node: "/native/node", root: "/state/pi" }, machines: {} };
function fixture(result: any = { ok: true, closed: true }) {
  const calls: { action: string; args: any }[] = [], output: any[] = [], locals: string[] = [];
  let loads = 0;
  const deps: PiCliDeps = {
    loadConfig: async () => { loads++; return config; },
    call: async (_cfg, action, args) => { calls.push({ action, args }); return result; },
    serve: async () => { locals.push("serve"); }, doctor: async () => { locals.push("doctor"); return result; },
    local: async (command, cfg) => { expect(cfg).toBe(config); locals.push(command); return { local: command }; },
    output: value => { output.push(value); },
  };
  return { deps, calls, output, locals, get loads() { return loads; } };
}
test("Pi help covers commands and global flags without loading config", async () => {
  for (const args of [[], ["help"], ["--help"], ["-h"], ["status", "--help"], ["help", "--json"]]) {
    const f = fixture(); expect(await runPiCli(args, f.deps, {})).toBe(0); expect(f.output).toEqual([piHelp]); expect(f.loads).toBe(0);
  }
  expect(piHelp).toContain("native Pi"); expect(piHelp).toContain("--on MACHINE");
  for (const command of ["pi", "doctor", "serve", "paths", "health", "watchdog", "lead-activate", "lead-handoff", "launch", "input-status", "retire", "worklog", "checkpoint", "lesson", "transcribe"]) expect(piHelp).toContain(command);
  expect(piScopedHelp).not.toMatch(/\b(?:serve|doctor|paths|migrate|watchdog|codex|omp|transcribe|send)\b/);
});
test("every public service command forwards its legacy action and payload, including Pi placement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-pi-cli-"));
  try {
    const text = join(dir, "text"), response = join(dir, "response.json"); writeFileSync(text, "fixture text"); writeFileSync(response, '{"answer":"yes"}');
    const identity = ["--thread-id", "session", "--pane", "oracle::p1", "--cwd", dir], common = ["--operation-id", "op"];
    const rows: [string[], string, any][] = [
      [["pi", "--model", "native", "--effort", "high", "--on", "oracle", "--cwd", dir], "pi", { model: "native", effort: "high", on: "oracle", cwd: dir }],
      ...["lead-activate", "lead-attach", "lead"].map(c => [[c, ...identity], c === "lead" ? "lead-attach" : c, { threadId: "session", pane: "oracle::p1", cwd: dir }] as [string[], string, any]),
      [["lead-detach", "--instance", "attached", "--generation", "2", "--stop"], "lead-detach", { instance: "attached", generation: 2, stop: true }],
      [["lead-handoff-preview", ...identity, "--from-thread-id", "old"], "lead-handoff-preview", { fromThreadId: "old" }],
      [["lead-handoff", ...identity, "--from-instance", "old", "--from-generation", "1", ...common, "--mail-id", "a", "--mail-id", "b"], "lead-handoff", { operationId: "op", mailIds: ["a", "b"], fromInstance: "old", fromGeneration: 1 }],
      [["lead-restart", ...common, "--source-message-id", "owner"], "lead-restart", { operationId: "op", sourceMessageId: "owner" }], [["lead-restart-status", ...common], "lead-restart-status", { operationId: "op" }],
      ...["launch", "adopt"].map(c => [[c, "lane", "--title", "T", "--brief", text, "--done", "tests", "--model", "native", "--effort", "high", "--on", "oracle", "--worktree", "--transfer-confirmed"], c, { key: "lane", title: "T", brief: text, done: "tests", model: "native", effort: "high", on: "oracle", worktree: true, transferConfirmed: true }] as [string[], string, any]),
      ...["input", "reply", "input-status"].map(c => [[c, "lane", "--text-file", text, ...common], c, { key: "lane", text: "fixture text", operationId: "op" }] as [string[], string, any]),
      [["report", "lane", "--kind", "done", "--text-file", text, "--event-id", "event"], "report", { key: "lane", text: "fixture text", kind: "done", eventId: "event" }],
      [["claim-done", "lane", "--evidence", "tests"], "claim-done", { key: "lane", evidence: "tests" }], [["object-done", "lane", "--reason", "a", "--reason", "b"], "object-done", { key: "lane", reasons: ["a", "b"] }],
      ...["pause", "resume", "close"].map(c => [[c, "lane", "--note", "N"], c, { key: "lane", note: "N" }] as [string[], string, any]),
      ...["recover", "reopen"].map(c => [[c, "lane", "--new-session", "--handoff-file", text, ...common], c, { key: "lane", newSession: true, handoff: "fixture text", operationId: "op" }] as [string[], string, any]),
      [["retire", "lane", ...common, "--evidence", "E", "--expected-instance", "I", "--expected-generation", "3", "--expected-terminal-id", "absent"], "retire", { key: "lane", operationId: "op", expectedGeneration: 3, expectedInstance: "I", expectedTerminalId: "absent" }],
      [["status", "lane"], "status", { key: "lane" }], [["can-launch"], "can-launch", {}], [["health"], "health", {}], [["sync", "--write"], "sync", { write: true }],
      ...["watch", "freshness", "dead-panes", "guard"].map(c => [[c], "status", undefined] as [string[], string, any]),
      [["approval", "list"], "approval-list", undefined], [["approval", "respond", "approval-id", "--response-file", response, ...common, "--source-message-id", "owner"], "approval-respond", { id: "approval-id", response: { answer: "yes" }, operationId: "op", sourceMessageId: "owner" }],
      [["mail", "list"], "mail-list", undefined], [["mail", "resolve", "mail-id", "--box", "inbox", "--state", "sent", "--evidence", "E"], "mail-resolve", { id: "mail-id", box: "inbox", state: "sent", evidence: "E" }],
      [["work", "start", "--title", "T", "--tag", "a", "--tag", "b", ...common], "work-start", { title: "T", tags: ["a", "b"], operationId: "op" }], [["work", "stop", "work-id"], "work-stop", { id: "work-id" }], [["work", "similar", "--title", "T"], "work-similar", { title: "T", tags: [] }],
      [["worklog", "record", "--request-id", "req", "--title", "T", "--request", "R", "--source", "S", "--next-action", "N", "--event-id", "e"], "worklog-record", { requestId: "req", eventId: "e" }], [["worklog", "update", "--request-id", "req", "--state", "active", "--event-id", "e"], "worklog-update", { requestId: "req", patch: { status: "active" } }],
      ...["list", "show", "render"].map(c => [["worklog", c, "--request-id", "req"], `worklog-${c}`, { requestId: "req" }] as [string[], string, any]),
      [["checkpoint", "record", "lane", "--stage", "S", "--evidence", "E", "--next-action", "N", "--event-id", "e"], "checkpoint-record", { key: "lane", stage: "S", evidence: "E", nextAction: "N", eventId: "e" }], [["checkpoint", "list", "lane"], "checkpoint-list", { key: "lane" }],
      [["lesson", "add", "lane", "--text-file", text, "--evidence", "E", "--event-id", "e"], "lesson-add", { key: "lane", text: "fixture text", evidence: "E", eventId: "e" }], [["lesson", "list", "--repository", dir], "lesson-list", { repository: dir }],
      ...["once", "loop", "status"].map(c => [["watchdog", c, "--apply"], "watchdog", { mode: c, apply: true }] as [string[], string, any]),
    ];
    for (const [args, action, expected] of rows) {
      const f = fixture(); expect(await runPiCli([...args, "--json"], f.deps, {})).toBe(0); expect(f.calls).toHaveLength(1); expect(f.calls[0]!.action).toBe(action);
      if (expected !== undefined) expect(f.calls[0]!.args).toMatchObject(expected); else expect(f.calls[0]!.args).toBeUndefined(); expect(f.output).toEqual([{ ok: true, closed: true }]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("scope markers block local handlers and legacy launch before loading config", async () => {
  for (const name of ["IYEN_PI_CONTEXT", "IYEN_PI_CONTROL_DIR", "IYEN_PI_INSTANCE", "IYEN_PI_KEY", "IYEN_PI_LANE_KEY", "IYEN_PI_LANE_TOKEN", "DORI_CONTEXT"]) for (const value of ["", "missing-or-revoked"]) {
    const env = { [name]: value }; expect(isPiScoped(env)).toBe(true);
    for (const command of ["pi", "codex", "omp", "paths", "doctor", "serve", "migrate", "watchdog", "heavy", "send", "transcribe", "presence", "inbound", "lead-activate", "lead-attach", "lead-handoff", "session-host"]) {
      const f = fixture(); await expect(runPiCli([command], f.deps, env)).rejects.toThrow("Scoped context cannot invoke local command"); expect(f.loads).toBe(0); expect(f.locals).toEqual([]); expect(f.calls).toEqual([]);
    }
    const f = fixture(); await runPiCli(["help"], f.deps, env); expect(f.output).toEqual([piScopedHelp]); expect(f.loads).toBe(0);
  }
  const json = fixture("rendered text"); let jsonFlag: boolean | undefined; json.deps.output = (_value, flag) => { jsonFlag = flag; }; await runPiCli(["worklog", "render", "--json"], json.deps, {}); expect(jsonFlag).toBe(true);
  const f = fixture(); await runPiCli(["status"], f.deps, { IYEN_PI_KEY: "lane" }); expect(f.calls[0]!.args.key).toBe("lane");
});
test("local handlers use Pi config; exit codes and invalid invocations are preserved", async () => {
  for (const command of ["paths", "migrate", "heavy", "send", "presence", "transcribe", "inbound", "doctor", "serve"]) { const f = fixture(); expect(await runPiCli([command], f.deps, {})).toBe(0); expect(f.locals).toEqual([command]); expect(f.calls).toEqual([]); }
  const install = fixture(); await runPiCli(["watchdog", "install", "--apply"], install.deps, {}); expect(install.locals).toEqual(["watchdog"]); expect(install.calls).toEqual([]);
  for (const [args, result, code] of [[["doctor"], { ok: false }, 2], [["can-launch"], { ok: false }, 4], [["close", "lane"], { closed: false }, 2], [["status"], { startup: "STARTUP_WAIT" }, 3], [["status"], { code: 7 }, 7]] as [string[], any, number][]) expect(await runPiCli(args, fixture(result).deps, {})).toBe(code);
  for (const args of [["pi"], ["input-status", "lane"], ["lead-handoff", "--operation-id", "op"], ["lead-handoff", "--operation-id", "op", "--no-mail", "--mail-id", "a"], ["watchdog", "bad"], ["unknown"], ["status", "--unknown"]]) { const f = fixture(); await expect(runPiCli(args, f.deps, {})).rejects.toThrow(); expect(f.calls).toEqual([]); }
});
test("global iyen dispatches Pi help and retains legacy launcher help", async () => {
  const entry = resolve(import.meta.dir, "../src/iyen.ts");
  for (const args of [["--help"], ["help"], ["pi", "--help"], ["codex", "--help"], ["omp", "--help"]]) {
    const child = Bun.spawn([process.execPath, entry, ...args], { env: { HOME: tmpdir(), PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); expect(code).toBe(0); expect(err).toBe(""); expect(out).toContain(args[0] === "codex" || args[0] === "omp" ? "Usage: iyen omp|codex" : "native Pi");
  }
  const child = Bun.spawn([process.execPath, entry, "codex", "--help"], { env: { HOME: tmpdir(), PATH: process.env.PATH, IYEN_PI_CONTEXT: "" }, stdout: "pipe", stderr: "pipe" });
  const err = await new Response(child.stderr).text(); expect(await child.exited).toBe(1); expect(err).toContain("Scoped context cannot invoke local command codex");
});
test("installer initializes isolated Pi config and preserves existing config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-pi-install-"));
  try {
    const src = join(dir, "src"), bin = join(dir, "bin"), cfg = join(dir, "config", "pi.json"), scripts = join(src, "skills/dori-mode/scripts");
    mkdirSync(join(src, ".git"), { recursive: true }); mkdirSync(join(scripts, "src/pi"), { recursive: true }); mkdirSync(join(src, "skills/iyen"), { recursive: true }); mkdirSync(bin);
    writeFileSync(join(scripts, "src/iyen.ts"), "#!/usr/bin/env bun\n");
    writeFileSync(join(scripts, "src/pi/config.ts"), 'export const piConfigPath = () => process.env.IYEN_PI_CONFIG; export const loadPiConfig = async () => ({common:{stateDir:"fixture"},local:{root:"fixture"},machines:{}});');
    const executable = (name: string, body: string) => { const path = join(bin, name); writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); return path; };
    const pi = executable("pi", "exit 0"); executable("hc", "exit 0"); executable("git", "exit 0"); executable("node", "exit 0");
    executable("bun", `if [ "$1" = install ] || [ "$1" = link ]; then exit 0; fi\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"`);
    const install = resolve(import.meta.dir, "../../../../install.sh");
    const run = async () => {
      const child = Bun.spawn(["/bin/bash", install], { env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, DORI_SRC: src, SKILLS_DIR: join(dir, "skills"), IYEN_PI_CONFIG: cfg, IYEN_PI_BINARY: pi }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code };
    };
    const first = await run(); expect({code:first.code,err:first.err}).toEqual({code:0,err:""}); expect(first.out).toContain("CLI: iyen (Pi)"); expect(JSON.parse(readFileSync(cfg, "utf8")).local.binary).toBe(pi); expect(JSON.parse(readFileSync(cfg, "utf8")).runtime.kind).toBe("pi"); expect(JSON.parse(readFileSync(cfg, "utf8")).common).toBeUndefined();
    writeFileSync(cfg, '{"preserved":true}'); expect((await run()).code).toBe(0); expect(readFileSync(cfg, "utf8")).toBe('{"preserved":true}');
    const syntax = Bun.spawn(["/bin/bash", "-n", install], { stdout: "pipe", stderr: "pipe" }); expect(await syntax.exited).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
