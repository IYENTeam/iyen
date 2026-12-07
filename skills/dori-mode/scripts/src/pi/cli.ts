import { parseArgs } from "node:util";
import type { PiConfig } from "./types.ts";

export type PiCliDeps = {
  readText: (path: string) => Promise<string>;
  loadConfig: () => Promise<PiConfig>;
  call: (cfg: PiConfig, action: string, args?: any) => Promise<any>;
  serve: (cfg: PiConfig) => Promise<unknown>;
  doctor: (cfg: PiConfig) => Promise<any>;
  local: (command: string, cfg: PiConfig, key: string | undefined, rest: string[], opt: (name: string) => string | undefined, values: Record<string, any>) => Promise<unknown>;
  output: (value: unknown, json?: boolean) => void;
};
const defaults: PiCliDeps = {
  readText: path => Bun.file(path).text(),
  loadConfig: async () => (await import("./config.ts")).loadPiConfig(),
  call: async (cfg, action, args) => (await import("./client.ts")).piClient(cfg, action, args),
  serve: async cfg => (await import("./service.ts")).servePi(cfg),
  doctor: async cfg => (await import("./config.ts")).piDoctor(cfg),
  local: async (command, cfg, key, rest, opt, values) => {
    if (command === "open") return (await import("./open.ts")).openNativeLead(cfg);
    if (command === "prepare") return (await import("./native.ts")).prepareNativePi(cfg, { cwd: opt("cwd") ?? process.cwd(), on: opt("on"), model: opt("model") ?? "", effort: opt("effort") ?? "" });
    if (command === "setup") return (await import("./setup.ts")).runSetup(key, values);
    if (command === "paths") return { config_path: (await import("./config.ts")).piConfigPath(), state_dir: cfg.common.stateDir, persona_dir: cfg.common.personaDir, local: cfg.local, machines: cfg.machines };
    if (command === "watchdog") {
      if (key === "install") return (await import("./config.ts")).handlePiWatchdog(cfg, key, Boolean(values.apply));
      return (await import("./maintenance.ts")).piWatchdog(cfg, key ?? "once");
    }
    if (command === "migrate") {
      const handoff = opt("handoff-file");
      return (await import("./maintenance.ts")).piMigrate(cfg, Boolean(values.apply), handoff ? await Bun.file(handoff).json() : undefined);
    }
    (await import("./config.ts")).loadPiSecrets();
    return (await import("../utilities.ts")).utilities(command, key, rest, cfg.common, opt);
  },
  output: (value, json) => console.log(!json && typeof value === "string" ? value : JSON.stringify(value, null, 2)),
};
const threadHelp = `  thread VERB --id WORK [--title T] [--assignee lead|lane:KEY|bot:ROLE] [--parent WORK] ...
    receive | take | progress --note T | wait --wait decision|review|hand|info:REF --text-file Q --next-ask +4h
    need --wait hand|info:REF | ask --text-file Q --next-ask +4h | block --block CAUSE | handoff --to TARGET
    propose --evidence SIGNALS | done --end completed --evidence SIGNALS | done --end cancelled|declined --evidence REF | reopen --note REF
  thread list | thread answer --thread REF --answer-ts TS [--wait decision:ID] | thread audit [--date YYYY-MM-DD] [--write]`;
