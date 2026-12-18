/**
 * Pure browser-safe Zod v4 strict schemas and typed action references for `rin.now` / `rin.overview`
 * and Rin's optional Continuity consumer adapter.
 *
 * Zero compile-time dependency on `@niwa-labs/niwa-continuity`: Rin defines only the public wire contract
 * shapes it reads and validates at runtime.
 */

import { NotSent, actionRef } from "@niwa-labs/niwa/core";
import { z } from "zod";

const O = z.strictObject;
const E = z.enum;
const B = z.boolean();
const N = z.int().nonnegative();
const R = z.int().positive();
const T = N;
const I = z.string().min(1).max(256);
const Cursor = z.string().min(1).max(2048);
const H = z.string().regex(/^[a-f0-9]{64}$/);
const S = z.string().trim().min(1).max(1000);
const Short = z.string().trim().min(1).max(240);
const Ids = z.array(I).max(64);
const Refs = z.array(I).min(1).max(64);

const page = <A extends z.ZodType>(item: A) =>
  O({
    items: z.array(item).max(50),
    nextCursor: Cursor.nullable(),
    at: N,
  });

export const ContinuityFaultCode = E([
  "FORBIDDEN",
  "NOT_FOUND",
  "SCOPE",
  "INVALID",
  "REVISION",
  "CURSOR_STALE",
  "BUSY",
  "UNAVAILABLE",
  "IDEMPOTENCY",
  "STALE",
  "DEPENDENCY",
  "PROTECTED",
  "LIMIT",
  "UNKNOWN_DELIVERY",
]);
export type ContinuityFaultCode = z.output<typeof ContinuityFaultCode>;

export const ContinuityFault = O({
  code: ContinuityFaultCode,
  retryable: B,
  currentRev: R.optional(),
  ids: Ids.optional(),
  message: Short,
});
export type ContinuityFault = z.output<typeof ContinuityFault>;

/** Structured call error carrying Section 9 `Fault` details and wire-visible fault code. */
export class RinFaultError extends NotSent {
  override readonly name: string;
  override readonly code: ContinuityFaultCode;
  readonly details: ContinuityFault;

  constructor(
    code: ContinuityFaultCode,
    message: string,
    opts?: { readonly retryable?: boolean; readonly currentRev?: number; readonly ids?: string[] },
  ) {
    const trimmed = message.trim().slice(0, 240) || code;
    super(`${code}: ${trimmed}`);
    this.name = code;
    this.code = code;
    this.details = ContinuityFault.parse({
      code,
      retryable: opts?.retryable ?? false,
      ...(opts?.currentRev === undefined ? {} : { currentRev: opts.currentRev }),
      ...(opts?.ids === undefined ? {} : { ids: opts.ids }),
      message: trimmed,
    });
  }
}

export const ContinuityLine = O({ text: S, refs: Refs });
export type ContinuityLine = z.output<typeof ContinuityLine>;

export const ContinuityWsState = E(["provisional", "active", "waiting", "done", "archived"]);
export type ContinuityWsState = z.output<typeof ContinuityWsState>;

export const ContinuityWs = O({
  id: I,
  scope: I,
  title: Short,
  goal: S,
  state: ContinuityWsState,
  rev: R,
  changedAt: T,
  delta: ContinuityLine.nullable(),
  openLoops: N,
  sessionCount: N,
  disputed: B,
});
export type ContinuityWs = z.output<typeof ContinuityWs>;

export const ContinuityDetector = E(["return", "contradiction", "promise", "unverified", "overlap"]);
export type ContinuityDetector = z.output<typeof ContinuityDetector>;

export const ContinuitySignalState = E(["visible", "snoozed", "closed", "cleared"]);
export type ContinuitySignalState = z.output<typeof ContinuitySignalState>;

export const ContinuitySignal = O({
  id: I,
  rev: R,
  stream: I,
  detector: ContinuityDetector,
  title: Short,
  why: S,
  refs: Refs,
  trigger: I.nullable(),
  state: ContinuitySignalState,
  until: T.nullable(),
  changedAt: T,
});
export type ContinuitySignal = z.output<typeof ContinuitySignal>;

export const ContinuityRunState = E([
  "queued",
  "light",
  "rem",
  "deep",
  "review",
  "applying",
  "complete",
  "failed",
  "cancelled",
]);
export type ContinuityRunState = z.output<typeof ContinuityRunState>;

export const ContinuityRun = O({
  id: I,
  scope: I,
  rev: R,
  state: ContinuityRunState,
  fromSeq: N,
  throughSeq: N,
  memorySeq: N,
  startedAt: T,
  updatedAt: T,
  digest: H.nullable(),
  canApply: B,
  reason: Short.nullable(),
  counts: O({
    input: N,
    deferred: N,
    staged: N,
    blocked: N,
    stale: N,
    applied: N,
    rejected: N,
    applying: N,
  }),
});
export type ContinuityRun = z.output<typeof ContinuityRun>;

export const ContinuityChange = O({
  id: I,
  seq: N,
  stream: I.nullable(),
  at: T,
  text: Short,
  refs: Ids,
  kind: E(["decision", "evidence", "condition", "correction", "memory", "status"]),
});
export type ContinuityChange = z.output<typeof ContinuityChange>;

export const ContinuityHealth = O({
  status: E(["ok", "syncing", "limited", "offline"]),
  lastScan: T.nullable(),
  pending: N,
  delayed: N,
  unreadable: N,
  reason: Short.nullable(),
});
export type ContinuityHealth = z.output<typeof ContinuityHealth>;

