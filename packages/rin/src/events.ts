/**
 * Optional live-event bridge for Rin.
 *
 * Rin has no compile-time dependency on Continuity, watch, triage or swarm. These record types
 * are resolved dynamically at runtime and every payload is validated through independent Zod
 * schemas; absent, malformed or failing optional plugins leave Rin's existing flows untouched.
 */

import { record } from "@niwa-labs/niwa/core";
import type { HandlerContext } from "@niwa-labs/niwa/core";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { z } from "zod";

/** How Rin delivers optional-plugin events and continuity signals. */
export type ProactiveDeliveryMode = "off" | "next-contact" | "now";
/** Public option shape: booleans stay backwards compatible (`true` is opt-in proactive delivery). */
export type ProactiveDeliveryPolicy = boolean | "off" | "next-contact" | "now" | "proactive";

/** Normalize the configured policy: the spam-free `"next-contact"` mode is the default. */
export function normalizeProactiveDelivery(value: ProactiveDeliveryPolicy | undefined): ProactiveDeliveryMode {
  if (value === undefined) return "next-contact";
  if (value === true || value === "now" || value === "proactive") return "now";
  if (value === false || value === "off") return "off";
  return "next-contact";
}

const OPTIONAL_EVENT_PREFIXES = ["continuity/", "continuity-ws:", "anomaly:", "watch:", "triage:", "swarm:"] as const;

/** Whether an occasion key was opened by an optional plugin event rather than `rin.notice`. */
export function isOptionalEventKey(key: string): boolean {
  return OPTIONAL_EVENT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

// Structural child identifiers only: never match generic words in free text (e.g. "nested menus").
const CHILD_IDENTIFIER_RE = /(?:^|[^a-z0-9])(?:sub-?\d+|sub-?agent|child[\s_-]?session)(?:$|[^a-z0-9])/i;

/** Whether an identifier (session subject, workstream id, stream id) names a nested child agent. */
export function isChildIdentifier(value: string): boolean {
  return CHILD_IDENTIFIER_RE.test(value);
}

/** Whether a watch/triage subject names a nested subagent or child session. */
export function isChildSubject(subject: string): boolean {
  return isChildIdentifier(subject);
}

const SAFE_SEGMENT_RE = /^[a-z0-9:._-]+$/;

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "x" : cleaned;
}