export const piHelp = `iyen — native Pi messenger lead and lanes

  pi --model MODEL --effort LEVEL [--on MACHINE] [--cwd DIR]
  prepare --cwd DIR --model MODEL --effort LEVEL [--on MACHINE]
  open                         Attach to the current verified interactive native lead
  doctor | serve | status [key] | health | paths
  watchdog once|loop|status|install [--apply]
  lead-activate --thread-id UUID --pane ID --cwd DIR
  lead-attach --thread-id UUID --pane ID --cwd DIR
  lead-detach --instance ID --generation N [--stop]
  lead-handoff-preview --from-instance ID --from-generation N --session-id ID --address ADDRESS
  lead-handoff --from-instance ID --from-generation N --session-id ID --address ADDRESS --operation-id ID (--mail-id ID ... | --no-mail)
  lead-restart --operation-id ID --source-message-id ID
  lead-restart-status --operation-id ID
  launch KEY --title T --brief FILE --done SIGNALS [--thread REF] [--work ID] [--media video|file --material REF ...] [--cwd DIR] --model M --effort E [--worktree] [--on MACHINE]
  launch KEY --kind cf --title T --brief FILE --done SIGNALS [--thread REF] [--work ID] [--allow-tool NAME ...]   Invoked Cloudflare run, polled by the lead
  input KEY --text-file FILE [--operation-id ID]
  input-status KEY --operation-id ID [--text-file FILE]
  report KEY --kind milestone|blocker|question|halted|done --text-file FILE --event-id ID
  reply --thread REF --text-file FILE [--operation-id ID]
${threadHelp}
  claim-done [KEY] --evidence TEXT
  object-done KEY --reason TEXT [--reason TEXT]
  pause KEY | resume KEY | close KEY [--note TEXT]
  retire KEY --operation-id ID --evidence TEXT --expected-instance ID --expected-generation N [--expected-terminal-id ID|absent]
  recover KEY | reopen KEY [--text-file FILE] [--new-session --handoff-file FILE]
  adopt KEY --thread-id ID --pane ID --title T --brief FILE --done SIGNALS [--model M --effort E] --transfer-confirmed
  sync [--write] | can-launch [--on MACHINE] | watch | dead-panes | guard [--on MACHINE]
  approval list | approval respond ID --response-file FILE [--operation-id ID (required for native Pi)]
  approval respond ID --response-file FILE --source-message-id ID (current attached lead)
  mail list | mail resolve ID --box inbox|outbox --state queued|sent --evidence TEXT
  migrate --dry-run | migrate --apply
  work start --title T [--tag TAG ...] [--thread REF] [--operation-id UUID]
  work stop ID | work similar [--title T] [--tag TAG ...]
  worklog record --request-id ID --title T --request TEXT --source REF --next-action TEXT --event-id ID
  worklog update --request-id ID [--state received|active|waiting|completed|cancelled] [--notes TEXT] [--next-action TEXT] [--outcome TEXT] --event-id ID
  worklog list|show --request-id ID|render
  checkpoint record KEY --stage STAGE --evidence TEXT --next-action TEXT --event-id ID | checkpoint list KEY
  lesson add|list [KEY | --repository DIR] [--text-file FILE --evidence TEXT --event-id ID]
  heavy LABEL -- COMMAND ...
  send slack|telegram|discord --to TARGET --text TEXT [--thread ID] [--edit ID]
  send --ref PLATFORM:CHANNEL/ROOT --text TEXT   Reply in a messenger thread (the threadReply hook)
  ingress slack|telegram|discord [--source ID]   Messenger ingress adapter (run by iyen serve from config ingress)
  setup secret --name NAME     Store a messenger token read from stdin in secrets.env
  setup slack|telegram|discord --owner ID [--ambient ID ...] [--guests] [--greeting TEXT]
  presence slack|discord | transcribe FILE | inbound slack [--loop MIN]

Pi activation/handoff uses the exact native Pi session and terminal.
Always start iyen serve before lifecycle commands. Operations with unknown delivery are not replayed.
Use --operation-id to repeat a request safely; status/mail list show durable outcomes.`;
const scopedCommands: Record<string, true> = {
  "": true, help: true, status: true, health: true, "can-launch": true, launch: true, adopt: true,
  input: true, "input-status": true, reply: true, report: true, "claim-done": true, "object-done": true,
  pause: true, resume: true, close: true, retire: true, reopen: true, recover: true, sync: true,
  approval: true, mail: true, work: true, worklog: true, checkpoint: true, lesson: true, "lead-detach": true, "lead-restart": true, "lead-restart-status": true,
  watch: true, "dead-panes": true, guard: true, thread: true,
};
export const piScopedHelp = `iyen — scoped service commands

  help | status [key] | health | can-launch
  lead-detach --instance ID --generation N [--stop]
  lead-restart --operation-id ID --source-message-id ID
  lead-restart-status --operation-id ID
  launch KEY --title T --brief FILE --done SIGNALS [--thread REF] [--cwd DIR] --model M --effort E [--worktree]
  launch KEY --kind cf --title T --brief FILE --done SIGNALS [--thread REF] [--work ID] [--allow-tool NAME ...]
  input KEY --text-file FILE [--operation-id ID]
  input-status KEY --operation-id ID [--text-file FILE]
  reply --thread REF --text-file FILE [--operation-id ID]
  report KEY --kind milestone|blocker|question|halted|done --text-file FILE --event-id ID
  thread progress|block|need|propose --id WORK [--note T | --block CAUSE | --wait hand|info:REF | --evidence SIGNALS]
  claim-done KEY --evidence TEXT | object-done KEY --reason TEXT
  pause KEY | resume KEY | close KEY [--note TEXT]
  retire KEY --operation-id ID --evidence TEXT --expected-instance ID --expected-generation N [--expected-terminal-id ID|absent]
  recover KEY | reopen KEY [--text-file FILE]
  adopt KEY --thread-id ID --pane ID --title T --brief FILE --done SIGNALS [--model M --effort E] --transfer-confirmed
  sync [--write] | approval list | mail list
  approval respond ID --response-file FILE --source-message-id ID
  mail resolve ID --box inbox --state sent --evidence TEXT
  work start --title T [--tag TAG ...] [--thread REF] [--operation-id UUID]
  work stop ID | work similar [--title T] [--tag TAG ...]
  worklog record --request-id ID --title T --request TEXT --source REF --next-action TEXT --event-id ID
  worklog update --request-id ID [--state received|active|waiting|completed|cancelled] [--notes TEXT] [--next-action TEXT] [--outcome TEXT] --event-id ID
  worklog list|show --request-id ID|render
  checkpoint record KEY --stage STAGE --evidence TEXT --next-action TEXT --event-id ID | checkpoint list KEY
  lesson add|list [KEY | --repository DIR] [--text-file FILE --evidence TEXT --event-id ID]

Service authorization applies to every operation. Attached lead lifecycle uses lead-detach.
Unknown deliveries are never automatically replayed.`;

