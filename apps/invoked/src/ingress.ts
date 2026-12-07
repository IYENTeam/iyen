import { parseCreate, sha256 } from "./protocol.ts";
import type { Reply } from "./run-store.ts";
import type { Env } from "./runner.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const reply = (r: Reply) => json(r.body, r.status);

export async function leadOf(req: Request, env: Env): Promise<string | null> {
  const match = /^Bearer (\S{16,512})$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return null;
  let tokens: Record<string, unknown>;
  try { tokens = JSON.parse(env.LEAD_TOKENS); } catch { return null; }
  const lead = tokens[await sha256(match[1]!)];
  return typeof lead === "string" && lead ? lead : null;
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const lead = await leadOf(req, env);
  if (!lead) return json({ error: "unauthorized" }, 401);
  const url = new URL(req.url);
  if (url.pathname === "/runs") {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    let body;
    try { body = parseCreate(await req.json()); } catch (error) { return json({ error: error instanceof Error ? error.message : "invalid request" }, 400); }
    // The (lead, launch_id) pair names the object, so a retried create reaches the same run.
    return reply(await env.RUNS.get(env.RUNS.idFromName(`${lead}\n${body.launch_id}`)).create(lead, body));
  }
  const route = /^\/runs\/([0-9a-f]{64})(\/cancel)?$/.exec(url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  let id: DurableObjectId;
  try { id = env.RUNS.idFromString(route[1]!); } catch { return json({ error: "run not found" }, 404); }
  const stub = env.RUNS.get(id);
  if (route[2]) return req.method === "POST" ? reply(await stub.cancel(lead)) : json({ error: "method not allowed" }, 405);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const after = Number(url.searchParams.get("after_seq") ?? "0");
  if (!Number.isSafeInteger(after) || after < 0) return json({ error: "after_seq must be a nonnegative integer" }, 400);
  return reply(await stub.read(lead, after));
}