export const ContinuityBoard = O({
  v: z.literal(1),
  at: N,
  asOf: T,
  since: N,
  attention: page(ContinuitySignal),
  streams: page(ContinuityWs),
  changes: page(ContinuityChange),
  dreams: page(ContinuityRun),
  health: ContinuityHealth,
});
export type ContinuityBoard = z.output<typeof ContinuityBoard>;

export const PersonalItem = O({
  kind: E(["attention", "case", "commitment", "workstream"]),
  id: I,
  text: Short,
  signalId: I.nullable(),
  at: T,
});
export type PersonalItem = z.output<typeof PersonalItem>;

export const Personal = O({
  asOf: T,
  brief: Short.nullable(),
  items: z.array(PersonalItem).max(10),
});
export type Personal = z.output<typeof Personal>;

export const Now = z.discriminatedUnion("availability", [
  O({ availability: z.literal("ready"), personal: Personal, board: ContinuityBoard }),
  O({ availability: z.literal("personal-only"), personal: Personal, board: z.null(), reason: Short }),
]);
export type Now = z.output<typeof Now>;

export const NowIn = O({
  scope: I.optional(),
  since: N.optional(),
  limit: R.max(10).default(5),
});
export type NowIn = z.output<typeof NowIn>;

export const rinNow = actionRef("rin.now", {
  description:
    "Read Rin's deterministic personal overview combined with Continuity's operational board when available (owner only).",
  input: NowIn,
  output: Now,
});

export const rinOverview = actionRef("rin.overview", {
  description:
    "Alias of rin.now: read Rin's deterministic personal overview combined with Continuity's operational board when available (owner only).",
  input: NowIn,
  output: Now,
});

// ---- Continuity journal envelopes (metadata-only, Section 8) ------------------------------------------------

const ContinuityEventEnvelopeBase = {
  v: z.literal(1),
  eventId: I,
  scopeId: I,
  entityId: I,
  rev: R,
  at: T,
  correlationId: I,
  causationId: I.nullable(),
  origin: z.literal("continuity"),
};

export const ContinuitySignalChangedEnvelope = O({
  ...ContinuityEventEnvelopeBase,
  data: O({
    streamId: I,
    detector: ContinuityDetector,
    state: ContinuitySignalState,
  }),
});
export type ContinuitySignalChangedEnvelope = z.output<typeof ContinuitySignalChangedEnvelope>;

export const ContinuityViewSection = E(["attention", "streams", "changes", "dreams", "health"]);
export type ContinuityViewSection = z.output<typeof ContinuityViewSection>;

export const ContinuityViewChangedEnvelope = O({
  ...ContinuityEventEnvelopeBase,
  data: O({
    sections: z.array(ContinuityViewSection).max(5),
    streamId: I.nullable(),
  }),
});
export type ContinuityViewChangedEnvelope = z.output<typeof ContinuityViewChangedEnvelope>;

// ---- Occasion key mapping (`continuity/<scopeId>/<signalId>`) ----------------------------------------------

export const CONTINUITY_KEY_PREFIX = "continuity/";

const SAFE_SEGMENT_RE = /^[a-z0-9:._-]+$/;
const OCCASION_KEY_MAX = 128;

/** Whether a Rin occasion key belongs to the Continuity consumer adapter. */
export function isContinuityKey(key: string): boolean {
  return key.startsWith(CONTINUITY_KEY_PREFIX);
}

/** Sanitize a key segment to satisfy Rin's OccasionKey regex while avoiding `/` collisions. */
function sanitizeSegment(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9:._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "x" : cleaned;
}

/** Deterministic FNV-1a 32-bit hex tag for safely bounding oversized occasion keys without node:crypto. */
function shortTag(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Canonical Rin occasion key for a Continuity signal: `continuity/<scopeId>/<signalId>`.
 * Preserves exact segments whenever they already fit Rin's OccasionKey grammar (<= 128 chars).
 */
export function continuityOccasionKey(scopeId: string, signalId: string): string {
  const scopePart = SAFE_SEGMENT_RE.test(scopeId) ? scopeId : sanitizeSegment(scopeId);
  const signalPart = SAFE_SEGMENT_RE.test(signalId) ? signalId : sanitizeSegment(signalId);
  const direct = `${CONTINUITY_KEY_PREFIX}${scopePart}/${signalPart}`;
  if (direct.length <= OCCASION_KEY_MAX) return direct;
  const tag = shortTag(`${scopeId}\0${signalId}`);
  const budget = OCCASION_KEY_MAX - CONTINUITY_KEY_PREFIX.length - 1 - tag.length - 1;
  const scopeMax = Math.max(1, Math.min(scopePart.length, Math.floor(budget / 2)));
  const signalMax = Math.max(1, budget - scopeMax);
  return `${CONTINUITY_KEY_PREFIX}${scopePart.slice(0, scopeMax)}/${signalPart.slice(0, signalMax)}-${tag}`;
}

/** Parse `{ scopeId, signalId }` from a `continuity/<scopeId>/<signalId>` occasion key. */
export function parseContinuityOccasionKey(key: string): { readonly scopeId: string; readonly signalId: string } | undefined {
  if (!isContinuityKey(key)) return undefined;
  const rest = key.slice(CONTINUITY_KEY_PREFIX.length);
  const sep = rest.lastIndexOf("/");
  if (sep <= 0 || sep === rest.length - 1) return undefined;
  return { scopeId: rest.slice(0, sep), signalId: rest.slice(sep + 1) };
}
