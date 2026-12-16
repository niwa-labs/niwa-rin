/**
 * Rin domain sources, glance slices, and trusted UI module manifest for `@niwa-labs/niwa/surface`.
 *
 * Pure server-side TypeScript: imports ONLY `@niwa-labs/niwa/surface/contract` (never React or `@niwa-labs/niwa/ui`).
 */

import { fileURLToPath } from "node:url";

import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { AgentTurnReplied } from "@niwa-labs/niwa/agent/records";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import type { JournalReader } from "@niwa-labs/niwa/core";
import type { DrizzleDb } from "@niwa-labs/niwa/plugin";
import { RequestAnswered } from "@niwa-labs/niwa/requests/records";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Dispose,
  type Item,
  type Measure,
  type ReadContext,
  type ReadSnapshot,
  type Severity,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { DEFAULT_CEILING, DEFAULT_QUIET, inQuietHours, minutesOf, quietEnds } from "./attention.ts";
import type { Ceiling, QuietHours } from "./attention.ts";
import type { CaseId, CaseSignal } from "./case-records.ts";
import { RIN_AGENT } from "./character.ts";
import {
  findCharterRuleByRequest,
  findSelfEditByRequest,
  getSaidWindowTimestamps,
  rinAttentionItems,
  rinCases,
  rinCharterRules,
  rinInbox,
  rinOccasions,
  rinSelfEdits,
} from "./db.ts";
import type { HoldReason, ItemId, ItemStatus, OccasionId, RuleId, Topic } from "./records.ts";

const CASE_SOON_WINDOW_MS = 60 * 60 * 1000;