function shortTag(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Build a bounded OccasionKey from a source prefix and opaque event identifiers. */
export function eventOccasionKey(prefix: string, ...parts: readonly string[]): string {
  const safePrefix = sanitizeSegment(prefix);
  const safeParts = parts.map((part) => (SAFE_SEGMENT_RE.test(part.toLowerCase()) ? part.toLowerCase() : sanitizeSegment(part)));
  const direct = `${safePrefix}:${safeParts.join("/")}`;
  if (direct.length <= 128) return direct;
  const tag = shortTag(`${safePrefix}\0${parts.join("\0")}`);
  const budget = 128 - safePrefix.length - 1 - 1 - tag.length;
  return `${safePrefix}:${direct.slice(safePrefix.length + 1, safePrefix.length + 1 + Math.max(1, budget))}-${tag}`;
}

const MAX_EVENT_TEXT = 2000;

export function boundEventText(text: string): string {
  const cleaned = text.replace(/\r\n/g, "\n").trim();
  if (cleaned.length <= MAX_EVENT_TEXT) return cleaned.length === 0 ? "(event)" : cleaned;
  return `${cleaned.slice(0, MAX_EVENT_TEXT - 1).trimEnd()}…`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// ---- Dynamic optional-plugin schemas (Zod; zero imports from the optional packages) --------------------------

const WatchStuckData = z.object({
  subject: z.string().min(1).max(512),
  since: z.number().int().nonnegative(),
  last: z.number().int().nonnegative(),
  kind: z.enum(["silent", "looping", "shielded-cancel"]),
});

const WatchRecoveredData = z.object({
  subject: z.string().min(1).max(512),
  since: z.number().int().nonnegative(),
  kind: z.enum(["silent", "looping", "shielded-cancel"]),
});

const TriageVerdictData = z.object({
  category: z.string().min(1).max(64),
  confidence: z.string().min(1).max(24).optional(),
  summary: z.string().min(1).max(1600),
  recommendedAction: z.string().min(1).max(64).optional(),
  evidence: z.array(z.string().max(400)).max(16).optional(),
  suggestedFix: z.string().max(800).optional(),
});

const TriageReportedData = z.object({
  id: z.string().min(1).max(128),
  subject: z.string().min(1).max(512),
  trigger: z.string().max(64).optional(),
  tier: z.string().max(32).optional(),
  verdict: TriageVerdictData,
  durationMs: z.number().int().nonnegative().optional(),
  at: z.number().int().nonnegative().optional(),
});

const SwarmState = z.enum(["creating", "running", "paused", "draining", "completed", "closing", "cancelled", "failed"]);
const SwarmNodeState = z.enum([
  "draft",
  "ready",
  "claimed",
  "running",
  "submitted",
  "accepted",
  "blocked",
  "rejected",
  "superseded",
  "dropped",
]);
const SwarmIncidentKind = z.enum(["unaddressed-result", "unread-coordinator", "unanswered-mention", "circular-wait"]);
const SwarmIncidentState = z.enum(["opened", "pinged", "escalated", "resolved"]);
const SwarmDecisionState = z.enum(["open", "answered", "cancelled", "expired"]);

const SwarmBase = {
  v: z.literal(1).optional(),
  mission: z.string().min(1).max(128),
  rev: z.number().int().nonnegative(),
  at: z.number().int().nonnegative().optional(),
  actorId: z.string().max(128).optional(),
  commandId: z.string().max(128).optional(),
  epoch: z.number().int().positive().optional(),
};

const SwarmStateChangedData = z.object({
  ...SwarmBase,
  from: SwarmState,
  to: SwarmState,
  reason: z.string().max(500).optional(),
});

const SwarmClosedData = z.object({
  ...SwarmBase,
  outcome: z.enum(["completed", "cancelled", "failed"]),
  receiptRef: z.string().max(256).optional(),
  retainedAssets: z.array(z.string()).optional(),
});

const SwarmNodeChangedData = z.object({
  ...SwarmBase,
  node: z.string().min(1).max(128),
  nodeRev: z.number().int().nonnegative().optional(),
  state: SwarmNodeState,
  member: z.string().max(64).optional(),
  op: z.string().max(256).optional(),
});

const SwarmIncidentChangedData = z.object({
  ...SwarmBase,
  key: z.string().min(1).max(256),
  kind: SwarmIncidentKind,
  state: SwarmIncidentState,
  refs: z.array(z.string()).optional(),
});

const SwarmDecisionChangedData = z.object({
  ...SwarmBase,
  id: z.string().min(1).max(128),
  request: z.string().max(128).optional(),
  state: SwarmDecisionState,
});

const SwarmRollupData = z.object({
  ...SwarmBase,
  anchor: z.string().max(128).optional(),
  rootId: z.string().max(128).optional(),
  rootLabel: z.string().max(160).optional(),
  title: z.string().max(160).optional(),
  goal: z.string().max(1000).optional(),
  attentionCount: z.number().int().nonnegative().optional(),
  parentRef: z.string().max(256).optional(),
  summaryRef: z.string().max(256).optional(),
  evidenceRefs: z.array(z.string()).optional(),
  state: SwarmState,
});

// ---- Bridge -------------------------------------------------------------------------------------------------

type NoticeStatus = "opened" | "repeated" | "ended" | "none";
interface NoticeInput {
  readonly key: string;
  readonly kind: string;
  readonly text: string;
  readonly ends?: boolean;
}
interface NoticeResult {
  readonly occasion?: string;
  readonly status: NoticeStatus;
  readonly duplicate?: boolean;
}

export interface OptionalEventBridgeDeps {
  readonly noticeFromHandler: (
    ctx: HandlerContext,
    input: NoticeInput,
    from: TurnAuthor,
    seed: string,
  ) => Promise<NoticeResult>;
  readonly recordNoteFromHandler: (ctx: HandlerContext, occasion: string) => Promise<void>;
  readonly queueHeldFromHandler: (ctx: HandlerContext, occasion: string, text: string) => Promise<void>;
  readonly deliveryMode: () => ProactiveDeliveryMode;
}

export function installOptionalEventBridge(api: PluginApi, deps: OptionalEventBridgeDeps): void {
  const onDynamic = (
    typeName: string,
    id: string,
    handler: (raw: unknown, ctx: HandlerContext) => Promise<void>,
  ): void => {
    try {
      const type = api.recordType(typeName) ?? record(typeName, z.unknown());
      api.on(type, { id }, async (rawData, ctx) => {
        try {
          await handler(rawData, ctx);
        } catch {
          // Optional plugins failing or malformed records must never stall or break Rin.
        }
      });
    } catch {
      // The host could not subscribe to this optional record type; Rin remains unchanged.
    }
  };

  const deliver = async (
    ctx: HandlerContext,
    input: NoticeInput,
    from: TurnAuthor,
    seed: string,
  ): Promise<void> => {
    const result = await deps.noticeFromHandler(ctx, input, from, seed);
    if (result.duplicate === true || input.ends === true) return;
    if ((result.status !== "opened" && result.status !== "repeated") || result.occasion === undefined) return;
    const mode = deps.deliveryMode();
    if (mode === "next-contact") {
      await deps.queueHeldFromHandler(ctx, result.occasion, input.text);
    } else if (mode === "off" && result.status === "opened") {
      await deps.recordNoteFromHandler(ctx, result.occasion);
    }
  };

  // ---- watch: stuck / recovered ---------------------------------------------------------------------------
  onDynamic("watch.stuck", "optional-watch-stuck", async (raw, ctx) => {
    const parsed = WatchStuckData.safeParse(raw);
    if (!parsed.success) return;
    const { subject, kind, since, last } = parsed.data;
    if (isChildSubject(subject)) return;
    const text = boundEventText(
      `Watch anomaly (${kind}): ${subject} is stuck since ${iso(since)}; last activity at ${iso(last)}.`,
    );
    await deliver(
      ctx,
      { key: eventOccasionKey("anomaly", subject), kind: "anomaly", text },
      { kind: "niwa", by: "watch" },
      `watch:stuck:${subject}:${kind}:${String(since)}`,
    );
  });

  onDynamic("watch.recovered", "optional-watch-recovered", async (raw, ctx) => {
    const parsed = WatchRecoveredData.safeParse(raw);
    if (!parsed.success) return;
    const { subject, kind, since } = parsed.data;
    if (isChildSubject(subject)) return;
    const text = boundEventText(`Watch anomaly cleared: ${subject} recovered (${kind}).`);
    await deliver(
      ctx,
      { key: eventOccasionKey("anomaly", subject), kind: "anomaly", text, ends: true },
      { kind: "niwa", by: "watch" },
      `watch:recovered:${subject}:${kind}:${String(since)}`,
    );
  });

  // ---- triage: reported diagnosis -------------------------------------------------------------------------
  onDynamic("triage.reported", "optional-triage-reported", async (raw, ctx) => {
    const parsed = TriageReportedData.safeParse(raw);
    if (!parsed.success) return;
    const report = parsed.data;
    if (isChildSubject(report.subject)) return;
    const key = eventOccasionKey("anomaly", report.subject);
    if (report.verdict.category === "recovered") {
      await deliver(
        ctx,
        {
          key,
          kind: "anomaly",
          text: boundEventText(`Triage: ${report.subject} recovered.`),
          ends: true,
        },
        { kind: "niwa", by: "triage" },
        `triage:recovered:${report.id}`,
      );
      return;
    }
    const confidence = report.verdict.confidence === undefined ? "" : `, ${report.verdict.confidence}`;
    const next =
      report.verdict.recommendedAction === undefined ? "" : ` Next: ${report.verdict.recommendedAction}.`;
    const text = boundEventText(
      `Triage (${report.verdict.category}${confidence}): ${report.verdict.summary}${next}`,
    );
    await deliver(
      ctx,
      { key, kind: "anomaly", text },
      { kind: "niwa", by: "triage" },
      `triage:reported:${report.id}`,
    );
  });

  // ---- swarm: completion / failure / attention / decisions ------------------------------------------------
  onDynamic("swarm.state-changed", "optional-swarm-state", async (raw, ctx) => {
    const parsed = SwarmStateChangedData.safeParse(raw);
    if (!parsed.success) return;
    const { mission, rev, to, reason } = parsed.data;
    if (to !== "completed" && to !== "failed" && to !== "cancelled") return;
    const verb = to === "completed" ? "completed" : to === "failed" ? "failed" : "was cancelled";
    const suffix = reason === undefined || reason.trim() === "" ? "." : `: ${reason.trim()}`;
    await deliver(
      ctx,
      {
        key: eventOccasionKey("swarm", mission),
        kind: "swarm",
        text: boundEventText(`Swarm mission ${mission} ${verb}${suffix}`),
      },
      { kind: "niwa", by: "swarm" },
      `swarm:state:${mission}:${String(rev)}:${to}`,
    );
  });

  onDynamic("swarm.closed", "optional-swarm-closed", async (raw, ctx) => {
    const parsed = SwarmClosedData.safeParse(raw);
    if (!parsed.success) return;
    const { mission, rev, outcome } = parsed.data;
    await deliver(
      ctx,
      {
        key: eventOccasionKey("swarm", mission),
        kind: "swarm",
        text: boundEventText(`Swarm mission ${mission} ended: ${outcome}.`),
      },
      { kind: "niwa", by: "swarm" },
      `swarm:closed:${mission}:${String(rev)}:${outcome}`,
    );
  });

  onDynamic("swarm.node-changed", "optional-swarm-node", async (raw, ctx) => {
    const parsed = SwarmNodeChangedData.safeParse(raw);
    if (!parsed.success) return;
    const { mission, rev, node, state, op } = parsed.data;
    const key = eventOccasionKey("swarm", mission, "node", node);
    const seed = `swarm:node:${mission}:${node}:${String(rev)}:${state}`;
    if (state === "blocked" || state === "rejected") {
      const detail = op === undefined || op.trim() === "" ? "" : ` (${op.trim()})`;
      await deliver(
        ctx,
        {
          key,
          kind: "swarm",
          text: boundEventText(`Swarm mission ${mission} node ${node} is ${state}${detail}.`),
        },
        { kind: "niwa", by: "swarm" },
        seed,
      );
      return;
    }
    if (state === "accepted" || state === "superseded" || state === "dropped") {
      await deliver(
        ctx,
        {
          key,
          kind: "swarm",
          text: boundEventText(`Swarm mission ${mission} node ${node} is ${state}.`),
          ends: true,
        },
        { kind: "niwa", by: "swarm" },
        seed,
      );
    }
  });

  onDynamic("swarm.incident-changed", "optional-swarm-incident", async (raw, ctx) => {
    const parsed = SwarmIncidentChangedData.safeParse(raw);
    if (!parsed.success) return;
    const { mission, rev, key: incidentKey, kind, state } = parsed.data;
    const key = eventOccasionKey("swarm", mission, "incident", incidentKey);
    const seed = `swarm:incident:${mission}:${incidentKey}:${String(rev)}:${state}`;
    if (state === "resolved") {
      await deliver(
        ctx,
        {
          key,
          kind: "swarm",
          text: boundEventText(`Swarm mission ${mission} incident ${incidentKey} resolved.`),
          ends: true,
        },
        { kind: "niwa", by: "swarm" },
        seed,
      );
      return;
    }
    await deliver(
      ctx,
      {
        key,
        kind: "swarm",
        text: boundEventText(`Swarm mission ${mission} incident ${incidentKey} is ${state} (${kind}).`),
      },
      { kind: "niwa", by: "swarm" },
      seed,
    );
  });

  onDynamic("swarm.decision-changed", "optional-swarm-decision", async (raw, ctx) => {
    const parsed = SwarmDecisionChangedData.safeParse(raw);
    if (!parsed.success) return;
    const { mission, rev, id, state } = parsed.data;
    const key = eventOccasionKey("swarm", mission, "decision", id);
    const seed = `swarm:decision:${mission}:${id}:${String(rev)}:${state}`;
    if (state === "open") {
      await deliver(
        ctx,
        {
          key,
          kind: "decision",
          text: boundEventText(`Swarm mission ${mission} has a pending decision (${id}).`),
        },
        { kind: "niwa", by: "swarm" },
        seed,
      );
      return;
    }
    await deliver(
      ctx,
      {
        key,
        kind: "decision",
        text: boundEventText(`Swarm mission ${mission} decision ${id} is ${state}.`),
        ends: true,
      },
      { kind: "niwa", by: "swarm" },
      seed,
    );
  });

  onDynamic("swarm.rollup", "optional-swarm-rollup", async (raw, ctx) => {
    const parsed = SwarmRollupData.safeParse(raw);
    if (!parsed.success) return;
    const rollup = parsed.data;
    const title = (rollup.title ?? "").trim();
    const goal = (rollup.goal ?? "").trim();
    if (rollup.state === "completed" || rollup.state === "failed" || rollup.state === "cancelled") {
      await deliver(
        ctx,
        {
          key: eventOccasionKey("swarm", rollup.mission),
          kind: "swarm",
          text: boundEventText(
            `Swarm mission ${rollup.mission} ${rollup.state}${title === "" ? "." : `: ${title}`}`,
          ),
        },
        { kind: "niwa", by: "swarm" },
        `swarm:rollup:${rollup.mission}:${String(rollup.rev)}:${rollup.state}`,
      );
      return;
    }
    const attention = rollup.attentionCount ?? 0;
    if (attention <= 0) return;
    const detail = title !== "" ? ` — ${title}` : goal !== "" ? ` — ${goal}` : "";
    await deliver(
      ctx,
      {
        key: eventOccasionKey("swarm", rollup.mission, "attention"),
        kind: "swarm",
        text: boundEventText(`Swarm mission ${rollup.mission} needs attention: ${String(attention)} open item(s)${detail}`),
      },
      { kind: "niwa", by: "swarm" },
      `swarm:rollup:${rollup.mission}:${String(rollup.rev)}:attention:${String(attention)}`,
    );
  });
}
