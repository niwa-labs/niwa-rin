import { AgentTurnReplied } from "@niwa-labs/niwa/agent/records";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import { ValidationError, action, actionRef, decodeCursor, encodeCursor, hashCursorFilter } from "@niwa-labs/niwa/core";
import type { Caller, HandlerContext, JournalReader, StoredRecord } from "@niwa-labs/niwa/core";
import type { ActionDbTransaction, DrizzleDb, PluginApi } from "@niwa-labs/niwa/plugin";
import { RequestAnswered } from "@niwa-labs/niwa/requests/records";
import { SLEEP_NEEDS, SleepRequested, TimerSlept, timerSleepRequest } from "@niwa-labs/niwa/timer";
import { z } from "zod";

import { CaseClosed, CaseId, CaseTracked, rinCaseClose, rinCaseList, rinCaseTrack } from "./case-records.ts";
import type { CaseSignal } from "./case-records.ts";
import { findOpenCasesByRequest, findOpenCasesByTurn, getCase, listOpenCases, listOpenCasesPage, writeCaseClosed, writeCaseTracked, writeOccasionEnded } from "./db.ts";
import type { CaseRow } from "./db.ts";
import { OccasionEnded } from "./records.ts";

const CASE_KEY_PREFIX = "rin:case:";
export const caseKey = (id: CaseId): string => `${CASE_KEY_PREFIX}${id}`;
export const isCaseKey = (key: string): boolean => key.startsWith(CASE_KEY_PREFIX);
const moduleAuthor = { kind: "niwa", by: "rin.case" } as const;

type Tracked = z.output<typeof CaseTracked.schema>;
type Closed = z.output<typeof CaseClosed.schema>;
type Closing = readonly [typeof CaseClosed] | readonly [typeof CaseClosed, typeof OccasionEnded];

interface Cases {
  journal: () => JournalReader | undefined;
  serially: <T>(work: () => Promise<T>) => Promise<T>;
  checkCaller: (caller: Caller) => TurnAuthor;
  makeId: (seed: string) => CaseId;
  unknownCase: (caseId: CaseId) => Error;
  openOccasion: (ctx: HandlerContext, item: Tracked) => Promise<void>;
  endingOccasion: (id: CaseId, client?: DrizzleDb) => z.output<typeof OccasionEnded.schema> | undefined;
  requireHandler: (caller: Caller) => void;
}

const rinInternalCaseClose = actionRef("rin.internal.case.close", {
  description: "Internal handler action to close a case atomically.",
  internal: true,
  input: CaseClosed.schema,
  output: z.object({ case: CaseId }),
});

const DEFAULT_CASE_LIMIT = 10;
const CaseCursorSchema = z.object({ due: z.number().int(), case: CaseId });

