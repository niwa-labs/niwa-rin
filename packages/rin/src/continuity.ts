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
import type { Now, NowIn, Personal, PersonalItem } from "./now-contracts.ts";
import {
  AttentionDecided,
  OccasionId,
  RinNowChanged,
} from "./records.ts";

/** Options governing Rin's optional Continuity integration. */
export interface RinContinuityOptions {
  /**
   * Allow Continuity signals to notify `agent:rin` for `next-contact`/`now` decisions.
   * Per Specification Section 5.2, MVP defaults to `false` (private card, max `"note"`).
   */
  readonly proactiveDelivery?: boolean;
  /** Wall-clock timeout budget in ms for reading `continuity.overview` inside `rin.now`/`rin.overview`. Default: 200. */
  readonly overviewTimeoutMs?: number;
  /** Wall-clock timeout budget in ms for reading `continuity.overview` inside `rin.briefing`. Default: 200. */
  readonly briefingTimeoutMs?: number;
}

const DEFAULT_OVERVIEW_TIMEOUT_MS = 200;
const DEFAULT_BRIEFING_TIMEOUT_MS = 200;
/** ~700 tokens state budget for Continuity summary in Rin's briefing (Specification Section 4.7). */
const CONTINUITY_BRIEFING_MAX_BYTES = 700 * 4;
const SIGNAL_TEXT_MAX = 2000;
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
}

export interface ContinuityAdapter {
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
  const proactiveDelivery = deps.options?.proactiveDelivery === true;
  const overviewTimeoutMs = Math.max(1, Math.trunc(deps.options?.overviewTimeoutMs ?? DEFAULT_OVERVIEW_TIMEOUT_MS));
  const briefingTimeoutMs = Math.max(1, Math.trunc(deps.options?.briefingTimeoutMs ?? DEFAULT_BRIEFING_TIMEOUT_MS));

  // Runtime-only state (rebuilt from SQLite + journal on restart; zero new DB tables).
  const keyMeta = new Map<string, { readonly scopeId: string; readonly signalId: string }>();
  const promiseSignalByCommitment = new Map<string, { readonly scopeId: string; readonly signalId: string }>();
  const seenDedupRevs = new Set<string>();
  const suppressedKeys = new Set<string>();
  let continuityUnavailable = false;
  let nowRev: number | undefined;
  let serving = false;
  let pendingNowBump = false;
  let nowEmitChain: Promise<void> = Promise.resolve();
  let reconcileTail: Promise<void> = Promise.resolve();

