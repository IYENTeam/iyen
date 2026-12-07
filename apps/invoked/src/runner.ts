import { sha256, type CreateRun, type EventKind } from "./protocol.ts";
import type { RunStore } from "./run-store.ts";

export type Env = {
  RUNS: DurableObjectNamespace<RunStore>;
  /** JSON object mapping sha256(lead token) to lead id. Removing an entry revokes that token. */
  LEAD_TOKENS: string;
  /** Comma-separated server allowlist; a run may use only tools in both this list and its request. */
  ALLOWED_TOOLS: string;
  SKILLAR_MCP_URL: string;
  SKILLAR_MCP_TOKEN?: string;
  MODEL_URL: string;
  MODEL_NAME: string;
  MODEL_API_KEY?: string;
  STEP_DELAY_MS?: string;
  MAX_STEPS?: string;
};

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Message = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };
export type Skill = { uri: string; digest: string; text: string };
export type StepIO = {
  env: Env; request: CreateRun; skill: Skill | null; transcript: readonly Message[];
  append(message: Message): void;
  event(kind: EventKind, summary: string, refs?: string[]): void;
  /** Durably marks an external tool call as started before it is sent. */
  begin(tool: string): void;
  finish(): void;
  cancelled(): boolean;
};
export type StepOutcome =
  | { kind: "continue" }
  | { kind: "pinned"; skill: Skill }
  | { kind: "waiting" }
  | { kind: "blocked"; reason: string }
  | { kind: "done"; summary: string; refs: string[] }
  | { kind: "cancelled" };

const BUILTINS = [
  { name: "report_milestone", description: "Report verified progress to the lead.", parameters: { type: "object", properties: { summary: { type: "string" }, evidence_refs: { type: "array", items: { type: "string" } } }, required: ["summary"] } },
  { name: "ask_lead", description: "Ask the lead a question. The run waits until the lead acts.", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } },
  { name: "finish", description: "Claim completion with evidence references for the done conditions.", parameters: { type: "object", properties: { summary: { type: "string" }, evidence_refs: { type: "array", items: { type: "string" } } }, required: ["summary", "evidence_refs"] } },
];
const BUILTIN_NAMES = new Set(BUILTINS.map(tool => tool.name));
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value;
const summaryOf = (value: unknown): string | null => typeof value === "string" && value.trim() ? clip(value.trim(), 2000) : null;
const refsOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).slice(0, 32).map(v => clip(v, 512)) : [];

class Mcp {
  private session: string | undefined;
  private id = 1;
  constructor(private readonly env: Env) {}

  private async rpc(method: string, params: unknown, notification = false): Promise<any> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (this.env.SKILLAR_MCP_TOKEN) headers.authorization = `Bearer ${this.env.SKILLAR_MCP_TOKEN}`;
    if (this.session) headers["mcp-session-id"] = this.session;
    const body = notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: this.id++, method, params };
    const res = await fetch(this.env.SKILLAR_MCP_URL, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`MCP ${method} HTTP ${res.status}`);
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    const raw = await res.text();
    if (notification) return undefined;
    const payload = res.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean).at(-1) ?? ""
      : raw;
    const message = JSON.parse(payload);
    if (message.error) throw new Error(`MCP ${method}: ${message.error.message ?? "error"}`);
    return message.result;
  }

  async open(): Promise<void> {
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "iyen-invoked", version: "0.1.0" } });
    await this.rpc("notifications/initialized", {}, true);
  }
  async tools(): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    const result = await this.rpc("tools/list", {});
    return Array.isArray(result?.tools) ? result.tools : [];
  }
  call(name: string, args: unknown): Promise<any> { return this.rpc("tools/call", { name, arguments: args }); }
  async read(uri: string): Promise<string> {
    const result = await this.rpc("resources/read", { uri });
    const text = Array.isArray(result?.contents) ? result.contents.map((c: any) => typeof c?.text === "string" ? c.text : "").join("") : "";
    if (!text) throw new Error(`Skill ${uri} has no readable body`);
    return text;
  }
}

const resultText = (result: any): string =>
  Array.isArray(result?.content) ? result.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n") : "";

function firstSkillUri(result: any): string {
  const link = Array.isArray(result?.content) ? result.content.find((c: any) => c?.type === "resource_link" && typeof c.uri === "string") : undefined;
  if (link) return link.uri;
  const structured = result?.structuredContent?.skills?.[0]?.uri ?? result?.structuredContent?.results?.[0]?.uri;
  if (typeof structured === "string") return structured;
  const found = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/i.exec(resultText(result));
  if (!found) throw new Error("search_skills returned no skill URI");
  return found[0];
}