export function installCases(api: PluginApi, dependencies: Cases) {
  const { journal, serially, checkCaller, makeId, unknownCase, openOccasion, endingOccasion, requireHandler } = dependencies;
  api.declare(CaseTracked, CaseClosed);
  api.needs({ actions: [timerSleepRequest] });

  const trackedById = (id: CaseId): CaseRow | undefined =>
    api.db.open ? getCase(api.db.client, id) : undefined;
  const closed = (id: CaseId): boolean => trackedById(id)?.status === "closed";
  const signalRecord = (signal: CaseSignal | undefined): StoredRecord | undefined => {
    if (signal === undefined) return undefined;
    if (signal.kind === "request-answered") {
      return journal()?.find({ type: RequestAnswered.name, field: "id", equals: signal.request })
        .find((row) => !("cancelled" in RequestAnswered.schema.parse(row.data).answer));
    }
    return journal()?.find({ type: AgentTurnReplied.name, field: "turn", equals: signal.turn })
      .find((row) => AgentTurnReplied.schema.parse(row.data).agent === signal.agent);
  };
  const open = (item: CaseRow): boolean => item.status === "open" && signalRecord(item.signal) === undefined;
  const hasOpenOccasion = (key: string): boolean => {
    if (!isCaseKey(key)) return true;
    const item = trackedById(key.slice(CASE_KEY_PREFIX.length));
    return item !== undefined && open(item);
  };
  const list = () => (api.db.open ? listOpenCases(api.db.client).filter(open) : []);

  const closing = (data: Closed, client: DrizzleDb) => {
    const close = { type: CaseClosed, data };
    const occasion = endingOccasion(data.case, client);
    return occasion === undefined ? [close] as const : [close, { type: OccasionEnded, data: occasion }] as const;
  };
  const closeCaseTx = (tx: ActionDbTransaction, closedData: Closed): void => {
    const recs = tx.emitAll<Closing>(closing(closedData, tx.client));
    writeCaseClosed(tx.client, closedData, recs[0]!.at);
    const ended = recs[1];
    if (ended !== undefined) {
      writeOccasionEnded(tx.client, OccasionEnded.schema.parse(ended.data), ended);
    }
  };

  api.action(action(rinCaseTrack, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => {
      const by = checkCaller(ctx.caller);
      const id = makeId(String(ctx.operationId));
      ctx.db.transaction((tx) => {
        if (getCase(tx.client, id) === undefined) {
          const data = { ...input, case: id, by };
          const rec = tx.emit(CaseTracked, data);
          writeCaseTracked(tx.client, data, rec);
        }
      });
      return { case: id };
    },
  }));
  api.action(action(rinCaseClose, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => serially(async () => {
      const by = checkCaller(ctx.caller);
      ctx.db.transaction((tx) => {
        const item = getCase(tx.client, input.case);
        if (item === undefined) throw unknownCase(input.case);
        if (item.status === "open") closeCaseTx(tx, { ...input, by });
      });
      return { case: input.case };
    }),
  }));
  api.action(action(rinInternalCaseClose, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => {
      requireHandler(ctx.caller);
      ctx.db.transaction((tx) => {
        if (getCase(tx.client, input.case)?.status === "open") closeCaseTx(tx, input);
      });
      return { case: input.case };
    },
  }));
  api.action(action(rinCaseList, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: (input, ctx) => {
      checkCaller(ctx.caller);
      const formatCase = (row: CaseRow, includeSignal: boolean) => ({
        case: row.case,
        subject: row.subject,
        expected: row.expected,
        due: row.due,
        ...(includeSignal
          ? row.signal === undefined
            ? {}
            : { signal: row.signal }
          : row.signal === undefined
            ? {}
            : { hasSignal: true as const }),
      });

      if (input.case !== undefined) {
        if (input.cursor !== undefined) {
          throw new ValidationError('cannot combine "case" with "cursor" in "rin.case.list"');
        }
        const row = trackedById(input.case);
        if (row === undefined || !open(row)) return { cases: [] };
        if (input.dueBefore !== undefined && row.due > input.dueBefore) return { cases: [] };
        const includeSignal = input.detail !== "summary";
        return { cases: [formatCase(row, includeSignal)] };
      }

      const limit = input.limit ?? DEFAULT_CASE_LIMIT;
      const filterHash = hashCursorFilter({ dueBefore: input.dueBefore ?? null });
      let after: { readonly due: number; readonly case: string } | undefined =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: rinCaseList.name,
              filterHash,
              keySchema: CaseCursorSchema,
            }).key;

      const matched: CaseRow[] = [];
      let hasMore = false;
      const batchSize = Math.min(Math.max(limit + 1, 20), 200);

      while (api.db.open && matched.length <= limit) {
        const batch = listOpenCasesPage(api.db.client, {
          ...(input.dueBefore === undefined ? {} : { dueBefore: input.dueBefore }),
          limit: batchSize,
          ...(after === undefined ? {} : { after }),
        });
        if (batch.length === 0) break;
        for (const row of batch) {
          if (open(row)) {
            matched.push(row);
            if (matched.length > limit) {
              hasMore = true;
              break;
            }
          }
        }
        if (hasMore || batch.length < batchSize) break;
        const lastRow = batch.at(-1)!;
        after = { due: lastRow.due, case: lastRow.case };
      }

      const page = hasMore ? matched.slice(0, limit) : matched;
      const includeSignal = input.detail === "full";
      const last = page.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCursor({
              a: rinCaseList.name,
              f: filterHash,
              k: { due: last.due, case: last.case },
            })
          : undefined;
      return {
        cases: page.map((row) => formatCase(row, includeSignal)),
        ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
      };
    },
  }));

  const closeFrom = async (item: CaseRow, record: StoredRecord, ctx: HandlerContext): Promise<void> => {
    if (closed(item.case)) return;
    const data: Closed = { case: item.case, by: moduleAuthor, signalRecord: String(record.id) };
    await ctx.call(rinInternalCaseClose, data);
  };
  const closeMatches = (ctx: HandlerContext, row: StoredRecord, matches: readonly CaseRow[]): Promise<void> => serially(async () => {
    for (const item of matches) {
      if (signalRecord(item.signal)?.id === row.id) await closeFrom(item, row, ctx);
    }
  });
  api.on(RequestAnswered, { id: "case-request-answered" }, (answer, ctx, row) =>
    closeMatches(ctx, row, api.db.open ? findOpenCasesByRequest(api.db.client, answer.id) : []));
  api.on(AgentTurnReplied, { id: "case-agent-replied" }, (reply, ctx, row) =>
    closeMatches(ctx, row, api.db.open ? findOpenCasesByTurn(api.db.client, reply.turn, reply.agent) : []));

  api.on(CaseTracked, { id: "case-deadline", requires: SLEEP_NEEDS }, (item, ctx) => serially(async () => {
    if (closed(item.case)) return;
    const signal = signalRecord(item.signal);
    if (signal !== undefined) {
      const current = trackedById(item.case);
      if (current !== undefined) await closeFrom(current, signal, ctx);
      return;
    }
    await ctx.call(timerSleepRequest, { key: caseKey(item.case), at: item.due });
  }));

  api.on(TimerSlept, { id: "case-due" }, ({ key }, ctx, row) => {
    if (!isCaseKey(key)) return;
    return serially(async () => {
      const item = trackedById(key.slice(CASE_KEY_PREFIX.length));
      if (item === undefined || item.status === "closed" || row.at < item.due) return;
      // A typed answer may already be committed even if its handler hasn't run yet.
      const signal = signalRecord(item.signal);
      if (signal !== undefined) await closeFrom(item, signal, ctx);
      else await openOccasion(ctx, item);
    });
  });
  api.on(CaseClosed, { id: "case-ended" }, (item, ctx, row) => serially(async () => {
    const key = caseKey(item.case);
    const reader = journal();
    if (reader?.find({ type: SleepRequested.name, field: "key", equals: key }).length &&
      !reader.find({ type: TimerSlept.name, field: "key", equals: key }).length) {
      // Settle the existing timer at closure. Its due handler sees the closed case and exits.
      await ctx.call(timerSleepRequest, { key, at: row.at });
    }
  }));

  return { list, hasOpenOccasion };
}
