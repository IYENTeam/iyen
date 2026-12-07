#!/usr/bin/env bun
// Fake hc 0.1.19 for work-thread tests: the run/ls/get/label/kill/rm JSON contract, state in $HC_FAKE_STATE.
// Like the real core, `ls` omits labels and `get` exits 3 for an unknown terminal.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

type Terminal = { address: string; argv: string[]; state: "live" | "finished"; status: string | null; status_ms: number | null; finished_ms: number | null; labels: Record<string, string> };
const file = process.env.HC_FAKE_STATE ?? (() => { throw new Error("HC_FAKE_STATE is not set"); })();
const load = (): { next: number; terminals: Record<string, Terminal> } => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { next: 1, terminals: {} };
const db = load();
const save = () => writeFileSync(file, JSON.stringify(db));
const out = (value: unknown) => console.log(JSON.stringify(value));
const fail = (code: number, kind: string) => { console.error(JSON.stringify({ error: { kind, message: kind } })); process.exit(code); };
const [command, ...rest] = process.argv.slice(2);
const positional = rest.filter((arg, i) => !arg.startsWith("--") && !["--label", "--name", "--cwd"].includes(rest[i - 1] ?? ""));
const labelFlags = () => Object.fromEntries(rest.flatMap((arg, i) => rest[i - 1] === "--label" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
const terminal = (address: string | undefined) => (address && db.terminals[address]) || fail(3, "not_found");

if (command === "run") {
  const argv = rest.slice(rest.indexOf("--") + 1);
  const address = `t${db.next++}`;
  // A holder (`true`) exits at once; anything else keeps running until killed.
  const done = argv.length === 1 && argv[0] === "true";
  db.terminals[address] = { address, argv, state: done ? "finished" : "live", status: null, status_ms: null, finished_ms: done ? Date.now() : null, labels: labelFlags() };
  save(); out({ address, state: "live" });
} else if (command === "ls") {
  const want = labelFlags();
  const rows = Object.values(db.terminals).filter(t => (rest.includes("--all") || t.state === "live") && Object.entries(want).every(([k, v]) => t.labels[k] === v));
  out({ hidden_finished: 0, terminals: rows.map(({ address, state }) => ({ address, state })) });
} else if (command === "get") out(terminal(positional[0]));
else if (command === "label") {
  const t = terminal(positional[0]);
  for (const pair of positional.slice(1)) {
    const at = pair.indexOf("="), key = pair.slice(0, at), value = pair.slice(at + 1);
    if (value === "") delete t.labels[key]; else t.labels[key] = value;
  }
  save(); out({ address: t.address, labels: t.labels });
} else if (command === "kill") {
  const t = terminal(positional[0]);
  t.state = "finished"; t.finished_ms = Date.now(); save(); out({ address: t.address, state: t.state });
} else if (command === "rm") {
  const t = terminal(positional[0]);
  if (t.state !== "finished") fail(11, "live");
  delete db.terminals[t.address]; save(); out({ removed: t.address });
} else fail(2, "unsupported");