async function pinSkill(mcp: Mcp, request: CreateRun): Promise<Skill> {
  const uri = firstSkillUri(await mcp.call("search_skills", { query: clip(request.brief, 500) }));
  const text = await mcp.read(uri);
  return { uri, digest: await sha256(text), text };
}

async function callModel(env: Env, messages: Message[], tools: { name: string; description?: string; parameters?: unknown }[]): Promise<Message> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.MODEL_API_KEY) headers.authorization = `Bearer ${env.MODEL_API_KEY}`;
  const res = await fetch(env.MODEL_URL, { method: "POST", headers, body: JSON.stringify({
    model: env.MODEL_NAME, messages,
    tools: tools.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? { type: "object" } } })),
  }) });
  if (!res.ok) throw new Error(`Model HTTP ${res.status}`);
  const message = ((await res.json()) as any)?.choices?.[0]?.message;
  if (!message || message.role !== "assistant") throw new Error("Model returned no assistant message");
  return message;
}

export async function runStep(io: StepIO, verifySkill: boolean): Promise<StepOutcome> {
  const mcp = new Mcp(io.env);
  await mcp.open();
  if (!io.skill) return { kind: "pinned", skill: await pinSkill(mcp, io.request) };
  if (verifySkill) {
    let digest: string | null = null;
    try { digest = await sha256(await mcp.read(io.skill.uri)); } catch { digest = null; }
    if (digest !== io.skill.digest) return { kind: "blocked", reason: `Pinned skill ${io.skill.uri} is ${digest ? "changed" : "unreadable"} on resume; not continuing with a different version` };
  }
  const server = new Set(io.env.ALLOWED_TOOLS.split(",").map(name => name.trim()).filter(Boolean));
  const usable = (await mcp.tools()).filter(tool => !BUILTIN_NAMES.has(tool.name) && server.has(tool.name) && io.request.allowed_tools.includes(tool.name));
  const allowed = new Set(usable.map(tool => tool.name));
  const system: Message = { role: "system", content: `You are an invoked Iyen lane. Follow the pinned skill and the brief. Use report_milestone for verified progress, ask_lead when you need a decision, and finish with evidence references once the done conditions hold.\n\n# Skill ${io.skill.uri}\n${io.skill.text}` };
  const brief: Message = { role: "user", content: `${io.request.brief}\n\n# Done conditions\n${io.request.done_conditions.map(c => `- ${c}`).join("\n")}` };
  const message = await callModel(io.env, [system, brief, ...io.transcript],
    [...BUILTINS, ...usable.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema }))]);
  const call = message.tool_calls?.[0];
  io.append({ role: "assistant", content: message.content ?? null, ...(call ? { tool_calls: [call] } : {}) });
  if (!call) return { kind: "blocked", reason: "Model ended its turn without finish or ask_lead" };
  const reply = (content: string) => io.append({ role: "tool", tool_call_id: call.id, content });
  let args: any;
  try { args = JSON.parse(call.function.arguments || "{}"); } catch { args = undefined; }
  if (!args || typeof args !== "object" || Array.isArray(args)) { reply("error: arguments must be a JSON object"); return { kind: "continue" }; }
  const name = call.function.name;
  if (name === "report_milestone") {
    const summary = summaryOf(args.summary);
    if (!summary) { reply("error: summary required"); return { kind: "continue" }; }
    io.event("milestone", summary, refsOf(args.evidence_refs));
    reply("recorded");
    return { kind: "continue" };
  }
  if (name === "ask_lead") {
    const question = summaryOf(args.question);
    if (!question) { reply("error: question required"); return { kind: "continue" }; }
    io.event("question", question);
    reply("asked; the run waits for the lead");
    return { kind: "waiting" };
  }
  if (name === "finish") {
    const summary = summaryOf(args.summary);
    if (!summary) { reply("error: summary required"); return { kind: "continue" }; }
    return { kind: "done", summary, refs: refsOf(args.evidence_refs) };
  }
  if (!allowed.has(name)) { reply(`error: tool ${name} is not allowed for this run`); return { kind: "continue" }; }
  io.begin(name);
  const result = await mcp.call(name, args);
  io.finish();
  if (io.cancelled()) return { kind: "cancelled" };
  reply(clip(resultText(result) || JSON.stringify(result ?? null), 16 * 1024));
  return { kind: "continue" };
}