function firstLine(text: string, max = 140): string {
  const line = text.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (line.length <= max) return line;
  return `${line.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function isRedactedAudience(audience: ReadContext["audience"]): boolean {
  return audience === "publicLine" || audience === "model";
}

function asRecord(data: unknown): Record<string, unknown> | undefined {
  return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
}

function authorLabel(author: TurnAuthor): string {
  if (author.kind === "owner") return "owner";
  if (author.kind === "agent") return `agent:${author.id}`;
  if (author.kind === "client") return `client:${author.id}`;
  if (author.kind === "niwa") return author.by;
  return author.kind;
}

function nextQuietStart(at: number, quiet: QuietHours): number | undefined {
  const from = minutesOf(quiet.from);
  const to = minutesOf(quiet.to);
  if (from === to) return undefined;
  if (inQuietHours(at, quiet)) return undefined;
  const day = new Date(at);
  const today = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(from / 60), from % 60).getTime();
  if (today > at) return today;
  const tomorrow = new Date(at);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return new Date(
    tomorrow.getFullYear(),
    tomorrow.getMonth(),
    tomorrow.getDate(),
    Math.floor(from / 60),
    from % 60,
  ).getTime();
}

function dedupeKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)];
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export type RinAttentionRow =
  | {
      readonly entryKind: "item";
      readonly id: ItemId;
      readonly text: string;
      readonly status: Extract<ItemStatus, "held" | "sending" | "unsure">;
      readonly until?: "contact" | "quiet-end";
      readonly why?: HoldReason;
      readonly kind?: string;
      readonly count?: number;
      readonly rule?: RuleId;
      readonly at: number;
      readonly seq: number;
      readonly redacted?: boolean;
    }
  | {
      readonly entryKind: "occasion";
      readonly id: OccasionId;
      readonly key: string;
      readonly kind: string;
      readonly text: string;
      readonly count: number;
      readonly decision?: string;
      readonly at: number;
      readonly seq: number;
      readonly redacted?: boolean;
    };

export interface RinInboxRow {
  readonly turn: string;
  readonly kind: "message" | "fact";
  readonly from: TurnAuthor;
  readonly text: string;
  readonly at: number;
  readonly seq: number;
  readonly redacted?: boolean;
}

export interface RinCaseRow {
  readonly caseId: CaseId;
  readonly subject: string;
  readonly expected: string;
  readonly due: number;
  readonly signal?: CaseSignal;
  readonly hasSignal: boolean;
  readonly by: TurnAuthor;
  readonly createdAt: number;
  readonly seq: number;
  readonly redacted?: boolean;
}

export type RinProposalRow =
  | {
      readonly proposalKind: "rule";
      readonly id: RuleId;
      readonly about: Topic;
      readonly text: string;
      readonly correctionsCount: number;
      readonly requestId?: string;
      readonly at: number;
      readonly seq: number;
      readonly redacted?: boolean;
    }
  | {
      readonly proposalKind: "self-edit";
      readonly id: string;
      readonly plugin: string;
      readonly module: string;
      readonly hash: string;
      readonly why: string;
      readonly mode: "ask" | "free";
      readonly requestId?: string;
      readonly at: number;
      readonly seq: number;
      readonly redacted?: boolean;
    };

export interface RinQuietRow {
  readonly id: "quiet";
  readonly quiet: QuietHours;
  readonly ceiling: Ceiling;
  readonly inQuietHours: boolean;
  readonly quietEnds?: number;
  readonly countSaidInWindow: number;
  readonly saidTimestamps: readonly number[];
  readonly observedAt: number;
}

// ---------------------------------------------------------------------------
// Factory options & bundle
// ---------------------------------------------------------------------------

export interface RinSurfaceOptions {
  readonly getDb: () => DrizzleDb | undefined;
  readonly getJournal?: () => JournalReader | undefined;
  readonly quiet?: QuietHours;
  readonly ceiling?: Ceiling;
  readonly uiEntry?: string;
}

export interface RinSurfaceBundle {
  readonly sources: {
    readonly attention: Source<string, RinAttentionRow, RinAttentionRow>;
    readonly inbox: Source<string, RinInboxRow, RinInboxRow>;
    readonly cases: Source<string, RinCaseRow, RinCaseRow>;
    readonly proposals: Source<string, RinProposalRow, RinProposalRow>;
    readonly quiet: Source<string, RinQuietRow, RinQuietRow>;
  };
  readonly slices: {
    readonly attention: SliceSpec<RinAttentionRow>;
    readonly inbox: SliceSpec<RinInboxRow>;
    readonly cases: SliceSpec<RinCaseRow>;
    readonly proposals: SliceSpec<RinProposalRow>;
    readonly quiet: SliceSpec<RinQuietRow>;
  };
  readonly allSources: readonly Source<any, any, any>[];
  readonly allSlices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
  /** Notify listeners when a proposal links its backing requestId without a new journal record. */
  readonly notifyProposalChanged: (id: string) => void;
}

export function createRinUiModule(entry: string = fileURLToPath(new URL("./ui/index.tsx", import.meta.url))): UiModule {
  return defineUiModule({
    id: "rin",
    entry,
    screens: [
      {
        id: "rin.now",
        title: "Rin Now",
        description: "Personal overview, active workstreams, signals, and dream review.",
        params: z.object({
          scope: z.string().optional(),
          view: z
            .enum(["now", "stream", "signal", "capsule", "dreams", "history", "lines", "attention", "changes"])
            .optional(),
          id: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["rin.now", "rin.overview"],
      },
      {
        id: "rin.attention",
        title: "Rin Attention",
        description: "Held notices, unconfirmed deliveries, open occasions, and delivery history.",
        params: z.object({
          item: z.string().optional(),
          occasion: z.string().optional(),
          status: z.enum(["held", "sending", "unsure", "said", "brought", "dropped", "dismissed"]).optional(),
        }),
        owns: "rin.attention",
        layouts: ["full", "pane", "card"],
        commands: ["rin.attention.list", "rin.attention.dismiss"],
      },
      {
        id: "rin.inbox",
        title: "Rin Inbox",
        description: "Conversation with Rin and pending inbox turns.",
        params: z.object({
          turn: z.string().optional(),
          tab: z.enum(["conversation", "turns"]).optional(),
        }),
        owns: "rin.inbox",
        layouts: ["full", "pane"],
        commands: ["rin.conversation", "rin.inbox", "agent.tell"],
      },
      {
        id: "rin.cases",
        title: "Rin Cases",
        description: "Open follow-up cases with deadlines and auto-close signals.",
        params: z.object({
          case: z.string().optional(),
        }),
        owns: "rin.case",
        layouts: ["full", "pane"],
        commands: ["rin.case.list", "rin.case.track", "rin.case.close"],
      },
      {
        id: "rin.charter",
        title: "Rin Charter",
        description: "Charter rules, owner corrections, self-edit proposals, and installed Rin modules.",
        params: z.object({
          tab: z.enum(["rules", "corrections", "self-edits", "about"]).optional(),
          rule: z.string().optional(),
          edit: z.string().optional(),
        }),
        owns: "rin.rule",
        layouts: ["full", "pane"],
        commands: ["rin.charter", "rin.charter.propose", "rin.charter.retire", "rin.self.history"],
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Source & Slice builders
// ---------------------------------------------------------------------------

const ACTIVE_ATTENTION_STATUSES = ["held", "sending", "unsure"] as const;
const ACTIVE_SELF_EDIT_STATUSES = ["pending", "proposed"] as const;

export function createRinSurface(options: RinSurfaceOptions): RinSurfaceBundle {
  const { getDb, getJournal } = options;
  const quiet = options.quiet ?? DEFAULT_QUIET;
  const ceiling = options.ceiling ?? DEFAULT_CEILING;

  // ---- 1. rin.attention ----------------------------------------------------

  const queryAttentionItems = (client: DrizzleDb, ids?: readonly string[]): RinAttentionRow[] => {
    const conditions = [inArray(rinAttentionItems.status, [...ACTIVE_ATTENTION_STATUSES])];
    if (ids !== undefined) {
      if (ids.length === 0) return [];
      conditions.push(inArray(rinAttentionItems.item, [...ids]));
    }
    return client
      .select({
        item: rinAttentionItems.item,
        text: rinAttentionItems.text,
        status: rinAttentionItems.status,
        until: rinAttentionItems.until,
        why: rinAttentionItems.why,
        rule: rinAttentionItems.rule,
        at: rinAttentionItems.at,
        seq: rinAttentionItems.seq,
        occasionKind: rinOccasions.kind,
        occasionCount: rinOccasions.count,
      })
      .from(rinAttentionItems)
      .leftJoin(
        rinOccasions,
        and(eq(rinAttentionItems.subjectKind, "occasion"), eq(rinOccasions.occasion, rinAttentionItems.subjectId)),
      )
      .where(and(...conditions))
      .orderBy(desc(rinAttentionItems.at), desc(rinAttentionItems.seq), desc(rinAttentionItems.item))
      .all()
      .map((row) => ({
        entryKind: "item" as const,
        id: row.item as ItemId,
        text: row.text,
        status: row.status as Extract<ItemStatus, "held" | "sending" | "unsure">,
        ...(row.until === null ? {} : { until: row.until as "contact" | "quiet-end" }),
        ...(row.why === null ? {} : { why: row.why as HoldReason }),
        ...(row.occasionKind === null ? {} : { kind: row.occasionKind }),
        ...(row.occasionCount === null ? {} : { count: row.occasionCount }),
        ...(row.rule === null ? {} : { rule: row.rule as RuleId }),
        at: row.at,
        seq: row.seq,
      }));
  };

  const queryOpenOccasions = (client: DrizzleDb, ids?: readonly string[]): RinAttentionRow[] => {
    const conditions = [eq(rinOccasions.status, "open")];
    if (ids !== undefined) {
      if (ids.length === 0) return [];
      conditions.push(inArray(rinOccasions.occasion, [...ids]));
    }
    return client
      .select()
      .from(rinOccasions)
      .where(and(...conditions))
      .orderBy(desc(rinOccasions.at), desc(rinOccasions.seq), desc(rinOccasions.occasion))
      .all()
      .filter((row) => row.decision === null || row.decision === "note")
      .map((row) => ({
        entryKind: "occasion" as const,
        id: row.occasion as OccasionId,
        key: row.key,
        kind: row.kind,
        text: row.text,
        count: row.count,
        ...(row.decision === null ? {} : { decision: row.decision }),
        at: row.at,
        seq: row.seq,
      }));
  };

  const attentionSource = defineSource<string, RinAttentionRow, RinAttentionRow>({
    id: "rin.attention",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;

      for (const rec of commit.records) {
        if (!rec.type.startsWith("rin.attention.") && !rec.type.startsWith("rin.occasion.")) continue;
        const data = asRecord(rec.data);
        if (data === undefined) {
          needsReset = true;
          continue;
        }
        if (rec.type.startsWith("rin.occasion.")) {
          if (typeof data["occasion"] === "string") {
            keys.push(data["occasion"]);
            if (rec.type === "rin.occasion.ended") {
              const db = getDb();
              if (db !== undefined) {
                const dropped = db
                  .select({ item: rinAttentionItems.item })
                  .from(rinAttentionItems)
                  .where(
                    and(
                      eq(rinAttentionItems.subjectKind, "occasion"),
                      eq(rinAttentionItems.subjectId, data["occasion"]),
                    ),
                  )
                  .all();
                for (const row of dropped) keys.push(row.item);
              } else {
                needsReset = true;
              }
            }
          } else if (rec.type !== "rin.occasion.ignored") {
            needsReset = true;
          }
          continue;
        }

        // rin.attention.*
        if (rec.type === "rin.attention.brought") {
          const items = data["items"];
          if (Array.isArray(items)) {
            for (const id of items) {
              if (typeof id === "string") keys.push(id);
            }
          } else {
            needsReset = true;
          }
          continue;
        }
        let matchedAny = false;
        if (typeof data["item"] === "string") {
          keys.push(data["item"]);
          matchedAny = true;
        }
        if (typeof data["occasion"] === "string") {
          keys.push(data["occasion"]);
          matchedAny = true;
        }
        const subject = asRecord(data["subject"]);
        if (subject?.["kind"] === "occasion" && typeof subject["occasion"] === "string") {
          keys.push(subject["occasion"]);
          matchedAny = true;
        }
        if (!matchedAny && rec.type !== "rin.attention.decided") {
          needsReset = true;
        }
      }

      if (needsReset) return [{ kind: "reset" }];
      const unique = dedupeKeys(keys);
      return unique.length === 0 ? [] : [{ kind: "keys", keys: unique }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<RinAttentionRow> {
      const db = getDb();
      if (db === undefined) return { rows: [], rev: String(at.seq), observedAt: at.at };
      const rows = [...queryAttentionItems(db), ...queryOpenOccasions(db)];
      return { rows, rev: String(at.seq), observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<RinAttentionRow> {
      const db = getDb();
      if (db === undefined || keys.length === 0) return { rows: [], rev: String(at.seq), observedAt: at.at };
      const itemIds = keys.filter((k) => k.startsWith("att-"));
      const occIds = keys.filter((k) => k.startsWith("occ-"));
      const rows = [...queryAttentionItems(db, itemIds), ...queryOpenOccasions(db, occIds)];
      return { rows, rev: String(at.seq), observedAt: at.at };
    },
    visible(auth: ReadContext, row: RinAttentionRow): RinAttentionRow | null {
      if (!auth.isOwner && !auth.canCall("rin.attention.list")) return null;
      if (!isRedactedAudience(auth.audience)) return row;
      if (row.entryKind === "item") {
        const redactedText =
          row.status === "unsure"
            ? "Rin notice (delivery unconfirmed)"
            : row.status === "sending"
              ? "Rin notice (sending)"
              : "Rin notice (held)";
        return {
          entryKind: "item",
          id: row.id,
          text: redactedText,
          status: row.status,
          ...(row.until === undefined ? {} : { until: row.until }),
          ...(row.why === undefined ? {} : { why: row.why }),
          ...(row.count === undefined ? {} : { count: row.count }),
          at: row.at,
          seq: row.seq,
          redacted: true,
        };
      }
      return {
        entryKind: "occasion",
        id: row.id,
        key: row.kind,
        kind: row.kind,
        text: "Rin open occasion",
        count: row.count,
        ...(row.decision === undefined ? {} : { decision: row.decision }),
        at: row.at,
        seq: row.seq,
        redacted: true,
      };
    },
  });

  const attentionSlice = defineSlice<RinAttentionRow>({
    id: "rin.attention",
    source: attentionSource,
    title: "Rin Attention",
    more: target.screen("rin.attention"),
    scopeMode: "global",
    globalUrgent: true,
    project(row: RinAttentionRow): Item {
      const measures: Measure[] = [];
      if (row.count !== undefined && row.count > 1) {
        measures.push({ kind: "count", value: row.count, label: "occurrences" });
      }
      measures.push({ kind: "time", at: row.at, meaning: "since" });

      if (row.entryKind === "item") {
        const severity: Severity = row.status === "unsure" ? "act" : "notice";
        const subtitle = row.redacted
          ? row.status
          : [row.kind, row.why ?? row.status].filter(Boolean).join(" · ") || undefined;
        return {
          id: `rin.attention:${row.id}`,
          subject: { kind: "rin.attention", id: row.id },
          severity,
          short: row.redacted ? row.text : firstLine(row.text, 72),
          title: row.redacted ? row.text : firstLine(row.text, 140),
          ...(subtitle === undefined ? {} : { subtitle }),
          origin: "agent",
          measures,
          open: target.screen("rin.attention", { item: row.id }),
          commands: ["rin.attention.dismiss"],
          slice: "rin.attention",
          sortAt: row.at,
        };
      }

      const severity: Severity = row.decision === "note" ? "info" : "notice";
      const subtitle = row.redacted ? row.kind : `${row.kind}${row.decision ? ` · ${row.decision}` : ""}`;
      return {
        id: `rin.attention:${row.id}`,
        subject: { kind: "rin.occasion", id: row.id },
        severity,
        short: row.redacted ? row.text : firstLine(row.text, 72),
        title: row.redacted ? row.text : firstLine(row.text, 140),
        subtitle,
        origin: "system",
        measures,
        open: target.screen("rin.attention", { occasion: row.id }),
        commands: ["rin.attend"],
        slice: "rin.attention",
        sortAt: row.at,
      };
    },
  });

  // ---- 2. rin.inbox --------------------------------------------------------

  const queryUndecidedInbox = (client: DrizzleDb, turns?: readonly string[]): RinInboxRow[] => {
    const conditions = [eq(rinInbox.decided, false)];
    if (turns !== undefined) {
      if (turns.length === 0) return [];
      conditions.push(inArray(rinInbox.turn, [...turns]));
    }
    return client
      .select()
      .from(rinInbox)
      .where(and(...conditions))
      .orderBy(desc(rinInbox.seq), desc(rinInbox.turn))
      .all()
      .map((row) => ({
        turn: row.turn,
        kind: row.kind as "message" | "fact",
        from: JSON.parse(row.authorJson) as TurnAuthor,
        text: row.text,
        at: row.at,
        seq: row.seq,
      }));
  };

  const inboxSource = defineSource<string, RinInboxRow, RinInboxRow>({
    id: "rin.inbox",
    warmPartitions: ["default"],
    key: (row) => row.turn,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;

      for (const rec of commit.records) {
        if (rec.type.startsWith("agent.turn.")) {
          const data = asRecord(rec.data);
          if (data === undefined) {
            needsReset = true;
            continue;
          }
          if (typeof data["agent"] === "string" && data["agent"] !== RIN_AGENT) continue;
          if (typeof data["turn"] === "string") {
            keys.push(data["turn"]);
          } else {
            needsReset = true;
          }
          continue;
        }
        if (rec.type === "rin.attention.decided") {
          const data = asRecord(rec.data);
          const subject = asRecord(data?.["subject"]);
          if (subject?.["kind"] === "turn" && typeof subject["turn"] === "string") {
            keys.push(subject["turn"]);
          }
        }
      }

      if (needsReset) return [{ kind: "reset" }];
      const unique = dedupeKeys(keys);
      return unique.length === 0 ? [] : [{ kind: "keys", keys: unique }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<RinInboxRow> {
      const db = getDb();
      if (db === undefined) return { rows: [], rev: String(at.seq), observedAt: at.at };
      return { rows: queryUndecidedInbox(db), rev: String(at.seq), observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<RinInboxRow> {
      const db = getDb();
      if (db === undefined || keys.length === 0) return { rows: [], rev: String(at.seq), observedAt: at.at };
      return { rows: queryUndecidedInbox(db, keys), rev: String(at.seq), observedAt: at.at };
    },
    visible(auth: ReadContext, row: RinInboxRow): RinInboxRow | null {
      if (!auth.isOwner && !auth.canCall("rin.inbox")) return null;
      if (!isRedactedAudience(auth.audience)) return row;
      return {
        turn: row.turn,
        kind: row.kind,
        from: row.from.kind === "owner" ? { kind: "owner" } : { kind: "niwa", by: row.from.kind },
        text: row.kind === "message" ? "Rin inbox message" : "Rin inbox fact",
        at: row.at,
        seq: row.seq,
        redacted: true,
      };
    },
  });

  const inboxSlice = defineSlice<RinInboxRow>({
    id: "rin.inbox",
    source: inboxSource,
    title: "Rin Inbox",
    more: target.screen("rin.inbox", { tab: "turns" }),
    scopeMode: "global",
    project(row: RinInboxRow): Item {
      const origin =
        row.from.kind === "owner" ? "external" : row.from.kind === "agent" ? "agent" : "system";
      return {
        id: `rin.inbox:${row.turn}`,
        subject: { kind: "rin.inbox", id: row.turn },
        severity: row.kind === "message" ? "notice" : "info",
        short: row.redacted ? row.text : firstLine(row.text, 72),
        title: row.redacted ? row.text : firstLine(row.text, 140),
        subtitle: row.redacted ? row.kind : `${row.kind} · ${authorLabel(row.from)}`,
        origin,
        measures: [{ kind: "time", at: row.at, meaning: "since" }],
        open: target.screen("rin.inbox", { turn: row.turn, tab: "turns" }),
        commands: ["rin.attend"],
        slice: "rin.inbox",
        sortAt: row.at,
      };
    },
  });

  // ---- 3. rin.cases --------------------------------------------------------

  const isCaseSignalSatisfied = (signal: CaseSignal | undefined, reader: JournalReader | undefined): boolean => {
    if (signal === undefined || reader === undefined) return false;
    if (signal.kind === "request-answered") {
      return reader.find({ type: RequestAnswered.name, field: "id", equals: signal.request }).some((row) => {
        const parsed = RequestAnswered.schema.safeParse(row.data);
        return parsed.success && !("cancelled" in parsed.data.answer);
      });
    }
    return reader.find({ type: AgentTurnReplied.name, field: "turn", equals: signal.turn }).some((row) => {
      const parsed = AgentTurnReplied.schema.safeParse(row.data);
      return parsed.success && parsed.data.agent === signal.agent;
    });
  };

  const queryOpenCases = (
    client: DrizzleDb,
    reader: JournalReader | undefined,
    ids?: readonly string[],
  ): RinCaseRow[] => {
    const conditions = [eq(rinCases.status, "open")];
    if (ids !== undefined) {
      if (ids.length === 0) return [];
      conditions.push(inArray(rinCases.caseId, [...ids]));
    }
    return client
      .select()
      .from(rinCases)
      .where(and(...conditions))
      .orderBy(asc(rinCases.due), asc(rinCases.caseId))
      .all()
      .flatMap((row) => {
        const signal = row.signalJson === null ? undefined : (JSON.parse(row.signalJson) as CaseSignal);
        if (isCaseSignalSatisfied(signal, reader)) return [];
        return [
          {
            caseId: row.caseId as CaseId,
            subject: row.subject,
            expected: row.expected,
            due: row.due,
            ...(signal === undefined ? {} : { signal }),
            hasSignal: signal !== undefined,
            by: JSON.parse(row.byJson) as TurnAuthor,
            createdAt: row.createdAt,
            seq: row.seq,
          },
        ];
      });
  };

  const caseNextChangeAt = (row: Pick<RinCaseRow, "due">, now: number): number | undefined => {
    const soonAt = row.due - CASE_SOON_WINDOW_MS;
    if (now < soonAt) return soonAt;
    if (now < row.due) return row.due;
    return undefined;
  };

  const casesSource = defineSource<string, RinCaseRow, RinCaseRow>({
    id: "rin.cases",
    warmPartitions: ["default"],
    key: (row) => row.caseId,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;

      for (const rec of commit.records) {
        if (rec.type.startsWith("rin.case.")) {
          const data = asRecord(rec.data);
          if (typeof data?.["case"] === "string") {
            keys.push(data["case"]);
          } else {
            needsReset = true;
          }
          continue;
        }
        if (rec.type === "request.answered") {
          const data = asRecord(rec.data);
          if (typeof data?.["id"] !== "string") {
            needsReset = true;
            continue;
          }
          const db = getDb();
          if (db === undefined) {
            needsReset = true;
            continue;
          }
          const matched = db
            .select({ caseId: rinCases.caseId })
            .from(rinCases)
            .where(and(eq(rinCases.signalKind, "request-answered"), eq(rinCases.signalRequest, data["id"])))
            .all();
          for (const row of matched) keys.push(row.caseId);
          continue;
        }
        if (rec.type === "agent.turn.replied") {
          const data = asRecord(rec.data);
          if (typeof data?.["turn"] !== "string" || typeof data?.["agent"] !== "string") {
            needsReset = true;
            continue;
          }
          const db = getDb();
          if (db === undefined) {
            needsReset = true;
            continue;
          }
          const matched = db
            .select({ caseId: rinCases.caseId })
            .from(rinCases)
            .where(
              and(
                eq(rinCases.signalKind, "agent-replied"),
                eq(rinCases.signalTurn, data["turn"]),
                eq(rinCases.signalAgent, data["agent"]),
              ),
            )
            .all();
          for (const row of matched) keys.push(row.caseId);
        }
      }

      if (needsReset) return [{ kind: "reset" }];
      const unique = dedupeKeys(keys);
      return unique.length === 0 ? [] : [{ kind: "keys", keys: unique }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<RinCaseRow> {
      const db = getDb();
      if (db === undefined) return { rows: [], rev: String(at.seq), observedAt: at.at };
      const reader = at.journal ?? getJournal?.();
      return { rows: queryOpenCases(db, reader), rev: String(at.seq), observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<RinCaseRow> {
      const db = getDb();
      if (db === undefined || keys.length === 0) return { rows: [], rev: String(at.seq), observedAt: at.at };
      const reader = at.journal ?? getJournal?.();
      return { rows: queryOpenCases(db, reader, keys), rev: String(at.seq), observedAt: at.at };
    },
    visible(auth: ReadContext, row: RinCaseRow): RinCaseRow | null {
      if (!auth.isOwner && !auth.canCall("rin.case.list")) return null;
      if (!isRedactedAudience(auth.audience)) return row;
      return {
        caseId: row.caseId,
        subject: "Rin follow-up case",
        expected: "",
        due: row.due,
        hasSignal: row.hasSignal,
        by: { kind: "niwa", by: "rin" },
        createdAt: row.createdAt,
        seq: row.seq,
        redacted: true,
      };
    },
    nextChangeAt: (row, now) => caseNextChangeAt(row, now),
  });

  const casesSlice = defineSlice<RinCaseRow>({
    id: "rin.cases",
    source: casesSource,
    title: "Rin Cases",
    more: target.screen("rin.cases"),
    scopeMode: "global",
    globalUrgent: true,
    project(row: RinCaseRow, ctx: SliceContext): Item {
      const overdue = ctx.now >= row.due;
      const approaching = !overdue && ctx.now >= row.due - CASE_SOON_WINDOW_MS;
      const severity: Severity = overdue ? "act" : approaching ? "notice" : "info";
      const nextChangeAt = caseNextChangeAt(row, ctx.now);
      return {
        id: `rin.cases:${row.caseId}`,
        subject: { kind: "rin.case", id: row.caseId },
        severity,
        short: row.redacted ? (overdue ? "Rin case overdue" : "Rin case open") : firstLine(row.subject, 72),
        title: row.redacted ? (overdue ? "Overdue follow-up case" : "Open follow-up case") : firstLine(row.subject, 140),
        ...(row.redacted ? {} : { subtitle: `Waiting: ${firstLine(row.expected, 140)}` }),
        origin: row.by.kind === "owner" ? "external" : "agent",
        measures: [{ kind: "time", at: row.due, meaning: "due" }],
        open: target.screen("rin.cases", { case: row.caseId }),
        commands: ["rin.case.close"],
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
        slice: "rin.cases",
        sortAt: row.due,
      };
    },
  });

  // ---- 4. rin.proposals ----------------------------------------------------

  let proposalGen = 0;
  const proposalListeners = new Set<(event: Change<string>, generation: number) => void>();

  const notifyProposalChanged = (id: string): void => {
    proposalGen += 1;
    const event: Change<string> = { kind: "keys", keys: [id] };
    for (const emit of proposalListeners) {
      emit(event, proposalGen);
    }
  };

  const queryProposedRules = (client: DrizzleDb, ids?: readonly string[]): RinProposalRow[] => {
    const conditions = [eq(rinCharterRules.status, "proposed")];
    if (ids !== undefined) {
      if (ids.length === 0) return [];
      conditions.push(inArray(rinCharterRules.rule, [...ids]));
    }
    return client
      .select()
      .from(rinCharterRules)
      .where(and(...conditions))
      .orderBy(asc(rinCharterRules.seq), asc(rinCharterRules.rule))
      .all()
      .map((row) => {
        const corrections = JSON.parse(row.correctionsJson) as unknown[];
        return {
          proposalKind: "rule" as const,
          id: row.rule as RuleId,
          about: row.about,
          text: row.text,
          correctionsCount: corrections.length,
          ...(row.requestId === null || row.requestId === "" ? {} : { requestId: row.requestId }),
          at: row.at,
          seq: row.seq,
        };
      });
  };

  const queryProposedSelfEdits = (client: DrizzleDb, ids?: readonly string[]): RinProposalRow[] => {
    const conditions = [inArray(rinSelfEdits.status, [...ACTIVE_SELF_EDIT_STATUSES])];
    if (ids !== undefined) {
      if (ids.length === 0) return [];
      conditions.push(inArray(rinSelfEdits.edit, [...ids]));
    }
    return client
      .select()
      .from(rinSelfEdits)
      .where(and(...conditions))
      .orderBy(desc(rinSelfEdits.at), desc(rinSelfEdits.edit))
      .all()
      .map((row) => ({
        proposalKind: "self-edit" as const,
        id: row.edit,
        plugin: row.plugin,
        module: row.module,
        hash: row.hash,
        why: row.why,
        mode: row.mode as "ask" | "free",
        ...(row.requestId === null || row.requestId === "" ? {} : { requestId: row.requestId }),
        at: row.at,
        seq: row.seq,
      }));
  };

  const proposalsSource = defineSource<string, RinProposalRow, RinProposalRow>({
    id: "rin.proposals",
    warmPartitions: ["default"],
    key: (row) => row.id,
    generation: () => proposalGen,
    listen(emit): Dispose {
      proposalListeners.add(emit);
      return () => {
        proposalListeners.delete(emit);
      };
    },
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;

      for (const rec of commit.records) {
        if (rec.type.startsWith("rin.charter.")) {
          const data = asRecord(rec.data);
          if (typeof data?.["rule"] === "string") {
            keys.push(data["rule"]);
          } else if (rec.type !== "rin.charter.due") {
            needsReset = true;
          }
          continue;
        }
        if (rec.type.startsWith("rin.self-edit.")) {
          const data = asRecord(rec.data);
          if (typeof data?.["edit"] === "string") {
            keys.push(data["edit"]);
          } else {
            needsReset = true;
          }
          continue;
        }
        if (rec.type === "request.created") {
          const data = asRecord(rec.data);
          const questionName = data?.["question"];
          if (questionName === "rin.charter.confirm" || questionName === "rin.self-edit.confirm") {
            needsReset = true;
          }
          continue;
        }
        if (
          rec.type === "request.answered" ||
          rec.type === "request.cancelled" ||
          rec.type === "request.expired"
        ) {
          const data = asRecord(rec.data);
          if (typeof data?.["id"] !== "string") continue;
          const db = getDb();
          if (db === undefined) continue;
          const ruleRow = findCharterRuleByRequest(db, data["id"]);
          if (ruleRow !== undefined) keys.push(ruleRow.rule);
          const editRow = findSelfEditByRequest(db, data["id"]);
          if (editRow !== undefined) keys.push(editRow.edit);
        }
      }

      if (needsReset) return [{ kind: "reset" }];
      const unique = dedupeKeys(keys);
      return unique.length === 0 ? [] : [{ kind: "keys", keys: unique }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<RinProposalRow> {
      const db = getDb();
      const rev = `${String(at.seq)}:${String(proposalGen)}`;
      if (db === undefined) return { rows: [], rev, observedAt: at.at };
      return {
        rows: [...queryProposedRules(db), ...queryProposedSelfEdits(db)],
        rev,
        observedAt: at.at,
      };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<RinProposalRow> {
      const db = getDb();
      const rev = `${String(at.seq)}:${String(proposalGen)}`;
      if (db === undefined || keys.length === 0) return { rows: [], rev, observedAt: at.at };
      const ruleIds = keys.filter((k) => k.startsWith("rule-"));
      const editIds = keys.filter((k) => k.startsWith("edit-"));
      const otherIds = keys.filter((k) => !k.startsWith("rule-") && !k.startsWith("edit-"));
      return {
        rows: [
          ...queryProposedRules(db, [...ruleIds, ...otherIds]),
          ...queryProposedSelfEdits(db, [...editIds, ...otherIds]),
        ],
        rev,
        observedAt: at.at,
      };
    },
    visible(auth: ReadContext, row: RinProposalRow): RinProposalRow | null {
      if (row.proposalKind === "self-edit") {
        if (!auth.isOwner && !auth.canCall("rin.self.history")) return null;
        if (!isRedactedAudience(auth.audience)) return row;
        return {
          proposalKind: "self-edit",
          id: row.id,
          plugin: "rin/*",
          module: "",
          hash: row.hash,
          why: "Proposed Rin module edit",
          mode: row.mode,
          ...(row.requestId === undefined ? {} : { requestId: row.requestId }),
          at: row.at,
          seq: row.seq,
          redacted: true,
        };
      }
      if (!auth.isOwner && !auth.canCall("rin.charter")) return null;
      if (!isRedactedAudience(auth.audience)) return row;
      return {
        proposalKind: "rule",
        id: row.id,
        about: "charter",
        text: "Proposed charter rule",
        correctionsCount: row.correctionsCount,
        ...(row.requestId === undefined ? {} : { requestId: row.requestId }),
        at: row.at,
        seq: row.seq,
        redacted: true,
      };
    },
  });

  const proposalsSlice = defineSlice<RinProposalRow>({
    id: "rin.proposals",
    source: proposalsSource,
    title: "Rin Proposals",
    more: target.screen("rin.charter", { tab: "rules" }),
    scopeMode: "global",
    globalUrgent: true,
    project(row: RinProposalRow): Item {
      const decisionKey = row.requestId !== undefined ? `request:${row.requestId}` : undefined;
      const measures: Measure[] = [{ kind: "time", at: row.at, meaning: "since" }];

      if (row.proposalKind === "rule") {
        return {
          id: `rin.proposals:${row.id}`,
          subject: { kind: "rin.rule", id: row.id },
          ...(decisionKey === undefined ? {} : { decisionKey }),
          severity: "act",
          short: row.redacted ? "Charter rule proposal" : `Charter (${row.about}): ${firstLine(row.text, 64)}`,
          title: row.redacted ? "Proposed charter rule awaiting confirmation" : firstLine(row.text, 140),
          ...(row.redacted
            ? {}
            : { subtitle: `about ${row.about} · ${String(row.correctionsCount)} corrections` }),
          origin: "agent",
          measures,
          open: target.screen("rin.charter", { tab: "rules", rule: row.id }),
          commands: ["rin.charter.retire"],
          slice: "rin.proposals",
          sortAt: row.at,
        };
      }

      return {
        id: `rin.proposals:${row.id}`,
        subject: { kind: "rin.self-edit", id: row.id },
        ...(decisionKey === undefined ? {} : { decisionKey }),
        severity: "act",
        short: row.redacted ? "Rin module proposal" : `Install ${row.plugin}: ${firstLine(row.why, 64)}`,
        title: row.redacted ? "Proposed Rin module install awaiting confirmation" : `Install ${row.plugin}`,
        ...(row.redacted ? {} : { subtitle: `${firstLine(row.why, 120)} · ${row.hash.slice(0, 12)}` }),
        origin: "agent",
        measures,
        open: target.screen("rin.charter", { tab: "self-edits", edit: row.id }),
        commands: [],
        slice: "rin.proposals",
        sortAt: row.at,
      };
    },
  });

  // ---- 5. rin.quiet --------------------------------------------------------

  const computeQuietState = (row: RinQuietRow, now: number) => {
    const activeQuiet = inQuietHours(now, row.quiet);
    const endsAt = quietEnds(now, row.quiet);
    const activeSaid = row.saidTimestamps.filter((ts) => ts <= now && ts > now - row.ceiling.windowMs);
    const used = activeSaid.length;
    const oldestSaid = activeSaid.length > 0 ? Math.min(...activeSaid) : undefined;
    const windowResetAt = oldestSaid === undefined ? undefined : oldestSaid + row.ceiling.windowMs;
    const quietTransitionAt = activeQuiet ? endsAt : nextQuietStart(now, row.quiet);

    let nextChangeAt: number | undefined;
    for (const candidate of [quietTransitionAt, windowResetAt]) {
      if (candidate !== undefined && candidate > now) {
        if (nextChangeAt === undefined || candidate < nextChangeAt) {
          nextChangeAt = candidate;
        }
      }
    }

    return { activeQuiet, endsAt, used, windowResetAt, nextChangeAt };
  };

  const buildQuietRow = (atMs: number): RinQuietRow => {
    const db = getDb();
    const saidTimestamps = db === undefined ? [] : getSaidWindowTimestamps(db, atMs, ceiling.windowMs);
    const activeQuiet = inQuietHours(atMs, quiet);
    const endsAt = quietEnds(atMs, quiet);
    return {
      id: "quiet",
      quiet,
      ceiling,
      inQuietHours: activeQuiet,
      ...(endsAt === undefined ? {} : { quietEnds: endsAt }),
      countSaidInWindow: saidTimestamps.length,
      saidTimestamps,
      observedAt: atMs,
    };
  };

  const quietSource = defineSource<string, RinQuietRow, RinQuietRow>({
    id: "rin.quiet",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      for (const rec of commit.records) {
        if (rec.type === "rin.attention.sending" || rec.type === "rin.attention.said") {
          return [{ kind: "keys", keys: ["quiet"] }];
        }
        if (rec.type === "timer.fired") {
          const data = asRecord(rec.data);
          if (data?.["timer"] === "rin-quiet-end") {
            return [{ kind: "keys", keys: ["quiet"] }];
          }
        }
      }
      return [];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<RinQuietRow> {
      return { rows: [buildQuietRow(at.at)], rev: String(at.seq), observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<RinQuietRow> {
      if (!keys.includes("quiet")) return { rows: [], rev: String(at.seq), observedAt: at.at };
      return { rows: [buildQuietRow(at.at)], rev: String(at.seq), observedAt: at.at };
    },
    visible(auth: ReadContext, row: RinQuietRow): RinQuietRow | null {
      if (!auth.isOwner && !auth.canCall("rin.context") && !auth.canCall("rin.attention.list")) {
        return null;
      }
      return row;
    },
    nextChangeAt(row, now) {
      return computeQuietState(row, now).nextChangeAt;
    },
  });

  const quietSlice = defineSlice<RinQuietRow>({
    id: "rin.quiet",
    source: quietSource,
    title: "Rin Quiet Hours & Ceiling",
    more: target.screen("rin.attention"),
    scopeMode: "global",
    project(row: RinQuietRow, ctx: SliceContext): Item {
      const { activeQuiet, endsAt, used, windowResetAt, nextChangeAt } = computeQuietState(row, ctx.now);
      const limit = row.ceiling.count;
      const ceilingReached = used >= limit;

      const measures: Measure[] = [
        { kind: "capacity", used, limit, unit: "notices", label: "ceiling" },
      ];
      if (activeQuiet && endsAt !== undefined) {
        measures.push({ kind: "time", at: endsAt, meaning: "reset", label: "quiet ends" });
      } else if (used > 0 && windowResetAt !== undefined) {
        measures.push({ kind: "time", at: windowResetAt, meaning: "reset", label: "window reset" });
      }

      const severity: Severity = ceilingReached ? "notice" : activeQuiet ? "info" : "quiet";
      const short =
        activeQuiet && ceilingReached
          ? "Quiet · ceiling reached"
          : activeQuiet
            ? "Quiet hours"
            : ceilingReached
              ? "Ceiling reached"
              : `Rin awake (${String(used)}/${String(limit)})`;
      const title = activeQuiet
        ? `Quiet hours (${row.quiet.from}–${row.quiet.to})`
        : ceilingReached
          ? `Proactive notice ceiling reached (${String(used)}/${String(limit)})`
          : `Rin active (${String(used)}/${String(limit)} notices)`;
      const subtitle =
        activeQuiet && endsAt !== undefined
          ? `Proactive notices held until ${row.quiet.to}`
          : `${String(Math.max(0, limit - used))} of ${String(limit)} proactive notices remaining`;

      return {
        id: "rin.quiet:quiet",
        subject: { kind: "rin.quiet", id: "quiet" },
        severity,
        short,
        title,
        subtitle,
        origin: "system",
        measures,
        open: target.screen("rin.attention"),
        commands: [],
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
        slice: "rin.quiet",
        sortAt: ctx.now,
      };
    },
  });

  const uiModule = createRinUiModule(options.uiEntry);

  return {
    sources: {
      attention: attentionSource,
      inbox: inboxSource,
      cases: casesSource,
      proposals: proposalsSource,
      quiet: quietSource,
    },
    slices: {
      attention: attentionSlice,
      inbox: inboxSlice,
      cases: casesSlice,
      proposals: proposalsSlice,
      quiet: quietSlice,
    },
    allSources: [attentionSource, inboxSource, casesSource, proposalsSource, quietSource],
    allSlices: [attentionSlice, inboxSlice, casesSlice, proposalsSlice, quietSlice],
    uiModule,
    notifyProposalChanged,
  };
}