  const resolveKeyMeta = (key: string): { readonly scopeId: string; readonly signalId: string } | undefined =>
    keyMeta.get(key) ?? parseContinuityOccasionKey(key);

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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        const err = new Error("timeout");
        err.name = "AbortError";
        reject(err);
      }, timeoutMs);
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
      if (timer !== undefined) clearTimeout(timer);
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

      if (!proactiveDelivery && result.status === "opened" && result.occasion !== undefined) {
        if (handlerCtx !== undefined) {
          await deps.recordNoteFromHandler(handlerCtx, result.occasion);
        } else {
          deps.recordNoteFromService(result.occasion);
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

  // ---- Deterministic Personal projection + `rin.now` / `rin.overview` ---------------------------------------

  const buildBrief = (
    asOf: number,
    counts: { readonly attention: number; readonly cases: number; readonly commitments: number; readonly held: number },
  ): string | null => {
    const total = counts.attention + counts.cases + counts.commitments;
    if (total === 0) return null;
    const parts: string[] = [];
    if (counts.attention > 0) {
      parts.push(counts.attention === 1 ? "1 attention item" : `${String(counts.attention)} attention items`);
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

  const buildPersonal = async (
    caller: Caller,
    step: ActionStep,
    input: NowIn,
    outerSignal?: AbortSignal,
  ): Promise<Personal> => {
    const asOf = safeEpoch(now());
    const heldRows = listAttentionItemsPage(api.db.client, { statuses: ["held", "sending"], limit: 50 });
    const openOccasions = listOpenOccasions(api.db.client);
    const openCases = cases.list();

    const occasionById = new Map(openOccasions.map((o) => [o.occasion, o]));
    const coveredOccasions = new Set<string>();

    const attentionEntries: Array<{ readonly item: PersonalItem; readonly rank: number }> = [];
    let heldCount = 0;

    for (const row of heldRows) {
      if (row.subject.kind === "occasion") {
        const occ = occasionById.get(row.subject.occasion) ?? getOccasion(api.db.client, row.subject.occasion);
        if (occ !== undefined && isCaseKey(occ.key) && !cases.hasOpenOccasion(occ.key)) continue;
        const meta = occ === undefined ? undefined : resolveKeyMeta(occ.key);
        if (input.scope !== undefined && meta !== undefined && meta.scopeId !== input.scope) continue;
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
      const meta = resolveKeyMeta(occ.key);
      if (input.scope !== undefined && meta !== undefined && meta.scopeId !== input.scope) continue;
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

    const caseEntries: Array<{ readonly item: PersonalItem; readonly rank: number }> = openCases.map((c) => ({
      rank: c.due <= asOf ? 2 : 3,
      item: {
        kind: "case",
        id: c.case,
        text: toShort(`${c.subject} — ${c.expected}`),
        signalId: null,
        at: safeEpoch(c.due),
      },
    }));

    const commitmentEntries: Array<{ readonly item: PersonalItem; readonly rank: number }> = [];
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
              rank: com.status === "due" ? 2 : 4,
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

    const all = [...attentionEntries, ...caseEntries, ...commitmentEntries];
    all.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank <= 1) {
        if (b.item.at !== a.item.at) return b.item.at - a.item.at;
      } else {
        if (a.item.at !== b.item.at) return a.item.at - b.item.at;
      }
      return a.item.id.localeCompare(b.item.id);
    });

    const maxItems = Math.min(input.limit, 10);
    const items = all.slice(0, maxItems).map((entry) => entry.item);
    const brief = buildBrief(asOf, {
      attention: attentionEntries.length,
      cases: caseEntries.length,
      commitments: commitmentEntries.length,
      held: heldCount,
    });

    return { asOf, brief, items };
  };

  const handleNow = async (input: NowIn, ctx: ActionContext): Promise<Now> => {
    if (whoIs(ctx.caller) !== "owner") {
      throw new RinFaultError("FORBIDDEN", "Only the owner can read Rin's personal overview");
    }

    const overviewInput = {
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.since === undefined ? {} : { since: input.since }),
      limit: input.limit,
    };

    const [personal, boardResult] = await Promise.all([
      buildPersonal(ctx.caller, ctx.step, input, ctx.signal),
      callAsCallerWithTimeout<unknown>(
        ctx.caller,
        ctx.step,
        CONTINUITY_OVERVIEW_ACTION,
        overviewInput,
        overviewTimeoutMs,
        ctx.signal,
      ),
    ]);

    if (!boardResult.ok) {
      return {
        availability: "personal-only",
        personal,
        board: null,
        reason: reasonForBoardFailure(boardResult.kind),
      };
    }

    const parsedBoard = ContinuityBoard.safeParse(boardResult.value);
    if (!parsedBoard.success) {
      return {
        availability: "personal-only",
        personal,
        board: null,
        reason: "Continuity board response was invalid",
      };
    }

    return {
      availability: "ready",
      personal,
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
    const parsed = ContinuitySignalChangedEnvelope.safeParse(rawData);
    if (!parsed.success) return;
    await syncSignal(parsed.data.scopeId, parsed.data.entityId, ctx);
  });

  api.on(viewChangedType, { id: "continuity-view" }, async (rawData, ctx) => {
    const parsed = ContinuityViewChangedEnvelope.safeParse(rawData);
    if (!parsed.success) return;
    if (continuityUnavailable || parsed.data.data.sections.includes("attention")) {
      await reconcileContinuityOccasions(ctx);
    }
  });

  // ---- Lifecycle: commit watcher for `rin.now.changed`, host composition changes, startup reconcile ---------

  api.service(() => {
    serving = true;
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
          void reconcileContinuityOccasions();
        });
      }
    });

    queueMicrotask(() => {
      void reconcileContinuityOccasions();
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
    if (!proactiveDelivery) return "drop";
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
    if (api.actionMeta(String(CONTINUITY_OVERVIEW_ACTION)) === undefined) return "";
    const result = await callAsCallerWithTimeout<unknown>(
      ctx.caller,
      ctx.step,
      CONTINUITY_OVERVIEW_ACTION,
      { limit: 5 },
      briefingTimeoutMs,
      ctx.signal,
    );
    if (!result.ok) return "";
    const parsed = ContinuityBoard.safeParse(result.value);
    if (!parsed.success) return "";

    const board = parsed.data;
    const blocks: string[] = [];

    if (board.streams.items.length > 0) {
      const lines = [
        "Active Continuity workstreams:",
        ...board.streams.items.slice(0, 5).map((ws) => {
          const detail = ws.delta !== null ? ws.delta.text : ws.goal;
          return `- ${compactLine(ws.title, 80)} [${ws.state}]: ${compactLine(detail, 140)}`;
        }),
      ];
      blocks.push(lines.join("\n"));
    }

    if (board.attention.items.length > 0) {
      const lines = [
        "Visible Continuity signals:",
        ...board.attention.items.slice(0, 5).map(
          (sig) => `- [${sig.detector}] ${compactLine(sig.title, 80)}: ${compactLine(sig.why, 140)}`,
        ),
      ];
      blocks.push(lines.join("\n"));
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
