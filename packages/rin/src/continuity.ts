/**
 * Optional Continuity consumer adapter and `rin.now` / `rin.overview` handler for Rin.
 *
 * Hard invariants (Specification Section 0 / Amendment 1.1):
 * - ZERO compile-time dependency on `@niwa-labs/niwa-continuity`.
 * - ZERO DDL / Drizzle schema migrations in Rin (uses only existing `rin_*` tables).
 * - Preserves 100% of existing Rin behavior when Continuity is absent, disabled, or failing.
 * - Never escalates caller privileges and never triggers unsolicited turns or pushes by default.
 */

import {
  CORE_TYPES,
  DeniedError,
  UnknownAction,
  action,
  actionName,
  record,
  sliceFieldUtf8,
} from "@niwa-labs/niwa/core";
import type { ActionContext, ActionName, ActionStep, Caller, HandlerContext, JournalReader, RecordType, StoredRecord } from "@niwa-labs/niwa/core";
import type { DrizzleDb, PluginApi } from "@niwa-labs/niwa/plugin";
import {
  CommitmentCancelled,
  CommitmentDelivered,
  CommitmentKept,
  CommitmentMissed,
  commitmentList,
} from "@niwa-labs/niwa-commitments/records";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import { z } from "zod";

import { inQuietHours } from "./attention.ts";
import type { QuietHours } from "./attention.ts";
import { isCaseKey } from "./cases.ts";
import type { CaseRow } from "./db.ts";
import {
  findOpenOccasionByKey,
  getOccasion,
  listAttentionItemsPage,
  listInboxTurnsPage,
  listOpenOccasions,
  writeAttentionDecision,
} from "./db.ts";
import {
  ContinuityBoard,
  ContinuitySignal,
  ContinuitySignalChangedEnvelope,
  ContinuityViewChangedEnvelope,
  RinFaultError,
  continuityOccasionKey,
  isContinuityKey,
  parseContinuityOccasionKey,
  rinNow,
  rinOverview,
} from "./now-contracts.ts";
import type { ContinuityWs, Now, NowIn, Personal, PersonalItem } from "./now-contracts.ts";
import {
  boundEventText,
  eventOccasionKey,
  isChildIdentifier,
  normalizeProactiveDelivery,
} from "./events.ts";
import type { ProactiveDeliveryMode, ProactiveDeliveryPolicy } from "./events.ts";
import {
  AttentionDecided,
  OccasionId,
  RinNowChanged,
} from "./records.ts";

/** Options governing Rin's optional Continuity integration. */
export interface RinContinuityOptions {
  /**
   * Delivery policy for optional plugin events (Continuity signals/workstreams, watch/triage anomalies,
   * swarm attention). Default: `"next-contact"` — queue held for the owner's next contact, with no
   * unsolicited agent turn or push. `"off"`/`false` keeps a private note only; `"now"`/`true` is the
   * explicit opt-in proactive mode (quiet hours and the safety ceiling still apply).
   */
  readonly proactiveDelivery?: ProactiveDeliveryPolicy;
  /** Host-clock timeout budget in ms for reading `continuity.overview` inside `rin.now`/`rin.overview`. Default: 200. */
  readonly overviewTimeoutMs?: number;
  /** Host-clock timeout budget in ms for reading `continuity.overview` inside `rin.briefing`. Default: 200. */
  readonly briefingTimeoutMs?: number;
}

const DEFAULT_OVERVIEW_TIMEOUT_MS = 200;
const DEFAULT_BRIEFING_TIMEOUT_MS = 200;
/** ~700 tokens state budget for Continuity summary in Rin's briefing (Specification Section 4.7). */
const CONTINUITY_BRIEFING_MAX_BYTES = 700 * 4;
const SIGNAL_TEXT_MAX = 2000;
const WORKSTREAM_KEY_PREFIX = "continuity-ws:";
const CONTINUITY_WORKSTREAM_GET_ACTION = actionName("continuity.workstream.get");

/** Core workstream fields verified through `continuity.workstream.get` (ignores detail payload fields). */
const WorkstreamCore = z.object({
  id: z.string().min(1).max(256),
  scope: z.string().min(1).max(256),
  state: z.enum(["provisional", "active", "waiting", "done", "archived"]),
  rev: z.number().int().positive(),
  changedAt: z.number().int().nonnegative(),
});
const SHORT_MAX = 240;

const CONTINUITY_OVERVIEW_ACTION = actionName("continuity.overview");
const CONTINUITY_SIGNAL_GET_ACTION = actionName("continuity.signal.get");

const COMMITMENT_ID_RE = /\bcom-[a-z0-9][a-z0-9_-]{2,63}\b/gi;

/** Record types whose commit updates Rin's deterministic `Personal` projection. */
const PERSONAL_PROJECTION_TYPES = new Set<string>([
  "rin.occasion.opened",
  "rin.occasion.repeated",
  "rin.occasion.ended",
  "rin.attention.decided",
  "rin.attention.held",
  "rin.attention.sending",
  "rin.attention.said",
  "rin.attention.brought",
  "rin.attention.dropped",
  "rin.attention.dismissed",
  "rin.case.tracked",
  "rin.case.closed",
  "commitment.made",
  "commitment.proposed",
  "commitment.declined",
  "commitment.delivered",
  "commitment.kept",
  "commitment.missed",
  "commitment.cancelled",
]);

export interface ContinuityNoticeResult {
  readonly occasion?: OccasionId;
  readonly status: "opened" | "repeated" | "ended" | "none";
  readonly duplicate?: boolean;
}

export interface ContinuityAdapterDeps {
  readonly options?: RinContinuityOptions;
  readonly quiet: QuietHours;
  readonly now: () => number;
  readonly schedule: (at: number, fn: () => void | Promise<void>) => () => void;
  readonly whoIs: (caller: Caller) => "rin" | "owner" | "other";
  readonly journal: () => JournalReader | undefined;
  readonly cases: { readonly list: () => CaseRow[]; readonly hasOpenOccasion: (key: string) => boolean };
  readonly noticeFromHandler: (
    ctx: HandlerContext,
    input: { key: string; kind: string; text: string; ends?: boolean },
    from: TurnAuthor,
    seed: string,
  ) => Promise<ContinuityNoticeResult>;
  readonly noticeFromService: (
    input: { key: string; kind: string; text: string; ends?: boolean },
    from: TurnAuthor,
    seed: string,
  ) => ContinuityNoticeResult;
  readonly recordNoteFromHandler: (ctx: HandlerContext, occasion: OccasionId) => Promise<void>;
  readonly recordNoteFromService: (occasion: OccasionId) => void;
  readonly queueHeldFromHandler: (ctx: HandlerContext, occasion: OccasionId, text: string) => Promise<void>;
  readonly queueHeldFromService: (occasion: OccasionId, text: string) => void;
}

