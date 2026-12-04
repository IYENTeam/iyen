import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { runPiCli } from "../src/pi/cli.ts";
import { openNativeLead } from "../src/pi/open.ts";
import type { PiConfig } from "../src/pi/types.ts";
const cfg: PiConfig = { common: defaultConfig(), local: { binary: "/pi", node: "/node", root: "/state" }, machines: {} };
const target = { machine: "oracle", address: "oracle/t7", instance: "native-1", sessionId: "23aae735-d599-4f86-b243-726d11510ed2", sessionFile: "/sessions/lead.jsonl", key: "lead", cwd: "/project", controlDir: "/state/control", node: "/bin/node" };
const health = () => ({ serviceReachable: true, phase: "ready", runtime: "pi", target: { binding: { ...target }, verified: true }, delivery: { state: "held" } });
function terminal() {
  return { address: target.address, state: "live", cwd: target.cwd, foreground: { name: "node", cwd: target.cwd }, labels: {
    "dori.managed": "1", "dori.backend": "hc-pi", "dori.pi.mode": "native", "dori.pi.key": "lead",
    "dori.pi.instance": target.instance, "dori.pi.session-id": target.sessionId, "dori.pi.session-file": target.sessionFile,
    "dori.pi.cwd": target.cwd, "dori.pi.control-dir": target.controlDir, "dori.pi.node": target.node,
    "dori.pi.fingerprint": createHash("sha256").update(JSON.stringify([target.machine, target.instance, target.cwd, target.key, target.controlDir, target.node])).digest("hex"),
  } };
}
test("open verifies twice and attaches the exact held lead without changing ownership", async () => {
  const events: string[] = [], h = health(), before = structuredClone(h);
  expect(await openNativeLead(cfg, {
    health: async () => { events.push("health"); return h; },
    get: async address => { events.push(`get ${address}`); return terminal(); },
    attach: async address => { events.push(`attach ${address}`); return 7; },
  })).toBe(7);
  expect(events).toEqual(["health", "get oracle/t7", "health", "attach oracle/t7"]);
  expect(h).toEqual(before);
});
test("missing and unverified health never inspects or attaches", async () => {
  for (const h of [null, { ...health(), target: null }, { ...health(), error: "unverified" }, { ...health(), runtime: "codex" }, { ...health(), target: { ...health().target, verified: false } },
    ...[{ address: "t7" }, { address: "oracle/t7;evil" }, { machine: "other" }, { key: "lane" }, { cwd: "relative" }, { sessionId: "" }, { instance: "" }].map(patch => ({ ...health(), target: { verified: true, binding: { ...target, ...patch } } }))]) {
    await expect(openNativeLead(cfg, { health: async () => h, get: async () => { throw Error("unexpected get"); }, attach: async () => { throw Error("unexpected attach"); } })).rejects.toThrow("No verified current Pi lead");
  }
  await expect(openNativeLead(cfg, { health: async () => { throw Error("service offline"); } })).rejects.toThrow("Cannot open current lead");
});
test("RPC and every mismatched identity fail without attaching", async () => {
  for (const patch of [{ labels: { ...terminal().labels, "dori.pi.mode": "rpc" } }, { address: "oracle/t8" }, { cwd: "/wrong" }, { state: "finished" }, { keep: true }, { reason: "recovered" }, { foreground: { name: "bash", cwd: target.cwd } }, { foreground: { name: "node", cwd: "/wrong" } },
    ...["instance", "session-id", "session-file", "cwd", "fingerprint", "key", "control-dir", "node"].map(key => ({ labels: { ...terminal().labels, [`dori.pi.${key}`]: "wrong" } }))]) {
    let attached = false;
    await expect(openNativeLead(cfg, { health: async () => health(), get: async () => ({ ...terminal(), ...patch }), attach: async () => { attached = true; return 0; } })).rejects.toThrow();
    expect(attached).toBe(false);
  }
});
test("inspection failure and binding changes fail closed", async () => {
  await expect(openNativeLead(cfg, { health: async () => health(), get: async () => { throw Error("inspection offline"); }, attach: async () => { throw Error("unexpected attach"); } })).rejects.toThrow("inspection offline");
  let reads = 0;
  await expect(openNativeLead(cfg, { health: async () => { const h = health(); if (reads++) h.target.binding.instance = "replacement"; return h; }, get: async () => terminal(), attach: async () => { throw Error("unexpected attach"); } })).rejects.toThrow("binding changed");
});
test("CLI routes open locally and blocks scoped calls and target options", async () => {
  const events: string[] = [];
  const deps = { loadConfig: async () => cfg, local: async (command: string) => { events.push(command); return 9; }, call: async () => { throw Error("unexpected RPC"); }, output: () => { throw Error("unexpected output"); } };
  expect(await runPiCli(["open"], deps, {})).toBe(9);
  for (const args of [["open", "lead"], ["open", "--on", "oracle"], ["open", "--new-session"], ["open", "--json"]]) await expect(runPiCli(args, deps, {})).rejects.toThrow("Usage: iyen open");
  for (const env of [{ IYEN_PI_CONTEXT: "" }, { IYEN_PI_INSTANCE: "native" }]) await expect(runPiCli(["open"], deps, env)).rejects.toThrow("Scoped context");
  expect(events).toEqual(["open"]);
});
test("spawn uses exact HC address and inherits stdin stdout stderr and exit code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-open-"));
  try {
    const hc = join(dir, "hc"), entry = join(dir, "entry.ts"), calls = join(dir, "calls");
    writeFileSync(hc, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$OPEN_TEST_CALLS"\ncase "$1" in\nget) cat "$OPEN_TEST_TERMINAL" ;;\nattach) read -r line; printf 'attached:%s\\n' "$line"; printf 'attach-stderr\\n' >&2; exit 7 ;;\n*) exit 99 ;;\nesac\n`); chmodSync(hc, 0o755);
    const terminalFile = join(dir, "terminal.json"); writeFileSync(terminalFile, JSON.stringify(terminal()));
    writeFileSync(entry, `import {openNativeLead} from ${JSON.stringify(new URL("../src/pi/open.ts", import.meta.url).pathname)}; process.exitCode = await openNativeLead(${JSON.stringify(cfg)}, {health: async () => (${JSON.stringify(health())})});`);
    const child = Bun.spawn([process.execPath, entry], { env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, OPEN_TEST_CALLS: calls, OPEN_TEST_TERMINAL: terminalFile }, stdin: new Blob(["operator-input\n"]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ out, err, code }).toEqual({ out: "attached:operator-input\n", err: "attach-stderr\n", code: 7 });
    expect(await Bun.file(calls).text()).toBe("get --json oracle/t7\nattach oracle/t7\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
