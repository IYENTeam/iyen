import { join } from "node:path";
import type { IngressConfig } from "../config.ts";
import { parseThreadRef } from "../messenger/ingress-core.ts";
import { fetchHttp } from "../messenger/http.ts";
import { Slack } from "../messenger/slack.ts";
import { realClock } from "../run.ts";
import { Mailbox } from "../mailbox.ts";
import type { PiContext } from "./types.ts";
import { isolatedTextStats } from "./guest-sandbox.ts";

export const slackWorkRole = (source: IngressConfig, event: any) => {
  if (source.owners.includes(event.user) && event.authority !== "guest" && event.authority !== "bot") return "global-owner";
  const policy = source.slackWork, metadata = event.metadata;
  const ref = typeof event.thread === "string" && parseThreadRef(event.thread);
  if (!policy || event.authority === "bot" || !/^[UW][A-Z0-9]+$/.test(event.user) || !ref || ref.platform !== "slack" ||
      metadata?.platform !== "slack" || metadata.channel !== ref.channel ||
      typeof metadata.messageId !== "string" || !/^\d+\.\d+$/.test(metadata.messageId) || event.id !== `slack:${ref.channel}:${metadata.messageId}`) return "conversation";
  const channel = (ref.channel.startsWith("C") && metadata.slackChannelType === "channel") ||
    (ref.channel.startsWith("G") && metadata.slackChannelType === "group");
  if (channel && policy.channelOwnerUserIds?.[ref.channel]?.includes(event.user)) return "channel-owner";
  if (channel && policy.guestWork?.includes(ref.channel)) return "guest-work";
  if (policy.scopedReviewUserIds?.includes(event.user) && (channel || (ref.channel.startsWith("D") && metadata.slackChannelType === "im"))) return "scoped-review";
  return "conversation";
};

const decisions = new WeakMap<PiContext, Mailbox>();
const results = new WeakMap<PiContext, Mailbox>();
const box = (ctx: PiContext, boxes: WeakMap<PiContext, Mailbox>, name: string) => {
  let value = boxes.get(ctx);
  if (!value) { value = new Mailbox(join(ctx.cfg.common.stateDir, "pi", "slack-work"), name); boxes.set(ctx, value); }
  return value;
};

const ownerDecision = new Set(["paid-api", "paid-model", "private-read", "private-disclose", "send-as-owner"]);
const ownerOnly = new Set(["personal-account", "delete"]);
const reviewOnly = new Set(["pr-read", "pr-test", "pr-comment", "short-review", "short-edit"]);

// The destination is not taken from the request. There is no cross-thread send grant.
export const mayPostSlackWorkResult = (source: IngressConfig, event: any, destination: string) => {
  const role = slackWorkRole(source, event);
  return destination === event.thread && (role === "guest-work" || role === "channel-owner" || role === "scoped-review");
};

const postBotResult = async (destination: string, text: string) => {
  const ref = parseThreadRef(destination), token = process.env.DORI_SLACK_TOKEN;
  if (ref?.platform !== "slack" || !token?.startsWith("xoxb-")) throw new Error("Slack work results require an app bot identity");
  // The root came from the authenticated event, not from the command. Bot
  // tokens cannot reliably call conversations.replies in channel threads.
  await new Slack(fetchHttp, realClock, { token }).call("chat.postMessage", { channel: ref.channel, thread_ts: ref.root, text });
};

export const recordSlackWorkDecision = (ctx: PiContext, source: IngressConfig, event: any, id: string, reason: string) => {
  // No executable arguments are stored in the decision ledger.
  box(ctx, decisions, "owner-decisions").put({ id, target: "waiting_owner", text: `decision:${reason}`, thread: event.thread,
    source: source.id, sourceMessageId: event.id, metadata: { requestedBy: event.user }, state: "sent", at: new Date().toISOString() });
  return { accepted: true, operationId: id, state: "waiting_owner" };
};

export const handleRestrictedSlackText = async (ctx: PiContext, source: IngressConfig, event: any, id: string,
  post = postBotResult) => {
  const role = slackWorkRole(source, event);
  const refused = { accepted: false, operationId: id, state: "refused" };
  if (role === "conversation" || role === "global-owner" || event.metadata?.kind === "ambient" || event.interaction !== undefined) return refused;
  const command = /^(?:<@[UW][A-Z0-9]+>[ \t]+)?iyen work ([a-z-]+)(?:[ \t]+([\s\S]+))?$/.exec(event.text.trim());
  if (!command) return refused;
  const verb = command[1]!, input = command[2];
  if ((role === "guest-work" || role === "channel-owner") && (ownerDecision.has(verb) || (role === "channel-owner" && ownerOnly.has(verb)))) {
    return recordSlackWorkDecision(ctx, source, event, id, verb);
  }
  if (role === "scoped-review" && reviewOnly.has(verb)) return { ...refused, state: "executor-unavailable" };
  if ((role !== "guest-work" && role !== "channel-owner") || verb !== "text-stats" || !input || input.length > 16_384) return refused;
  if (!mayPostSlackWorkResult(source, event, event.thread)) return refused;
  const text = source.slackWork?.isolatedTextStats
    ? await isolatedTextStats(input)
    : `Text statistics: ${input.match(/\S+/gu)?.length ?? 0} words; ${Array.from(input).length} characters.`;
  if (text === undefined) return { ...refused, state: "executor-unavailable" };
  const out = box(ctx, results, "results");
  const row = out.put({ id, target: event.thread, text, state: "queued", at: new Date().toISOString() });
  if (row.state === "queued") await out.deliver(id, async stored => {
    if (!mayPostSlackWorkResult(source, event, stored.target)) throw new Error("Slack work destination is not authorized");
    await post(stored.target, stored.text);
    return {};
  });
  return { accepted: true, operationId: id, state: out.get(id)!.state };
};