export interface ContinuityAdapter {
  /** Normalized delivery policy (`"next-contact"` by default). */
  readonly deliveryMode: ProactiveDeliveryMode;
  /** True only for the explicit proactive opt-in (`"now"`). */
  readonly proactiveDelivery: boolean;
  /** Whether delivery of an occasion key is currently permitted (always true for non-continuity keys). */
  readonly isDeliveryAllowed: (key: string) => boolean;
  /** Re-verify a Continuity occasion right before sending through the proactive channel. */
  readonly verifyBeforeSay: (ctx: HandlerContext, occasionKey: string) => Promise<"send" | "drop" | "hold">;
  /** Concise bounded Continuity summary (~700-token cap) for Rin's briefing, or empty string. */
  readonly briefingSection: (ctx: ActionContext) => Promise<string>;
}

/** Collapse whitespace and clamp text to the strict `Short` (1..240) contract. */
function toShort(text: string, fallback = "(untitled)"): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return fallback;
  if (cleaned.length <= SHORT_MAX) return cleaned;
  return `${cleaned.slice(0, SHORT_MAX - 1).trimEnd()}…`;
}

/** Clamp a single line for briefing bullets. */
function compactLine(text: string, max = 140): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

function safeEpoch(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
}

/** Format a Continuity signal body within Rin's 2000-char occasion Text limit. */
function formatSignalText(signal: ContinuitySignal): string {
  const header = `[continuity:${signal.detector}] ${signal.title}`;
  const full = signal.why.trim() === "" ? header : `${header}\n${signal.why}`;
  if (full.length <= SIGNAL_TEXT_MAX) return full;
  return `${full.slice(0, SIGNAL_TEXT_MAX - 1).trimEnd()}…`;
}

/** Extract unique `com-...` commitment IDs referenced by a `promise` signal. */
function extractCommitmentIds(signal: ContinuitySignal): string[] {
  const found = new Set<string>();
  const scan = (text: string) => {
    for (const match of text.matchAll(COMMITMENT_ID_RE)) {
      found.add(match[0].toLowerCase());
    }
  };
  for (const ref of signal.refs) scan(ref);
  scan(signal.title);
  scan(signal.why);
  return [...found];
}

function textMentionsCommitment(text: string, comId: string): boolean {
  const needle = comId.toLowerCase();
  const hay = text.toLowerCase();
  let from = 0;
  while (true) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) return false;
    const before = idx === 0 ? "" : hay[idx - 1]!;
    const after = idx + needle.length >= hay.length ? "" : hay[idx + needle.length]!;
    const beforeOk = before === "" || !/[a-z0-9_-]/.test(before);
    const afterOk = after === "" || !/[a-z0-9_-]/.test(after);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
}

/** Whether Rin already holds an active reminder/occasion/inbox turn for this commitment ID. */
function hasExistingCommitmentReminder(
  client: DrizzleDb,
  reader: JournalReader | undefined,
  commitmentIds: readonly string[],
): string | undefined {
  if (commitmentIds.length === 0) return undefined;

  const openOccasions = listOpenOccasions(client);
  for (const occ of openOccasions) {
    if (isContinuityKey(occ.key)) continue;
    for (const comId of commitmentIds) {
      if (textMentionsCommitment(occ.key, comId) || textMentionsCommitment(occ.text, comId)) {
        return comId;
      }
    }
  }

  const inboxTurns = listInboxTurnsPage(client, { decided: false, limit: 100 });
  for (const turn of inboxTurns) {
    for (const comId of commitmentIds) {
      if (textMentionsCommitment(turn.text, comId)) return comId;
    }
  }

  const activeItems = listAttentionItemsPage(client, { statuses: ["held", "sending"], limit: 100 });
  for (const item of activeItems) {
    for (const comId of commitmentIds) {
      if (textMentionsCommitment(item.text, comId)) return comId;
    }
  }

  if (reader !== undefined) {
    for (const comId of commitmentIds) {
      const delivered = [
        ...reader.find({ type: CommitmentDelivered.name, field: "id", equals: comId }),
        ...reader.find({ type: CommitmentMissed.name, field: "id", equals: comId }),
      ];
      if (delivered.length === 0) continue;
      const latestDeliveredSeq = Math.max(...delivered.map((r) => r.seq));
      const closedAfter = [
        ...reader.find({ type: CommitmentKept.name, field: "id", equals: comId }),
        ...reader.find({ type: CommitmentCancelled.name, field: "id", equals: comId }),
      ].some((r) => r.seq > latestDeliveredSeq);
      if (!closedAfter) return comId;
    }
  }

  return undefined;
}

type CallOutcome<O> =
  | { readonly ok: true; readonly value: O }
  | { readonly ok: false; readonly kind: "unavailable" | "forbidden" | "timeout" | "error" };

function classifyCallError(error: unknown, timedOut: boolean): "unavailable" | "forbidden" | "timeout" | "error" {
  if (timedOut) return "timeout";
  if (error instanceof UnknownAction) return "unavailable";
  if (error instanceof DeniedError) return "forbidden";
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "FORBIDDEN" || error.name === "FORBIDDEN") return "forbidden";
    if (code === "UNAVAILABLE" || error.name === "UNAVAILABLE") return "unavailable";
    if (error.name === "AbortError") return "timeout";
  }
  return "error";
}

function reasonForBoardFailure(kind: "unavailable" | "forbidden" | "timeout" | "error"): string {
  switch (kind) {
    case "unavailable":
      return "Continuity is not enabled on this host";
    case "forbidden":
      return "Continuity board is not accessible";
    case "timeout":
      return "Continuity overview timed out";
    case "error":
      return "Continuity board is temporarily unavailable";
  }
}

