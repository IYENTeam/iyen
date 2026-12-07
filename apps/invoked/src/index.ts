import { handle } from "./ingress.ts";
import type { Env } from "./runner.ts";

export { RunStore } from "./run-store.ts";
export default { fetch: (req: Request, env: Env) => handle(req, env) } satisfies ExportedHandler<Env>;
