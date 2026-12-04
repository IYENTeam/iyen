import { isDeepStrictEqual } from "node:util";
import type { PiTarget } from "./types.ts";

/** Authorize a host observation against the controller's saved capability. */
export function savedServiceBinding(store: any, target: PiTarget, attachment: string, observed: unknown) {
  if (!store || typeof store.serviceId !== "string" || !store.bindings || !observed) return;
  for (const entry of Object.values(store.bindings) as any[]) {
    const binding = entry?.binding;
    if (!entry?.pending && !entry?.revoked && binding?.serviceId === store.serviceId && binding.attachment === attachment &&
        typeof binding.token === "string" && binding.token && isDeepStrictEqual(entry.target, target) && isDeepStrictEqual(binding, observed)) return binding;
  }
}