export function installContinuityAdapter(api: PluginApi, deps: ContinuityAdapterDeps): ContinuityAdapter {
  const { quiet, now, whoIs, journal, cases } = deps;
  const deliveryMode = normalizeProactiveDelivery(deps.options?.proactiveDelivery);
  const proactiveDelivery = deliveryMode === "now";
  const overviewTimeoutMs = Math.max(1, Math.trunc(deps.options?.overviewTimeoutMs ?? DEFAULT_OVERVIEW_TIMEOUT_MS));
  const briefingTimeoutMs = Math.max(1, Math.trunc(deps.options?.briefingTimeoutMs ?? DEFAULT_BRIEFING_TIMEOUT_MS));

  // Runtime-only state (rebuilt from SQLite + journal on restart; zero new DB tables).
  const keyMeta = new Map<string, { readonly scopeId: string; readonly signalId: string }>();
  const workstreamKeyMeta = new Map<string, { readonly scopeId: string; readonly workstreamId: string }>();
  const promiseSignalByCommitment = new Map<string, { readonly scopeId: string; readonly signalId: string }>();
  const seenDedupRevs = new Set<string>();
  const suppressedKeys = new Set<string>();
  let continuityUnavailable = false;
  let nowRev: number | undefined;
  let serving = false;
  let pendingNowBump = false;
  let nowEmitChain: Promise<void> = Promise.resolve();
  let reconcileTail: Promise<void> = Promise.resolve();
  let servingSince: number | undefined;
  let startupStreams: Map<string, { readonly scope: string; readonly rev: number; readonly changedAt: number }> | undefined;

  const resolveKeyMeta = (key: string): { readonly scopeId: string; readonly signalId: string } | undefined =>
    keyMeta.get(key) ?? parseContinuityOccasionKey(key);

  const parseWorkstreamOccasionKey = (
    key: string,
  ): { readonly scopeId: string; readonly workstreamId: string } | undefined => {
    const known = workstreamKeyMeta.get(key);
    if (known !== undefined) return known;
    if (!key.startsWith(WORKSTREAM_KEY_PREFIX)) return undefined;
    const rest = key.slice(WORKSTREAM_KEY_PREFIX.length);
    const separator = rest.lastIndexOf("/");
    if (separator <= 0 || separator === rest.length - 1) return undefined;
    return { scopeId: rest.slice(0, separator), workstreamId: rest.slice(separator + 1) };
  };

  const isChildWorkstreamOccasion = (key: string): boolean => {
    const parsed = parseWorkstreamOccasionKey(key);
    return parsed !== undefined && isChildIdentifier(parsed.workstreamId);
  };

  const scopeOfOccasionKey = (key: string): string | undefined => {
    const meta = resolveKeyMeta(key);
    if (meta !== undefined) return meta.scopeId;
    return parseWorkstreamOccasionKey(key)?.scopeId;
  };

  const scopeMatches = (key: string | undefined, scope: string | undefined): boolean => {
    if (scope === undefined || key === undefined) return true;
    const keyScope = scopeOfOccasionKey(key);
    return keyScope === undefined || keyScope === scope || keyScope === scope.toLowerCase();
  };

  const isDeliveryAllowed = (key: string): boolean => {
    if (!isContinuityKey(key)) return true;
    if (serving && api.actionMeta(String(CONTINUITY_SIGNAL_GET_ACTION)) === undefined) return false;
    return !continuityUnavailable && !suppressedKeys.has(key);
  };

  const nextNowRev = (): number => {
    if (nowRev === undefined) {
      const existing = journal()?.find({ type: RinNowChanged.name }) ?? [];
      let max = 0;
      for (const row of existing) {
        const rev = (row.data as { rev?: unknown } | undefined)?.rev;
        if (typeof rev === "number" && Number.isInteger(rev) && rev > max) max = rev;
      }
      nowRev = max;
    }
    nowRev += 1;
    return nowRev;
  };

  const scheduleNowChanged = (): void => {
    if (!serving || pendingNowBump) return;
    pendingNowBump = true;
    queueMicrotask(() => {
      pendingNowBump = false;
      if (!serving || !api.db.open) return;
      nowEmitChain = nowEmitChain
        .then(async () => {
          if (!serving || !api.db.open) return;
          const rev = nextNowRev();
          await api.emit(RinNowChanged, { rev });
        })
        .catch(() => undefined);
    });
  };

  /**
   * Call an optional action under the caller's exact permissions (never escalating privileges)
   * with a strict real-clock timeout budget.
   */
  const callAsCallerWithTimeout = async <O>(
    caller: Caller,
    step: ActionStep | undefined,
    target: ActionName,
    input: unknown,
    timeoutMs: number,
    outerSignal?: AbortSignal,
  ): Promise<CallOutcome<O>> => {
    if (api.actionMeta(String(target)) === undefined) {
      return { ok: false, kind: "unavailable" };
    }
    if (outerSignal?.aborted) return { ok: false, kind: "timeout" };

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    let timedOut = false;
    let cancelTimer: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      const fire = (): void => {
        timedOut = true;
        controller.abort();
        const err = new Error("timeout");
        err.name = "AbortError";
        reject(err);
      };
      try {
        // The host clock owns every timeout so virtual-clock timelines fire deterministically.
        cancelTimer = deps.schedule(now() + timeoutMs, fire);
      } catch {
        queueMicrotask(fire);
      }
    });

    const invoke = async (): Promise<O> => {
      if (caller.kind === "client") {
        if (caller.principal !== undefined) {
          return api.call<unknown, O>(target, input, { as: caller.principal, signal: controller.signal });
        }
        // Plain client without principal: enforce grant explicitly and never escalate to host.
        await api.authorize(caller, "call", String(target));
        if (step !== undefined) return step<unknown, O>(target, input);
        throw new DeniedError("client principal required");
      }
      if (step !== undefined) return step<unknown, O>(target, input);
      return api.call<unknown, O>(target, input, { signal: controller.signal });
    };

    const callPromise = invoke();
    // Prevent unhandled rejections if the timeout wins the race.
    callPromise.catch(() => undefined);

    try {
      const value = await Promise.race([callPromise, timeoutPromise]);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, kind: classifyCallError(error, timedOut) };
    } finally {
      cancelTimer?.();
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }
  };

  const clearPromiseLinksForSignal = (scopeId: string, signalId: string): void => {
    for (const [comId, linked] of promiseSignalByCommitment) {
      if (linked.scopeId === scopeId && linked.signalId === signalId) {
        promiseSignalByCommitment.delete(comId);
      }
    }
  };

  /** Find a deduplicated Continuity `promise` signal linked to any commitment ID mentioned in `text`. */
  const linkedPromiseSignalForText = (text: string, scopeFilter?: string): string | null => {
    for (const [comId, linked] of promiseSignalByCommitment) {
      if (scopeFilter !== undefined && linked.scopeId !== scopeFilter) continue;
      if (textMentionsCommitment(text, comId)) return linked.signalId;
    }
    return null;
  };

  /** Apply one verified Continuity signal state transition idempotently onto Rin's notice/attention contour. */
  const applyVerifiedSignal = async (
    scopeId: string,
    signal: ContinuitySignal,
    handlerCtx?: HandlerContext,
  ): Promise<void> => {
    const key = continuityOccasionKey(scopeId, signal.id);
    keyMeta.set(key, { scopeId, signalId: signal.id });
    continuityUnavailable = false;
    suppressedKeys.delete(key);

    if (signal.state === "visible") {
      if (signal.detector === "promise") {
        const commitmentIds = extractCommitmentIds(signal);
        for (const comId of commitmentIds) {
          promiseSignalByCommitment.set(comId, { scopeId, signalId: signal.id });
        }
        const matchedCommitment = hasExistingCommitmentReminder(api.db.client, journal(), commitmentIds);
        if (matchedCommitment !== undefined) {
          const dedupToken = `${scopeId}\0${signal.id}\0${String(signal.rev)}`;
          if (!seenDedupRevs.has(dedupToken)) {
            seenDedupRevs.add(dedupToken);
            scheduleNowChanged();
          }
          return;
        }
      }

      const seed = `continuity:visible:${scopeId}:${signal.id}:${String(signal.rev)}`;
      const noticeInput = { key, kind: "continuity", text: formatSignalText(signal) };
      const from: TurnAuthor = { kind: "niwa", by: "continuity" };
      const result =
        handlerCtx !== undefined
          ? await deps.noticeFromHandler(handlerCtx, noticeInput, from, seed)
          : deps.noticeFromService(noticeInput, from, seed);

      if (result.duplicate === true) return;

      if ((result.status === "opened" || result.status === "repeated") && result.occasion !== undefined) {
        if (deliveryMode === "next-contact") {
          if (handlerCtx !== undefined) {
            await deps.queueHeldFromHandler(handlerCtx, result.occasion, noticeInput.text);
          } else {
            deps.queueHeldFromService(result.occasion, noticeInput.text);
          }
        } else if (deliveryMode === "off" && result.status === "opened") {
          if (handlerCtx !== undefined) {
            await deps.recordNoteFromHandler(handlerCtx, result.occasion);
          } else {
            deps.recordNoteFromService(result.occasion);
          }
        }
      }
      return;
    }

    // Confirmed cleared / snoozed / closed: release ONLY the matching continuity occasion.
    clearPromiseLinksForSignal(scopeId, signal.id);
    const seed = `continuity:end:${scopeId}:${signal.id}:${String(signal.rev)}:${signal.state}`;
    const noticeInput = {
      key,
      kind: "continuity",
      text: `Continuity signal ${signal.id} is ${signal.state}.`,
      ends: true as const,
    };
    const from: TurnAuthor = { kind: "niwa", by: "continuity" };
    if (handlerCtx !== undefined) {
      await deps.noticeFromHandler(handlerCtx, noticeInput, from, seed);
    } else {
      deps.noticeFromService(noticeInput, from, seed);
    }
  };

  /** Fetch an authorized signal card from Continuity (never trusts raw journal metadata alone). */
  const fetchAuthorizedSignal = async (
    scopeId: string,
    signalId: string,
    handlerCtx?: HandlerContext,
  ): Promise<{ readonly ok: true; readonly signal: ContinuitySignal } | { readonly ok: false }> => {
    if (api.actionMeta(String(CONTINUITY_SIGNAL_GET_ACTION)) === undefined) {
      continuityUnavailable = true;
      return { ok: false };
    }
    try {
      const raw =
        handlerCtx !== undefined
          ? await (async () => {
              const out = await handlerCtx.outcome(CONTINUITY_SIGNAL_GET_ACTION, { scope: scopeId, id: signalId });
              if (out.status !== "completed") return undefined;
              return out.value;
            })()
          : await api.call<unknown, unknown>(CONTINUITY_SIGNAL_GET_ACTION, { scope: scopeId, id: signalId });
      if (raw === undefined) return { ok: false };
      const parsed = ContinuitySignal.safeParse(raw);
      if (!parsed.success) return { ok: false };
      return { ok: true, signal: parsed.data };
    } catch {
      return { ok: false };
    }
  };

  /** Sync one Continuity signal by re-reading its authorized card before touching Rin's occasions. */
  const syncSignal = async (scopeId: string, signalId: string, handlerCtx?: HandlerContext): Promise<void> => {
    if (!api.db.open) return;
    const key = continuityOccasionKey(scopeId, signalId);
    keyMeta.set(key, { scopeId, signalId });

    const fetched = await fetchAuthorizedSignal(scopeId, signalId, handlerCtx);
    if (!fetched.ok) {
      suppressedKeys.add(key);
      return;
    }
    await applyVerifiedSignal(scopeId, fetched.signal, handlerCtx);
  };

  /** Reconcile all open `continuity/...` occasions against Continuity without touching unrelated Rin occasions. */
  const reconcileContinuityOccasions = (handlerCtx?: HandlerContext): Promise<void> => {
    const run = reconcileTail.then(async () => {
      if (!serving || !api.db.open) return;
      const openContinuity = listOpenOccasions(api.db.client).filter((occ) => isContinuityKey(occ.key));
      if (api.actionMeta(String(CONTINUITY_SIGNAL_GET_ACTION)) === undefined) {
        continuityUnavailable = true;
        for (const occ of openContinuity) suppressedKeys.add(occ.key);
        return;
      }
      if (openContinuity.length === 0) {
        continuityUnavailable = false;
        suppressedKeys.clear();
        return;
      }
      // Suppress delivery until each open continuity occasion receives an authorized answer.
      for (const occ of openContinuity) suppressedKeys.add(occ.key);
      for (const occ of openContinuity) {
        if (!serving || !api.db.open) return;
        const meta = resolveKeyMeta(occ.key);
        if (meta === undefined) continue;
        const fetched = await fetchAuthorizedSignal(meta.scopeId, meta.signalId, handlerCtx);
        if (!fetched.ok) {
          suppressedKeys.add(occ.key);
          continue;
        }
        await applyVerifiedSignal(meta.scopeId, fetched.signal, handlerCtx);
      }
    });
    reconcileTail = run.catch(() => undefined);
    return run;
  };

  // ---- Active / interrupted workstream classification (shared by briefing and rin.now) ----------------------

  interface WorkstreamView {
    readonly ws: ContinuityWs;
    readonly interrupted: boolean;
  }

  const isInterruptedWorkstream = (ws: {
    readonly scope: string;
    readonly id: string;
    readonly state: string;
    readonly rev: number;
    readonly changedAt: number;
  }): boolean => {
    if (ws.state !== "active" && ws.state !== "waiting") return false;
    const since = servingSince ?? safeEpoch(now());
    const snapshot = startupStreams?.get(`${ws.scope}\0${ws.id}`);
    return (
      ws.changedAt < since ||
      (snapshot !== undefined &&
        snapshot.scope === ws.scope &&
        snapshot.rev === ws.rev &&
        snapshot.changedAt === ws.changedAt)
    );
  };

  const workstreamViews = (board: ContinuityBoard, scope?: string): WorkstreamView[] => {
    return board.streams.items
      .filter((ws) => ws.state === "provisional" || ws.state === "active" || ws.state === "waiting")
      .filter((ws) => scope === undefined || ws.scope === scope)
      .filter((ws) => !isChildIdentifier(ws.id))
      .map((ws) => ({ ws, interrupted: isInterruptedWorkstream(ws) }))
      .sort((a, b) => b.ws.changedAt - a.ws.changedAt || a.ws.id.localeCompare(b.ws.id));
  };

  // ---- Deterministic Personal projection + `rin.now` / `rin.overview` ---------------------------------------

  interface RankedPersonalItem {
    readonly item: PersonalItem;
    readonly rank: number;
  }

  interface PersonalBase {
    readonly asOf: number;
    readonly attentionEntries: RankedPersonalItem[];
    readonly caseEntries: RankedPersonalItem[];
    readonly commitmentEntries: RankedPersonalItem[];
    readonly heldCount: number;
  }

  const buildBrief = (
    asOf: number,
    counts: {
      readonly attention: number;
      readonly activeWorkstreams: number;
      readonly interruptedWorkstreams: number;
      readonly cases: number;
      readonly commitments: number;
      readonly held: number;
    },
  ): string | null => {
    const total = counts.attention + counts.activeWorkstreams + counts.interruptedWorkstreams + counts.cases + counts.commitments;
    if (total === 0) return null;
    const parts: string[] = [];
    if (counts.attention > 0) {
      parts.push(counts.attention === 1 ? "1 attention item" : `${String(counts.attention)} attention items`);
    }
    if (counts.interruptedWorkstreams > 0) {
      parts.push(
        counts.interruptedWorkstreams === 1
          ? "1 interrupted workstream"
          : `${String(counts.interruptedWorkstreams)} interrupted workstreams`,
      );
    }
    if (counts.activeWorkstreams > 0) {
      parts.push(
        counts.activeWorkstreams === 1
          ? "1 active workstream"
          : `${String(counts.activeWorkstreams)} active workstreams`,
      );
    }
    if (counts.cases > 0) {
      parts.push(counts.cases === 1 ? "1 open case" : `${String(counts.cases)} open cases`);
    }
    if (counts.commitments > 0) {
      parts.push(counts.commitments === 1 ? "1 active commitment" : `${String(counts.commitments)} active commitments`);
    }
    const summary = parts.length === 1 ? `${parts[0]!}.` : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}.`;
    if (inQuietHours(asOf, quiet) && counts.held > 0) {
      return toShort(`Quiet hours active (${quiet.from}–${quiet.to}): ${summary}`);
    }
    return toShort(summary);
  };

  const collectPersonalBase = async (
    caller: Caller,
    step: ActionStep,
    input: NowIn,
    asOf: number,
    outerSignal?: AbortSignal,
  ): Promise<PersonalBase> => {
    const heldRows = listAttentionItemsPage(api.db.client, { statuses: ["held", "sending"], limit: 50 });
    const openOccasions = listOpenOccasions(api.db.client);
    const openCases = cases.list();

    const occasionById = new Map(openOccasions.map((o) => [o.occasion, o]));
    const coveredOccasions = new Set<string>();

    const attentionEntries: RankedPersonalItem[] = [];
    let heldCount = 0;

    for (const row of heldRows) {
      if (row.subject.kind === "occasion") {
        const occ = occasionById.get(row.subject.occasion) ?? getOccasion(api.db.client, row.subject.occasion);
        if (occ !== undefined && isCaseKey(occ.key) && !cases.hasOpenOccasion(occ.key)) continue;
        if (occ !== undefined && isChildWorkstreamOccasion(occ.key)) continue;
        const meta = occ === undefined ? undefined : resolveKeyMeta(occ.key);
        if (!scopeMatches(occ?.key, input.scope)) continue;
        coveredOccasions.add(row.subject.occasion);
        if (row.status === "held") heldCount += 1;
        const signalId = meta?.signalId ?? linkedPromiseSignalForText(row.text, input.scope);
        attentionEntries.push({
          rank: 0,
          item: {
            kind: "attention",
            id: row.item,
            text: toShort(row.text),
            signalId,
            at: safeEpoch(row.at),
          },
        });
      } else {
        if (row.status === "held") heldCount += 1;
        const signalId = linkedPromiseSignalForText(row.text, input.scope);
        attentionEntries.push({
          rank: 0,
          item: {
            kind: "attention",
            id: row.item,
            text: toShort(row.text),
            signalId,
            at: safeEpoch(row.at),
          },
        });
      }
    }

    for (const occ of openOccasions) {
      if (coveredOccasions.has(occ.occasion)) continue;
      if (occ.decision === "silent") continue;
      if (isCaseKey(occ.key)) continue;
      if (isChildWorkstreamOccasion(occ.key)) continue;
      const meta = resolveKeyMeta(occ.key);
      if (!scopeMatches(occ.key, input.scope)) continue;
      const signalId = meta?.signalId ?? linkedPromiseSignalForText(`${occ.key} ${occ.text}`, input.scope);
      attentionEntries.push({
        rank: 1,
        item: {
          kind: "attention",
          id: occ.occasion,
          text: toShort(occ.text),
          signalId,
          at: safeEpoch(occ.at),
        },
      });
    }

    const caseEntries: RankedPersonalItem[] = openCases.map((c) => ({
      rank: c.due <= asOf ? 4 : 5,
      item: {
        kind: "case",
        id: c.case,
        text: toShort(`${c.subject} — ${c.expected}`),
        signalId: null,
        at: safeEpoch(c.due),
      },
    }));

    const commitmentEntries: RankedPersonalItem[] = [];
    if (api.actionMeta(String(commitmentList.name)) !== undefined) {
      const comResult = await callAsCallerWithTimeout<unknown>(
        caller,
        step,
        commitmentList.name,
        { activeOnly: true, limit: 10 },
        Math.min(overviewTimeoutMs, 150),
        outerSignal,
      );
      if (comResult.ok) {
        const parsed = commitmentList.output.safeParse(comResult.value);
        if (parsed.success) {
          for (const com of parsed.data.items) {
            const linked = promiseSignalByCommitment.get(com.id.toLowerCase());
            const signalId =
              linked !== undefined && (input.scope === undefined || linked.scopeId === input.scope)
                ? linked.signalId
                : null;
            commitmentEntries.push({
              rank: com.status === "due" ? 4 : 6,
              item: {
                kind: "commitment",
                id: com.id,
                text: toShort(com.description),
                signalId,
                at: safeEpoch(com.due ?? asOf),
              },
            });
          }
        }
      }
    }

    return { asOf, attentionEntries, caseEntries, commitmentEntries, heldCount };
  };

  const finalizePersonal = (
    base: PersonalBase,
    board: ContinuityBoard | undefined,
    input: NowIn,
  ): Personal => {
    const childStreamIds = new Set<string>();
    const childSignalIds = new Set<string>();
    if (board !== undefined) {
      for (const ws of board.streams.items) {
        if (isChildIdentifier(ws.id)) childStreamIds.add(ws.id);
      }
      for (const sig of board.attention.items) {
        if (childStreamIds.has(sig.stream) || isChildIdentifier(sig.stream)) {
          childSignalIds.add(sig.id);
        }
      }
    }
    const attentionEntries = base.attentionEntries.filter(
      (entry) => entry.item.signalId === null || !childSignalIds.has(entry.item.signalId),
    );

    const workstreamEntries: RankedPersonalItem[] = [];
    if (board !== undefined) {
      const visibleSignals = board.attention.items;
      for (const view of workstreamViews(board, input.scope)) {
        const detail = view.ws.delta?.text ?? view.ws.goal;
        const prefix = view.interrupted ? "Interrupted workstream: " : "Workstream: ";
        const linked = visibleSignals.find((sig) => sig.stream === view.ws.id);
        workstreamEntries.push({
          rank: view.interrupted ? 2 : 3,
          item: {
            kind: "workstream",
            id: view.ws.id,
            text: toShort(`${prefix}${view.ws.title} — ${detail}`),
            signalId: linked?.id ?? null,
            at: safeEpoch(view.ws.changedAt),
          },
        });
      }
    }

    const all = [...attentionEntries, ...workstreamEntries, ...base.caseEntries, ...base.commitmentEntries];
    all.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const descending = a.rank <= 3;
      if (a.item.at !== b.item.at) {
        return descending ? b.item.at - a.item.at : a.item.at - b.item.at;
      }
      return a.item.id.localeCompare(b.item.id);
    });

    const maxItems = Math.min(input.limit, 10);
    const items = all.slice(0, maxItems).map((entry) => entry.item);
    const activeWorkstreams = workstreamEntries.filter((entry) => entry.rank === 3).length;
    const interruptedWorkstreams = workstreamEntries.filter((entry) => entry.rank === 2).length;
    const brief = buildBrief(base.asOf, {
      attention: attentionEntries.length,
      activeWorkstreams,
      interruptedWorkstreams,
      cases: base.caseEntries.length,
      commitments: base.commitmentEntries.length,
      held: base.heldCount,
    });
    return { asOf: base.asOf, brief, items };
  };

  const handleNow = async (input: NowIn, ctx: ActionContext): Promise<Now> => {
    if (whoIs(ctx.caller) !== "owner") {
      throw new RinFaultError("FORBIDDEN", "Only the owner can read Rin's personal overview");
    }

    const asOf = safeEpoch(now());
    const overviewInput = {
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.since === undefined ? {} : { since: input.since }),
      limit: input.limit,
    };

    const boardPromise = callAsCallerWithTimeout<unknown>(
      ctx.caller,
      ctx.step,
      CONTINUITY_OVERVIEW_ACTION,
      overviewInput,
      overviewTimeoutMs,
      ctx.signal,
    );
    const base = await collectPersonalBase(ctx.caller, ctx.step, input, asOf, ctx.signal);
    const boardResult = await boardPromise;

    if (!boardResult.ok) {
      return {
        availability: "personal-only",
        personal: finalizePersonal(base, undefined, input),
        board: null,
        reason: reasonForBoardFailure(boardResult.kind),
      };
    }

    const parsedBoard = ContinuityBoard.safeParse(boardResult.value);
    if (!parsedBoard.success) {
      return {
        availability: "personal-only",
        personal: finalizePersonal(base, undefined, input),
        board: null,
        reason: "Continuity board response was invalid",
      };
    }

    return {
      availability: "ready",
      personal: finalizePersonal(base, parsedBoard.data, input),
      board: parsedBoard.data,
    };
  };

  api.action(
    action(rinNow, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: handleNow,
    }),
  );

  api.action(
    action(rinOverview, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: handleNow,
    }),
  );

  // ---- Dynamic Continuity journal subscriptions (no MissingProvider when Continuity is absent) --------------

  const signalChangedType =
    api.recordType("continuity.signal.changed") ?? record("continuity.signal.changed", z.unknown());
  const viewChangedType =
    api.recordType("continuity.view.changed") ?? record("continuity.view.changed", z.unknown());

  api.on(signalChangedType, { id: "continuity-signal" }, async (rawData, ctx) => {
    try {
      const parsed = ContinuitySignalChangedEnvelope.safeParse(rawData);
      if (!parsed.success) return;
      await syncSignal(parsed.data.scopeId, parsed.data.entityId, ctx);
    } catch {
      // Optional Continuity failures never break Rin.
    }
  });

  api.on(viewChangedType, { id: "continuity-view" }, async (rawData, ctx) => {
    try {
      const parsed = ContinuityViewChangedEnvelope.safeParse(rawData);
      if (!parsed.success) return;
      const sections = parsed.data.data.sections;
      if (continuityUnavailable || sections.includes("attention")) {
        await reconcileContinuityOccasions(ctx);
      }
      if (sections.includes("streams")) {
        await reconcileWorkstreamOccasions();
      }
    } catch {
      // Optional Continuity failures never break Rin.
    }
  });

  /** Re-open stale active workstreams as occasions after a host restart, idempotently by verified rev. */
  const syncStaleWorkstreams = async (captureStartup: boolean): Promise<void> => {
    if (!serving || !api.db.open || servingSince === undefined) return;
    if (api.actionMeta(String(CONTINUITY_OVERVIEW_ACTION)) === undefined) return;
    let raw: unknown;
    try {
      raw = await api.call<unknown, unknown>(CONTINUITY_OVERVIEW_ACTION, { limit: 10 });
    } catch {
      return;
    }
    const parsed = ContinuityBoard.safeParse(raw);
    if (!parsed.success) return;
    for (const ws of parsed.data.streams.items) {
      const key = eventOccasionKey("continuity-ws", ws.scope, ws.id);
      workstreamKeyMeta.set(key, { scopeId: ws.scope, workstreamId: ws.id });
    }
    if (captureStartup && startupStreams === undefined) {
      // Remember which streams were already active at the host boundary, so a same-clock restart
      // still surfaces them while newly created or resumed streams are never marked interrupted.
      const snapshot = new Map<string, { readonly scope: string; readonly rev: number; readonly changedAt: number }>();
      for (const ws of parsed.data.streams.items) {
        if (ws.state !== "active" && ws.state !== "waiting") continue;
        snapshot.set(`${ws.scope}\0${ws.id}`, { scope: ws.scope, rev: ws.rev, changedAt: ws.changedAt });
      }
      startupStreams = snapshot;
    }
    for (const view of workstreamViews(parsed.data).filter((one) => one.interrupted)) {
      if (!serving || !api.db.open) return;
      const ws = view.ws;
      const detail = ws.delta?.text ?? ws.goal;
      const text = boundEventText(`Interrupted Continuity workstream: ${ws.title}. ${detail}`);
      const result = deps.noticeFromService(
        { key: eventOccasionKey("continuity-ws", ws.scope, ws.id), kind: "workstream", text },
        { kind: "niwa", by: "continuity" },
        `continuity:workstream:${ws.scope}:${ws.id}:${String(ws.rev)}:${String(ws.changedAt)}`,
      );
      if (result.duplicate === true || result.status !== "opened" || result.occasion === undefined) continue;
      if (deliveryMode === "next-contact") {
        deps.queueHeldFromService(result.occasion, text);
      } else if (deliveryMode === "off") {
        deps.recordNoteFromService(result.occasion);
      }
    }
  };

  /**
   * Close open `continuity-ws:` occasions only after a verified resume/completion signal.
   * Failed/partial board reads leave every unrelated occasion and held item untouched; an absent
   * stream is confirmed through `continuity.workstream.get` instead of assuming absence means done.
   */
  const reconcileWorkstreamOccasions = async (): Promise<void> => {
    if (!serving || !api.db.open) return;
    if (api.actionMeta(String(CONTINUITY_OVERVIEW_ACTION)) === undefined) return;
    const openItems: Array<{
      readonly occasion: OccasionId;
      readonly key: string;
      readonly scopeId: string;
      readonly workstreamId: string;
    }> = [];
    for (const occ of listOpenOccasions(api.db.client)) {
      if (!occ.key.startsWith(WORKSTREAM_KEY_PREFIX)) continue;
      const parsed = parseWorkstreamOccasionKey(occ.key);
      if (parsed === undefined) continue;
      openItems.push({ occasion: occ.occasion, key: occ.key, ...parsed });
    }
    if (openItems.length === 0) return;

    const boardResult = await callAsCallerWithTimeout<unknown>(
      { kind: "host" },
      undefined,
      CONTINUITY_OVERVIEW_ACTION,
      { limit: 10 },
      overviewTimeoutMs,
    );
    if (!boardResult.ok) return;
    const parsedBoard = ContinuityBoard.safeParse(boardResult.value);
    if (!parsedBoard.success) return;
    const streamsByKey = new Map<string, ContinuityWs>();
    for (const ws of parsedBoard.data.streams.items) {
      const key = eventOccasionKey("continuity-ws", ws.scope, ws.id);
      workstreamKeyMeta.set(key, { scopeId: ws.scope, workstreamId: ws.id });
      streamsByKey.set(key, ws);
    }
    const hasGet = api.actionMeta(CONTINUITY_WORKSTREAM_GET_ACTION) !== undefined;
    for (const item of openItems) {
      if (!serving || !api.db.open) return;
      const current = getOccasion(api.db.client, item.occasion);
      if (current === undefined || current.status !== "open") continue;
      let verified:
        | {
            readonly id: string;
            readonly scope: string;
            readonly state: "provisional" | "active" | "waiting" | "done" | "archived";
            readonly rev: number;
            readonly changedAt: number;
          }
        | undefined;
      const present = streamsByKey.get(item.key);
      if (present !== undefined) {
        verified = present;
      } else if (hasGet) {
        const fetched = await callAsCallerWithTimeout<unknown>(
          { kind: "host" },
          undefined,
          CONTINUITY_WORKSTREAM_GET_ACTION,
          { scope: item.scopeId, id: item.workstreamId },
          overviewTimeoutMs,
        );
        if (!fetched.ok) continue;
        const parsedDetail = WorkstreamCore.safeParse(fetched.value);
        if (!parsedDetail.success) continue;
        verified = parsedDetail.data;
        workstreamKeyMeta.set(item.key, { scopeId: verified.scope, workstreamId: verified.id });
      } else {
        continue;
      }
      if (isInterruptedWorkstream(verified)) continue;
      deps.noticeFromService(
        {
          key: item.key,
          kind: "workstream",
          text: boundEventText(`Continuity workstream ${verified.id} is ${verified.state}.`),
          ends: true,
        },
        { kind: "niwa", by: "continuity" },
        `continuity:workstream:end:${verified.scope}:${verified.id}:${String(verified.rev)}:${verified.state}`,
      );
      startupStreams?.delete(`${verified.scope}\0${verified.id}`);
    }
  };

  // ---- Lifecycle: commit watcher for `rin.now.changed`, host composition changes, startup reconcile ---------

  api.service(() => {
    serving = true;
    try {
      servingSince = safeEpoch(now());
    } catch {
      servingSince = undefined;
    }
    if (api.db.open) {
      const openContinuity = listOpenOccasions(api.db.client).filter((occ) => isContinuityKey(occ.key));
      if (api.actionMeta(String(CONTINUITY_SIGNAL_GET_ACTION)) === undefined) {
        continuityUnavailable = true;
        for (const occ of openContinuity) suppressedKeys.add(occ.key);
      } else {
        // Suppress delivery of pre-existing continuity occasions until startup reconcile gets an authorized answer.
        for (const occ of openContinuity) suppressedKeys.add(occ.key);
      }
    }
    const unsubCommit = api.onCommit((records: readonly StoredRecord[]) => {
      if (!serving) return;
      let personalChanged = false;
      let compositionChanged = false;
      for (const rec of records) {
        const typeName = String(rec.type);
        if (typeName === RinNowChanged.name) continue;
        if (PERSONAL_PROJECTION_TYPES.has(typeName)) personalChanged = true;
        if (typeName === CORE_TYPES.pluginInstalled || typeName === CORE_TYPES.pluginUninstalled) {
          compositionChanged = true;
        }
      }
      if (personalChanged) scheduleNowChanged();
      if (compositionChanged) {
        queueMicrotask(() => {
          void reconcileContinuityOccasions()
            .then(() => syncStaleWorkstreams(false))
            .catch(() => undefined);
        });
      }
    });

    queueMicrotask(() => {
      void reconcileContinuityOccasions()
        .then(() => syncStaleWorkstreams(true))
        .catch(() => undefined);
    });

    return async () => {
      serving = false;
      unsubCommit();
      await Promise.allSettled([nowEmitChain, reconcileTail]);
    };
  });

  // ---- Pre-send verification (when proactiveDelivery is enabled) --------------------------------------------

  const verifyBeforeSay = async (ctx: HandlerContext, occasionKey: string): Promise<"send" | "drop" | "hold"> => {
    if (!isContinuityKey(occasionKey)) return "send";
    if (deliveryMode !== "now") return deliveryMode === "off" ? "drop" : "hold";
    if (!isDeliveryAllowed(occasionKey)) return "hold";
    const meta = resolveKeyMeta(occasionKey);
    if (meta === undefined) return "hold";
    const fetched = await fetchAuthorizedSignal(meta.scopeId, meta.signalId, ctx);
    if (!fetched.ok) {
      suppressedKeys.add(occasionKey);
      return "hold";
    }
    if (fetched.signal.state !== "visible") {
      await applyVerifiedSignal(meta.scopeId, fetched.signal, ctx);
      return "drop";
    }
    return "send";
  };

  // ---- Concise bounded Continuity section for `rin.briefing` ------------------------------------------------

  const briefingSection = async (ctx: ActionContext): Promise<string> => {
    const blocks: string[] = [];
    let board: ContinuityBoard | undefined;
    if (api.actionMeta(String(CONTINUITY_OVERVIEW_ACTION)) !== undefined) {
      const result = await callAsCallerWithTimeout<unknown>(
        ctx.caller,
        ctx.step,
        CONTINUITY_OVERVIEW_ACTION,
        { limit: 10 },
        briefingTimeoutMs,
        ctx.signal,
      );
      if (result.ok) {
        const parsed = ContinuityBoard.safeParse(result.value);
        if (parsed.success) board = parsed.data;
      }
    }

    if (board !== undefined) {
      const views = workstreamViews(board);
      const interrupted = views.filter((view) => view.interrupted);
      const active = views.filter((view) => !view.interrupted);
      if (interrupted.length > 0) {
        blocks.push(
          [
            "Interrupted Continuity workstreams:",
            ...interrupted.slice(0, 5).map(({ ws }) => {
              const detail = ws.delta !== null ? ws.delta.text : ws.goal;
              return `- ${compactLine(ws.title, 80)} [interrupted, ${ws.state}]: ${compactLine(detail, 140)}`;
            }),
          ].join("\n"),
        );
      }
      if (active.length > 0) {
        blocks.push(
          [
            "Active Continuity workstreams:",
            ...active.slice(0, 5).map(({ ws }) => {
              const detail = ws.delta !== null ? ws.delta.text : ws.goal;
              return `- ${compactLine(ws.title, 80)} [${ws.state}]: ${compactLine(detail, 140)}`;
            }),
          ].join("\n"),
        );
      }

      const childStreams = new Set(
        board.streams.items
          .filter((ws) => isChildIdentifier(ws.id))
          .map((ws) => ws.id),
      );
      const signals = board.attention.items.filter(
        (sig) => !childStreams.has(sig.stream) && !isChildIdentifier(sig.stream),
      );
      if (signals.length > 0) {
        blocks.push(
          [
            "Visible Continuity signals:",
            ...signals.slice(0, 5).map(
              (sig) => `- [${sig.detector}] ${compactLine(sig.title, 80)}: ${compactLine(sig.why, 140)}`,
            ),
          ].join("\n"),
        );
      }
    }

    if (api.actionMeta(String(commitmentList.name)) !== undefined) {
      const comResult = await callAsCallerWithTimeout<unknown>(
        ctx.caller,
        ctx.step,
        commitmentList.name,
        { activeOnly: true, limit: 5 },
        Math.min(briefingTimeoutMs, 150),
        ctx.signal,
      );
      if (comResult.ok) {
        const parsed = commitmentList.output.safeParse(comResult.value);
        if (parsed.success && parsed.data.items.length > 0) {
          blocks.push(
            [
              "Active commitments:",
              ...parsed.data.items.slice(0, 5).map((com) => {
                const due = com.due === undefined ? "" : ` · due ${new Date(com.due).toISOString()}`;
                return `- ${com.id} · ${compactLine(com.description, 120)}${due}`;
              }),
            ].join("\n"),
          );
        }
      }
    }

    if (api.db.open) {
      const held = listAttentionItemsPage(api.db.client, { statuses: ["held", "sending"], limit: 100 });
      const covered = new Set<string>();
      for (const row of held) {
        if (row.subject.kind === "occasion") covered.add(row.subject.occasion);
      }
      const pending = listOpenOccasions(api.db.client).filter(
        (occ) =>
          (occ.key.startsWith("swarm:") || occ.kind === "swarm" || occ.kind === "decision") &&
          occ.decision !== "silent" &&
          !covered.has(occ.occasion),
      );
      if (pending.length > 0) {
        const lines = [
          "Pending swarm and decision items:",
          ...pending.slice(0, 5).map((occ) => `- ${compactLine(occ.text, 140)}`),
        ];
        if (pending.length > 5) lines.push(`(${String(pending.length - 5)} more pending items)`);
        blocks.push(lines.join("\n"));
      }
    }

    if (blocks.length === 0) return "";
    const raw = blocks.join("\n\n");
    const bounded = sliceFieldUtf8({
      field: "continuity-briefing",
      content: raw,
      offsetBytes: 0,
      maxBytes: CONTINUITY_BRIEFING_MAX_BYTES,
      envelopeOverheadBytes: 0,
    });
    return bounded.text;
  };

  return {
    deliveryMode,
    proactiveDelivery,
    isDeliveryAllowed,
    verifyBeforeSay,
    briefingSection,
  };
}

/** Helper used by Rin's service-level Continuity reconcile to record MVP default `"note"` atomically. */
export function writeContinuityNoteIfUndecided(
  tx: { readonly client: DrizzleDb; emit<T>(type: RecordType<T>, data: T): StoredRecord },
  occasion: OccasionId,
): void {
  const row = getOccasion(tx.client, occasion);
  if (row === undefined || row.status !== "open" || row.decision !== null) return;
  const data = { subject: { kind: "occasion" as const, occasion }, decision: "note" as const };
  const rec = tx.emit(AttentionDecided, data);
  writeAttentionDecision(tx.client, data, rec);
}

/** Helper to check whether an occasion key already exists open in SQLite. */
export function hasOpenContinuityOccasion(client: DrizzleDb, scopeId: string, signalId: string): boolean {
  return findOpenOccasionByKey(client, continuityOccasionKey(scopeId, signalId)) !== undefined;
}