/** `+30m`, `+4h`, `+1d`, epoch milliseconds or an ISO time. */
const when = (value: string, now = Date.now()): number => {
  const relative = /^\+(\d+)([mhd])$/.exec(value);
  const at = relative ? now + Number(relative[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as "m" | "h" | "d"] : /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isSafeInteger(at)) throw new Error(`Invalid time ${value}`);
  return at;
};

/** A scope marker always prohibits local handlers, even when empty or invalid. */
export const isPiScoped = (env: NodeJS.ProcessEnv = process.env): boolean =>
  Object.keys(env).some(name => /^(?:IYEN_PI_(?:CONTEXT|LANE_KEY|LANE_TOKEN|CONTROL_DIR|INSTANCE|ROLE|KEY|TOKEN)|DORI_(?:CONTEXT|LANE_KEY|LANE_TOKEN))$/.test(name) && env[name] !== undefined);

export async function runPiCli(argv = process.argv.slice(2), overrides: Partial<PiCliDeps> = {}, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const deps = { ...defaults, ...overrides };
  const command = argv[0]?.startsWith("-") ? "" : argv[0] ?? "";
  const rest = command ? argv.slice(1) : argv;
  const scopedInvocation = isPiScoped(env);
  const flags = parseArgs({ args: rest, allowPositionals: true, strict: true, options: Object.fromEntries([
    ...["instance", "generation", "from-instance", "from-generation", "from-session-id", "address", "session-id", "on", "title", "brief", "done", "thread", "model", "effort", "repository", "request-id", "request", "source", "next-action", "notes", "outcome", "stage", "cwd", "pane", "evidence", "note", "loop", "to", "ref", "text", "edit", "greeting", "name", "text-file", "operation-id", "event-id", "kind", "thread-id", "from-thread-id", "session-file", "terminal-id", "response-file", "source-message-id", "state-dir", "handoff-file", "key", "box", "state", "expected-instance", "expected-generation", "expected-terminal-id", "id", "assignee", "wait", "ask-ts", "next-ask", "block", "end", "parent", "answer-ts", "media", "work", "date"].map(k => [k, { type: "string" }]),
    ...["stop", "write", "worktree", "transfer-confirmed", "dry-run", "apply", "help", "new-session", "no-mail", "json", "guests"].map(k => [k, { type: "boolean" }]),
    ["owner", { type: "string", multiple: true }],
    ["ambient", { type: "string", multiple: true }],
    ["h", { type: "boolean" }],
    ["mail-id", { type: "string", multiple: true }],
    ["reason", { type: "string", multiple: true }],
    ["tag", { type: "string", multiple: true }],
    ["material", { type: "string", multiple: true }],
    ["allow-tool", { type: "string", multiple: true }],
  ]) as any });
  const values = flags.values as Record<string, string | boolean | string[] | undefined>;
  const opt = (name: string): string | undefined => typeof values[name] === "string" ? String(values[name]) : undefined;
  const need = (name: string): string => { const value = opt(name); if (!value) throw new Error(`--${name} required`); return value; };
  const output = (value: unknown) => deps.output(value, Boolean(values.json));
  if (scopedInvocation && !Object.hasOwn(scopedCommands, command)) throw new Error(`Scoped context cannot invoke local command ${command || "help"}; use service commands only`);
  if (!command || values.help || values.h || command === "help") { deps.output(scopedInvocation ? piScopedHelp : piHelp); return 0; }
  const config = await deps.loadConfig();
  const key = flags.positionals[0] ?? (env.IYEN_PI_LANE_KEY ?? env.IYEN_PI_KEY);
  const call = (action: string, args?: any) => deps.call(config, action, args);
  if (command === "open") {
    if (rest.length) throw new Error("Usage: iyen open (no target or launch options); opens only the current bound native lead");
    return Number(await deps.local(command, config, key, rest, opt, values));
  }
  if (command === "serve") { await deps.serve(config); return 0; }
  if (command === "doctor") { const result = await deps.doctor(config); output(result); return result.ok ? 0 : 2; }
  if (command === "watchdog") {
    const mode = flags.positionals[0] ?? "once";
    if (!["once", "loop", "status", "install"].includes(mode)) throw new Error("watchdog once|loop|status|install required");
    output(await deps.local("watchdog", config, mode, rest, opt, values));
    return 0;
  }
  if (["prepare", "paths", "migrate", "setup"].includes(command)) { output(await deps.local(command, config, key, rest, opt, values)); return 0; }
  if (!scopedInvocation && ["heavy", "send", "presence", "transcribe", "inbound", "ingress"].includes(command)) { await deps.local(command, config, key, rest, opt, values); return Number(process.exitCode ?? 0); }
  const text = opt("text-file") ? await deps.readText(need("text-file")) : opt("text");
  const operationId = opt("operation-id") ?? crypto.randomUUID();
  const leadIdentity = () => ({ threadId: opt("thread-id"), pane: opt("pane"), cwd: opt("cwd"), sessionFile: opt("session-file"), terminalId: opt("terminal-id"), address: opt("address"), sessionId: opt("session-id"), instance: opt("instance"), on: opt("on") });
  let result: any;
  switch (command) {
    case "pi": result = await call("pi", { model: need("model"), effort: need("effort"), on: opt("on"), cwd: opt("cwd") }); break;
    case "lead-restart": result = await call(command, { operationId: need("operation-id"), sourceMessageId: need("source-message-id") }); break;
    case "lead-restart-status": result = await call(command, { operationId: need("operation-id") }); break;
    case "lead-activate": result = await call(command, leadIdentity()); break;
    case "lead": case "lead-attach": result = await call("lead-attach", leadIdentity()); break;
    case "lead-detach": result = await call(command, { threadId: opt("thread-id"), instance: opt("instance"), generation: opt("generation") ? Number(opt("generation")) : undefined, stop: Boolean(values.stop) }); break;
    case "lead-handoff-preview": case "lead-handoff": {
      const mailIds = values["mail-id"] as string[] | undefined;
      if (values["no-mail"] && mailIds?.length) throw new Error("Choose --mail-id or --no-mail, not both");
      if (command === "lead-handoff" && !mailIds?.length && !values["no-mail"]) throw new Error("Explicit --mail-id selections or --no-mail required");
      result = await call(command, { ...leadIdentity(), fromThreadId: opt("from-thread-id"), fromInstance: opt("from-instance"), fromGeneration: opt("from-generation") ? Number(opt("from-generation")) : undefined, fromSessionId: opt("from-session-id"),
        ...(command === "lead-handoff" ? { operationId: need("operation-id"), mailIds: mailIds ?? [] } : mailIds ? { mailIds } : {}) });
      break;
    }
    case "worklog":
      if (key === "record") result = await call("worklog-record", { requestId: need("request-id"), title: need("title"), request: need("request"), source: need("source"), nextAction: need("next-action"), eventId: need("event-id") });
      else if (key === "update") result = await call("worklog-update", { requestId: need("request-id"), eventId: need("event-id"), patch: { status: opt("state"), nextAction: opt("next-action"), notes: opt("notes"), outcome: opt("outcome") } });
      else if (["list", "show", "render"].includes(key ?? "")) result = await call(`worklog-${key}`, { requestId: opt("request-id") });
      else throw new Error("worklog record|update|list|show|render required");
      break;
    case "checkpoint":
      if (key !== "record" && key !== "list") throw new Error("checkpoint record|list required");
      result = await call(`checkpoint-${key}`, { key: flags.positionals[1] ?? (env.IYEN_PI_LANE_KEY ?? env.IYEN_PI_KEY), ...(key === "record" ? { stage: need("stage"), evidence: need("evidence"), nextAction: need("next-action"), eventId: need("event-id") } : {}) }); break;
    case "lesson":
      if (key !== "add" && key !== "list") throw new Error("lesson add|list required");
      result = await call(`lesson-${key}`, { key: flags.positionals[1] ?? (opt("repository") ? undefined : (env.IYEN_PI_LANE_KEY ?? env.IYEN_PI_KEY)), repository: opt("repository"), ...(key === "add" ? { text, evidence: need("evidence"), eventId: need("event-id") } : {}) }); break;
    case "work":
      if (key === "start") result = await call("work-start", { title: need("title"), tags: values.tag ?? [], thread: opt("thread"), operationId });
      else if (key === "stop") result = await call("work-stop", { id: flags.positionals[1] ?? (() => { throw new Error("work stop needs a work id"); })() });
      else if (key === "similar") result = await call("work-similar", { title: opt("title"), tags: values.tag ?? [] });
      else throw new Error("usage: iyen work start --title T | stop ID | similar [--title T] [--tag TAG ...]");
      break;
    case "launch": case "adopt":
      result = await call(command, { key, title: need("title"), brief: need("brief"), media: opt("media"), material: values.material ?? [], work: opt("work"), ...(scopedInvocation ? {briefText: await deps.readText(need("brief"))} : {}), done: need("done"), thread: opt("thread"), cwd: opt("cwd"), on: opt("on"), model: opt("model"), effort: opt("effort"), worktree: Boolean(values.worktree), operationId, pane: opt("pane"), address: opt("address"), sessionId: opt("session-id"), threadId: opt("thread-id"), transferConfirmed: Boolean(values["transfer-confirmed"]), kind: opt("kind"), allowedTools: values["allow-tool"] }); break;
    case "input": case "reply": result = await call(command, { key, text, thread: opt("thread"), operationId }); break;
    case "input-status": result = await call(command, { key, text, operationId: need("operation-id") }); break;
    case "report": result = await call(command, { key, text, kind: need("kind"), eventId: need("event-id") }); break;
    case "claim-done": result = await call(command, { key, evidence: need("evidence") }); break;
    case "object-done": result = await call(command, { key, reasons: values.reason }); break;
    case "pause": case "close": case "resume": result = await call(command, { key, note: opt("note") }); break;
    case "reopen": case "recover": result = await call(command, { key, text, operationId, threadId: opt("thread-id"), newSession: Boolean(values["new-session"]), handoff: opt("handoff-file") ? await deps.readText(need("handoff-file")) : undefined }); break;
    case "retire": result = await call(command, { key, operationId: need("operation-id"), evidence: need("evidence"), expectedInstance: need("expected-instance"), expectedGeneration: Number(need("expected-generation")), ...(opt("expected-terminal-id") ? { expectedTerminalId: opt("expected-terminal-id") } : {}) }); break;
    case "health": result = await call("health", {}); break;
    case "can-launch": result = await call(command, { on: opt("on") }); break;
    case "status": result = await call(command, { key }); break;
    case "sync": result = await call(command, { write: Boolean(values.write) }); break;
    case "approval":
      result = key === "list" ? await call("approval-list") : key === "respond" ? await call("approval-respond", { id: flags.positionals[1], response: JSON.parse(await deps.readText(need("response-file"))), operationId: opt("operation-id"), sourceMessageId: opt("source-message-id") }) : (() => { throw new Error("approval list|respond required"); })(); break;
    case "mail":
      result = key === "list" ? await call("mail-list") :
        key === "resolve" ? await call("mail-resolve", { id: flags.positionals[1], box: need("box"), state: need("state"), evidence: need("evidence") }) :
        (() => { throw new Error("mail list|resolve required"); })(); break;
    case "guard": result = await call(command, opt("on") ? { on: opt("on") } : undefined); break;
    case "thread": {
      const verb = flags.positionals[0];
      if (verb === "list") result = await call("thread-list", {});
      else if (verb === "answer") result = await call("thread-answer", { thread: need("thread"), answerTs: need("answer-ts"), wait: opt("wait") });
      else if (verb === "audit") result = await call("thread-audit", { date: opt("date"), write: Boolean(values.write) });
      else result = await call("thread", { verb, id: need("id"), title: opt("title"), owner: opt("assignee"), wait: opt("wait"), askTs: opt("ask-ts"),
        nextAsk: opt("next-ask") === undefined ? undefined : when(need("next-ask")), block: opt("block"), to: opt("to"), end: opt("end"), evidence: opt("evidence"),
        parent: opt("parent"), note: opt("note"), text });
      break;
    }
    case "watch": case "dead-panes":
      result = await call(command); break;
    default: throw new Error(`Unknown command ${command}`);
  }
  output(result);
  if (result?.code) return Number(result.code);
  if (command === "launch" && result?.queued && result.retryable) return 4;
  if (result?.startup && !result.startup.startsWith("STARTUP_OK")) return 3;
  if (command === "can-launch" && !result.ok) return 4;
  if (command === "close" && !result.closed) return 2;
  return 0;
}
