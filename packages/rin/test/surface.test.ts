// Surface domain sources, glance slices, authorization/redaction, keyed invalidation,
// decisionKey merging, quiet/ceiling nextChangeAt, and UI_MODULE manifest tests for Rin.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";

import {
  grant,
  owner as ownerAddr,
  principalOf,
  recordId,
  type Address,
  type Caller,
  type ClientId,
  type RecordTypeName,
  type Seq,
  type StoredRecord,
  type StreamId,
  type Timestamp,
} from "@niwa-labs/niwa/core";
import { agents } from "@niwa-labs/niwa/agent";
import { memory } from "@niwa-labs/niwa-memory";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { DrizzleDb } from "@niwa-labs/niwa/plugin";
import { requests } from "@niwa-labs/niwa/requests";
import { RequestId, requestOpen } from "@niwa-labs/niwa/requests/records";
import { surfaces } from "@niwa-labs/niwa/surface";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_CATALOG_ACTION,
  SURFACE_READ_ACTION,
  SURFACE_RESOLVE_ACTION,
  SURFACE_SOURCE,
  UI_MODULE,
  defineUiModule,
  formatTarget,
  target,
  view,
  type Audience,
  type Commit,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
} from "@niwa-labs/niwa/surface/contract";
import {
  connect,
  connectAsOwner,
  createNiwa,
  eventually,
  messages,
  sessions,
  tempHome,
  testClock,
  timers,
} from "@niwa-labs/niwa/testing";
import { RunFinished, RunStarted } from "@niwa-labs/niwa/workflow/records";

import {
  RIN_MIGRATIONS,
  rinSelfEdits,
  setCharterRuleRequest,
  setSelfEditRequest,
  upsertInboxTurn,
  writeAttentionBrought,
  writeAttentionDismissed,
  writeAttentionHeld,
  writeAttentionSaid,
  writeAttentionSending,
  writeAttentionUnsure,
  writeCaseClosed,
  writeCaseTracked,
  writeCharterProposed,
  writeOccasionEnded,
  writeOccasionOpened,
  writeSelfEditProposed,
  writeSelfEditSettled,
} from "../src/db.ts";
import { rinPlugin } from "../src/plugin.ts";
import { rinCharterPropose } from "../src/records.ts";
import { createRinSurface, createRinUiModule } from "../src/surface.ts";
import rinUiModule from "../src/ui/index.tsx";

const HOUR = 60 * 60 * 1000;
const NOON = new Date(2026, 10, 20, 12, 0, 0, 0).getTime();
const LATE_NIGHT = new Date(2026, 10, 20, 23, 30, 0, 0).getTime();
const NEXT_MORNING = new Date(2026, 10, 21, 8, 0, 0, 0).getTime();
const SAME_NIGHT_START = new Date(2026, 10, 20, 23, 0, 0, 0).getTime();

const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };

function openTestDb(): { db: DrizzleDb; close: () => void } {
  const sqlite = new Database(":memory:");
  for (const mig of RIN_MIGRATIONS) {
    if (mig.sql !== undefined) sqlite.exec(mig.sql);
  }
  const db = drizzle(sqlite) as unknown as DrizzleDb;
  return { db, close: () => sqlite.close() };
}

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly allowedActions?: readonly string[];
}): ReadContext {
  const isOwner = opts.isOwner ?? false;
  const allowed = new Set(opts.allowedActions ?? []);
  const principal = isOwner ? principalOf("owner", "owner") : principalOf("session", "guest");
  return {
    caller: { kind: "client", id: "test-client" as ClientId, principal },
    principal,
    grant: isOwner ? "unlimited" : grant([...allowed]),
    policy: "pol-1",
    audience: opts.audience ?? (isOwner ? "owner" : "delegate"),
    scope: GLOBAL_SCOPE,
    isOwner,
    canCall: (action: string) => isOwner || allowed.has("*") || allowed.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext, now: number): SliceContext {
  return { auth, scope: GLOBAL_SCOPE, audience: auth.audience, now };
}

function makeCommit(records: ReadonlyArray<{ type: string; data: unknown }>, seq = 10): Commit {
  const stored: StoredRecord[] = records.map((rec, i) => {
    const id = recordId(`rec-${String(seq + i).padStart(10, "0")}`);
    return {
      id,
      seq: (seq + i) as Seq,
      at: (NOON + i * 1000) as Timestamp,
      stream: "rin" as StreamId,
      schema: 1,
      type: rec.type as RecordTypeName,
      data: rec.data,
      actor: { kind: "host" },
      cause: null,
      root: id,
    };
  });
  return { records: stored, seq: seq + records.length };
}

function snapshotAt(seq: number, at: number): ReadSnapshot {
  return { seq, at };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("rin.attention lists active items and open occasions, enforces auth/redaction, and invalidates by key", async () => {
  const { db, close } = openTestDb();
  cleanups.push(close);

  writeOccasionOpened(
    db,
    { occasion: "occ-0000000001", key: "ci:secret-repo", kind: "ci", text: "Private build failure on payroll-service", notice: "n1" },
    { at: NOON - 60_000, seq: 1 },
  );
  writeOccasionOpened(
    db,
    { occasion: "occ-0000000002", key: "task:done", kind: "task", text: "Ended occasion", notice: "n2" },
    { at: NOON - 50_000, seq: 2 },
  );
  writeOccasionEnded(
    db,
    { occasion: "occ-0000000002", key: "task:done", notice: "n3" },
    { at: NOON - 40_000, seq: 3 },
  );
  writeAttentionHeld(
    db,
    {
      item: "att-0000000001",
      subject: { kind: "turn", turn: "msg-000001" },
      text: "Call Alice about private salary review",
      until: "contact",
      why: "next-contact",
    },
    { at: NOON - 30_000, seq: 4 },
  );
  writeAttentionUnsure(
    db,
    {
      item: "att-0000000002",
      subject: { kind: "turn", turn: "msg-000002" },
      text: "Urgent bank transfer pin mismatch",
    },
    { at: NOON - 20_000, seq: 5 },
  );
  writeAttentionSaid(
    db,
    {
      item: "att-0000000003",
      subject: { kind: "turn", turn: "msg-000003" },
      text: "Already said item",
    },
    { at: NOON - 10_000, seq: 6 },
  );
  writeAttentionHeld(
    db,
    {
      item: "att-0000000004",
      subject: { kind: "turn", turn: "msg-000004" },
      text: "Will be dismissed",
      until: "contact",
      why: "next-contact",
    },
    { at: NOON - 5_000, seq: 7 },
  );
  writeAttentionDismissed(db, "att-0000000004");
  writeAttentionHeld(
    db,
    {
      item: "att-0000000005",
      subject: { kind: "turn", turn: "msg-000005" },
      text: "Will be brought",
      until: "contact",
      why: "next-contact",
    },
    { at: NOON - 4_000, seq: 8 },
  );
  writeAttentionBrought(db, { items: ["att-0000000005"], contact: { kind: "message", message: "m1" } }, 9);

  const bundle = createRinSurface({ getDb: () => db });
  const src = bundle.sources.attention;
  const slice = bundle.slices.attention;

  const snap = await src.snapshot("default", snapshotAt(9, NOON));
  expect(snap.rows.map((r) => src.key(r)).sort()).toEqual([
    "att-0000000001",
    "att-0000000002",
    "occ-0000000001",
  ]);

  // Lookup returns only active matching ids.
  const lookedUp = await src.lookup(["att-0000000001", "att-0000000003", "occ-0000000001", "occ-0000000002"], snapshotAt(9, NOON));
  expect(lookedUp.rows.map((r) => src.key(r)).sort()).toEqual(["att-0000000001", "occ-0000000001"]);

  // Auth enforcement: unauthorized denied, Rin/canCall allowed, owner allowed.
  const unauthorized = makeAuth({ isOwner: false });
  const rinAuth = makeAuth({ isOwner: false, audience: "delegate", allowedActions: ["rin.attention.list"] });
  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const publicLineAuth = makeAuth({ isOwner: true, audience: "publicLine" });
  const modelAuth = makeAuth({ isOwner: false, audience: "model", allowedActions: ["rin.attention.list"] });

  for (const row of snap.rows) {
    expect(src.visible(unauthorized, row)).toBeNull();
    expect(src.visible(rinAuth, row)).not.toBeNull();

    const ownerSafe = src.visible(ownerAuth, row)!;
    const ownerItem = slice.project(ownerSafe, makeSliceCtx(ownerAuth, NOON))!;
    expect(() => ItemSchema.parse(ownerItem)).not.toThrow();
    expect(() => formatTarget(ownerItem.open)).not.toThrow();
    if (row.id === "att-0000000002") expect(ownerItem.severity).toBe("act");
    if (row.id === "att-0000000001") expect(ownerItem.severity).toBe("notice");

    // Redaction on publicLine and model must never leak personal text.
    for (const redactedAuth of [publicLineAuth, modelAuth]) {
      const safe = src.visible(redactedAuth, row)!;
      const item = slice.project(safe, makeSliceCtx(redactedAuth, NOON))!;
      expect(() => ItemSchema.parse(item)).not.toThrow();
      const serialized = JSON.stringify({ safe, item });
      expect(serialized).not.toContain("Alice");
      expect(serialized).not.toContain("salary");
      expect(serialized).not.toContain("bank transfer");
      expect(serialized).not.toContain("payroll-service");
      expect(serialized).not.toContain("secret-repo");
    }
  }

  // Keyed invalidation on rin.attention.* and rin.occasion.*.
  expect(
    src.affected(
      makeCommit([
        { type: "rin.attention.held", data: { item: "att-0000000001", subject: { kind: "occasion", occasion: "occ-0000000001" } } },
        { type: "rin.attention.dismissed", data: { item: "att-0000000002" } },
      ]),
    ),
  ).toEqual([{ kind: "keys", keys: ["att-0000000001", "occ-0000000001", "att-0000000002"] }]);

  // Ending an occasion also invalidates attention items tied to that occasion.
  writeAttentionHeld(
    db,
    {
      item: "att-0000000099",
      subject: { kind: "occasion", occasion: "occ-0000000001" },
      text: "Held about occ-1",
      until: "contact",
      why: "next-contact",
    },
    { at: NOON, seq: 10 },
  );
  expect(
    src.affected(makeCommit([{ type: "rin.occasion.ended", data: { occasion: "occ-0000000001" } }])),
  ).toEqual([{ kind: "keys", keys: ["occ-0000000001", "att-0000000099"] }]);

  expect(src.affected(makeCommit([{ type: "memory.note.written", data: { note: "n1" } }]))).toEqual([]);
});

test("rin.inbox reads undecided turns, enforces auth/redaction, and invalidates by turn key", async () => {
  const { db, close } = openTestDb();
  cleanups.push(close);

  upsertInboxTurn(
    db,
    { turn: "msg-000001", kind: "message", author: ownerAddr, text: "Private medical appointment tomorrow at 10" },
    { at: NOON - 5000, seq: 1 },
  );
  upsertInboxTurn(
    db,
    { turn: "fact-000002", kind: "fact", author: { kind: "niwa", by: "rin" }, text: "CI passed on main" },
    { at: NOON - 2000, seq: 2 },
  );

  const bundle = createRinSurface({ getDb: () => db });
  const src = bundle.sources.inbox;
  const slice = bundle.slices.inbox;

  const snap = await src.snapshot("default", snapshotAt(2, NOON));
  expect(snap.rows.map((r) => src.key(r))).toEqual(["fact-000002", "msg-000001"]);

  const unauthorized = makeAuth({ isOwner: false });
  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });

  expect(src.visible(unauthorized, snap.rows[1]!)).toBeNull();
  const ownerItem = slice.project(src.visible(ownerAuth, snap.rows[1]!)!, makeSliceCtx(ownerAuth, NOON))!;
  expect(() => ItemSchema.parse(ownerItem)).not.toThrow();
  expect(ownerItem.title).toContain("medical appointment");
  expect(formatTarget(ownerItem.open)).toBe("niwa://screen/rin.inbox?tab=turns&turn=msg-000001");

  const publicSafe = src.visible(publicAuth, snap.rows[1]!)!;
  const publicItem = slice.project(publicSafe, makeSliceCtx(publicAuth, NOON))!;
  expect(JSON.stringify({ publicSafe, publicItem })).not.toContain("medical");

  // Keyed invalidation: agent.turn.* for rin and rin.attention.decided for turn; ignores other agents.
  expect(
    src.affected(
      makeCommit([
        { type: "agent.turn.queued", data: { agent: "rin", turn: "msg-000001" } },
        { type: "agent.turn.queued", data: { agent: "other-agent", turn: "msg-999999" } },
        { type: "rin.attention.decided", data: { subject: { kind: "turn", turn: "fact-000002" } } },
      ]),
    ),
  ).toEqual([{ kind: "keys", keys: ["msg-000001", "fact-000002"] }]);
});

test("rin.cases exposes due measure, nextChangeAt transitions, auth/redaction, and keyed invalidation", async () => {
  const { db, close } = openTestDb();
  cleanups.push(close);

  const dueFar = NOON + 4 * HOUR;
  const dueSoon = NOON + 20 * 60 * 1000;
  const duePast = NOON - 5 * 60 * 1000;

  writeCaseTracked(
    db,
    {
      case: "case-0000000001",
      subject: "Wait for confidential vendor invoice",
      expected: "Signed PDF from vendor",
      due: dueFar,
      signal: { kind: "request-answered", request: RequestId.parse("req-111111") },
      by: ownerAddr,
    },
    { at: NOON - HOUR, seq: 1 },
  );
  writeCaseTracked(
    db,
    {
      case: "case-0000000002",
      subject: "Follow up on deploy review",
      expected: "Agent reply",
      due: dueSoon,
      signal: { kind: "agent-replied", agent: "lead", turn: "msg-abcdef" },
      by: ownerAddr,
    },
    { at: NOON - HOUR, seq: 2 },
  );
  writeCaseTracked(
    db,
    {
      case: "case-0000000003",
      subject: "Overdue follow-up",
      expected: "Status update",
      due: duePast,
      by: ownerAddr,
    },
    { at: NOON - 2 * HOUR, seq: 3 },
  );
  writeCaseTracked(
    db,
    {
      case: "case-0000000004",
      subject: "Closed case",
      expected: "Done",
      due: dueFar,
      by: ownerAddr,
    },
    { at: NOON - 2 * HOUR, seq: 4 },
  );
  writeCaseClosed(db, { case: "case-0000000004", by: ownerAddr, reason: "resolved" }, NOON - HOUR);

  const bundle = createRinSurface({ getDb: () => db });
  const src = bundle.sources.cases;
  const slice = bundle.slices.cases;

  const snap = await src.snapshot("default", snapshotAt(4, NOON));
  expect(snap.rows.map((r) => src.key(r))).toEqual(["case-0000000003", "case-0000000002", "case-0000000001"]);

  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
  const unauthorized = makeAuth({ isOwner: false });

  const [overdueRow, soonRow, farRow] = snap.rows;
  expect(src.visible(unauthorized, farRow!)).toBeNull();

  // Check due Measure and nextChangeAt across all three phases.
  const farItem = slice.project(src.visible(ownerAuth, farRow!)!, makeSliceCtx(ownerAuth, NOON))!;
  expect(ItemSchema.parse(farItem).measures).toEqual([{ kind: "time", at: dueFar, meaning: "due" }]);
  expect(farItem.severity).toBe("info");
  expect(src.nextChangeAt?.(farRow!, NOON)).toBe(dueFar - HOUR);
  expect(farItem.nextChangeAt).toBe(dueFar - HOUR);

  const soonItem = slice.project(src.visible(ownerAuth, soonRow!)!, makeSliceCtx(ownerAuth, NOON))!;
  expect(soonItem.severity).toBe("notice");
  expect(src.nextChangeAt?.(soonRow!, NOON)).toBe(dueSoon);
  expect(soonItem.nextChangeAt).toBe(dueSoon);

  const overdueItem = slice.project(src.visible(ownerAuth, overdueRow!)!, makeSliceCtx(ownerAuth, NOON))!;
  expect(overdueItem.severity).toBe("act");
  expect(src.nextChangeAt?.(overdueRow!, NOON)).toBeUndefined();
  expect(overdueItem.nextChangeAt).toBeUndefined();

  // Redaction on publicLine strips subject/expected.
  const publicSafe = src.visible(publicAuth, farRow!)!;
  const publicItem = slice.project(publicSafe, makeSliceCtx(publicAuth, NOON))!;
  expect(JSON.stringify({ publicSafe, publicItem })).not.toContain("confidential vendor");
  expect(JSON.stringify({ publicSafe, publicItem })).not.toContain("Signed PDF");

  // Keyed invalidation for rin.case.*, request.answered, and agent.turn.replied.
  expect(
    src.affected(
      makeCommit([
        { type: "rin.case.tracked", data: { case: "case-0000000003" } },
        { type: "request.answered", data: { id: "req-111111" } },
        { type: "request.answered", data: { id: "req-unrelated" } },
        { type: "agent.turn.replied", data: { agent: "lead", turn: "msg-abcdef" } },
      ]),
    ),
  ).toEqual([{ kind: "keys", keys: ["case-0000000003", "case-0000000001", "case-0000000002"] }]);
});

test("rin.proposals merges charter rules and self-edits with decisionKey request:<id> and redacts", async () => {
  const { db, close } = openTestDb();
  cleanups.push(close);

  // Proposed charter rule with requestId
  writeCharterProposed(
    db,
    {
      rule: "rule-0000000001",
      about: "attention.ci",
      text: "Always hold private staging deploys until morning",
      corrections: ["cor-0000000001"],
      by: { kind: "agent", id: "rin" },
    },
    { at: NOON - 5000, seq: 1 },
    "proposed",
  );
  setCharterRuleRequest(db, "rule-0000000001", "req-charter-1");

  // Ruled (active) charter rule must NOT appear in proposals
  writeCharterProposed(
    db,
    {
      rule: "rule-0000000002",
      about: "tone",
      text: "Be concise",
      corrections: [],
      by: ownerAddr,
    },
    { at: NOON - 4000, seq: 2 },
    "ruled",
  );

  // Pending self-edit (normal runtime status) with requestId
  writeSelfEditProposed(
    db,
    {
      edit: "edit-0000000001",
      plugin: "rin/digest",
      module: "/tmp/rin-digest.ts",
      hash: "a".repeat(64),
      why: "Add private morning summary module",
      mode: "ask",
    },
    { at: NOON - 3000, seq: 3 },
  );
  setSelfEditRequest(db, "edit-0000000001", "req-edit-1");

  // Also support status = "proposed" in rin_self_edits directly
  db.insert(rinSelfEdits)
    .values({
      edit: "edit-0000000002",
      plugin: "rin/extra",
      module: "/tmp/rin-extra.ts",
      hash: "b".repeat(64),
      why: "Direct proposed status row",
      mode: "ask",
      status: "proposed",
      detail: null,
      requestId: "req-edit-2",
      at: NOON - 2000,
      seq: 4,
    })
    .run();

  // Settled self-edit must NOT appear
  writeSelfEditProposed(
    db,
    {
      edit: "edit-0000000003",
      plugin: "rin/old",
      module: "/tmp/rin-old.ts",
      hash: "c".repeat(64),
      why: "Old edit",
      mode: "ask",
    },
    { at: NOON - 1000, seq: 5 },
  );
  writeSelfEditSettled(db, "edit-0000000003", "installed");

  const bundle = createRinSurface({ getDb: () => db });
  const src = bundle.sources.proposals;
  const slice = bundle.slices.proposals;

  const snap = await src.snapshot("default", snapshotAt(5, NOON));
  expect(snap.rows.map((r) => src.key(r)).sort()).toEqual([
    "edit-0000000001",
    "edit-0000000002",
    "rule-0000000001",
  ]);

  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
  const charterOnlyAuth = makeAuth({ isOwner: false, audience: "delegate", allowedActions: ["rin.charter"] });

  const itemsById = new Map(
    snap.rows.map((row) => {
      const safe = src.visible(ownerAuth, row)!;
      const item = slice.project(safe, makeSliceCtx(ownerAuth, NOON))!;
      expect(() => ItemSchema.parse(item)).not.toThrow();
      return [row.id, item] as const;
    }),
  );

  // Critical: decisionKey matches `request:${requestId}` for clean merge with `requests.open`.
  expect(itemsById.get("rule-0000000001")?.decisionKey).toBe("request:req-charter-1");
  expect(itemsById.get("edit-0000000001")?.decisionKey).toBe("request:req-edit-1");
  expect(itemsById.get("edit-0000000002")?.decisionKey).toBe("request:req-edit-2");

  // Auth separation: charter-only delegate sees charter rule, NOT self-edit.
  const ruleRow = snap.rows.find((r) => r.id === "rule-0000000001")!;
  const editRow = snap.rows.find((r) => r.id === "edit-0000000001")!;
  expect(src.visible(charterOnlyAuth, ruleRow)).not.toBeNull();
  expect(src.visible(charterOnlyAuth, editRow)).toBeNull();

  // Redaction on publicLine still preserves decisionKey for dedup without leaking private text.
  const pubRule = slice.project(src.visible(publicAuth, ruleRow)!, makeSliceCtx(publicAuth, NOON))!;
  const pubEdit = slice.project(src.visible(publicAuth, editRow)!, makeSliceCtx(publicAuth, NOON))!;
  expect(pubRule.decisionKey).toBe("request:req-charter-1");
  expect(pubEdit.decisionKey).toBe("request:req-edit-1");
  expect(JSON.stringify(pubRule)).not.toContain("staging deploys");
  expect(JSON.stringify(pubEdit)).not.toContain("morning summary");

  // Listen + notifyProposalChanged emits keyed invalidation and bumps generation.
  const events: Array<{ event: unknown; gen: number }> = [];
  const dispose = src.listen!((event, gen) => events.push({ event, gen }));
  const beforeGen = src.generation!();
  bundle.notifyProposalChanged("rule-0000000001");
  dispose();
  expect(src.generation!()).toBe(beforeGen + 1);
  expect(events).toEqual([{ event: { kind: "keys", keys: ["rule-0000000001"] }, gen: beforeGen + 1 }]);

  // Keyed invalidation on charter/self-edit/request terminal events.
  expect(
    src.affected(
      makeCommit([
        { type: "rin.charter.ruled", data: { rule: "rule-0000000001" } },
        { type: "rin.self-edit.settled", data: { edit: "edit-0000000001" } },
        { type: "request.answered", data: { id: "req-edit-2" } },
      ]),
    ),
  ).toEqual([{ kind: "keys", keys: ["rule-0000000001", "edit-0000000001", "edit-0000000002"] }]);
});

test("rin.quiet exposes quiet hours, ceiling capacity measure, nextChangeAt, and invalidation", async () => {
  const { db, close } = openTestDb();
  cleanups.push(close);

  const ceiling = { count: 2, windowMs: 24 * HOUR };
  const quiet = { from: "23:00", to: "08:00" };
  const bundle = createRinSurface({ getDb: () => db, quiet, ceiling });
  const src = bundle.sources.quiet;
  const slice = bundle.slices.quiet;

  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const unauthorized = makeAuth({ isOwner: false });

  // 1. Quiet hours active (23:30) with 0 notices used -> nextChangeAt is 08:00 next morning.
  const nightSnap = await src.snapshot("default", snapshotAt(1, LATE_NIGHT));
  expect(nightSnap.rows).toHaveLength(1);
  expect(src.key(nightSnap.rows[0]!)).toBe("quiet");
  expect(src.visible(unauthorized, nightSnap.rows[0]!)).toBeNull();

  const nightItem = slice.project(src.visible(ownerAuth, nightSnap.rows[0]!)!, makeSliceCtx(ownerAuth, LATE_NIGHT))!;
  expect(() => ItemSchema.parse(nightItem)).not.toThrow();
  expect(nightItem.severity).toBe("info");
  expect(nightItem.measures).toContainEqual({ kind: "capacity", used: 0, limit: 2, unit: "notices", label: "ceiling" });
  expect(nightItem.measures).toContainEqual({ kind: "time", at: NEXT_MORNING, meaning: "reset", label: "quiet ends" });
  expect(src.nextChangeAt?.(nightSnap.rows[0]!, LATE_NIGHT)).toBe(NEXT_MORNING);
  expect(nightItem.nextChangeAt).toBe(NEXT_MORNING);

  // 2. Daytime (12:00) with 2 notices sent (ceiling reached), oldest expires before 23:00.
  const oldestAt = NOON - 20 * HOUR; // expires at NOON + 4h (16:00), before 23:00
  const secondAt = NOON - 2 * HOUR;
  writeAttentionSending(
    db,
    { item: "att-0000000010", subject: { kind: "turn", turn: "msg-000010" }, text: "First" },
    { at: oldestAt, seq: 10 },
  );
  writeAttentionSending(
    db,
    { item: "att-0000000011", subject: { kind: "turn", turn: "msg-000011" }, text: "Second" },
    { at: secondAt, seq: 11 },
  );

  const daySnap = await src.snapshot("default", snapshotAt(11, NOON));
  const dayRow = daySnap.rows[0]!;
  expect(dayRow.inQuietHours).toBe(false);
  expect(dayRow.countSaidInWindow).toBe(2);

  const dayItem = slice.project(src.visible(ownerAuth, dayRow)!, makeSliceCtx(ownerAuth, NOON))!;
  expect(dayItem.severity).toBe("notice");
  expect(dayItem.measures).toContainEqual({ kind: "capacity", used: 2, limit: 2, unit: "notices", label: "ceiling" });
  const expectedWindowReset = oldestAt + 24 * HOUR;
  expect(expectedWindowReset).toBeLessThan(SAME_NIGHT_START);
  expect(src.nextChangeAt?.(dayRow, NOON)).toBe(expectedWindowReset);
  expect(dayItem.nextChangeAt).toBe(expectedWindowReset);

  // Keyed invalidation on sending/said/quiet-end timer.
  expect(src.affected(makeCommit([{ type: "rin.attention.sending", data: { item: "att-0000000010" } }]))).toEqual([
    { kind: "keys", keys: ["quiet"] },
  ]);
  expect(src.affected(makeCommit([{ type: "timer.fired", data: { timer: "rin-quiet-end" } }]))).toEqual([
    { kind: "keys", keys: ["quiet"] },
  ]);
  expect(src.affected(makeCommit([{ type: "timer.fired", data: { timer: "unrelated" } }]))).toEqual([]);
});

test("host integration links rin.proposals decisionKey directly to open request from confirm-rule", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());
  const clock = testClock(NOON);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => host.close());

  const bind = (caller: Caller): Address | undefined => {
    if (caller.kind !== "client") return undefined;
    if (caller.principal?.kind === "owner") return { kind: "owner" };
    if (caller.principal?.kind === "session") return { kind: "agent", id: String(caller.principal.id) };
    return { kind: "client", id: caller.id };
  };

  let offeredProposalsSource: Source | undefined;
  let offeredProposalsSlice: SliceSpec | undefined;

  host.use(
    agents(),
    sessions({ harnesses: [] }),
    timers([]),
    plugin("workflow", (api) => api.declare(RunStarted, RunFinished)),
    messages({ bind }),
    requests({ bind }),
    memory({ bind }),
    rinPlugin({ bind, harness: "claude" }),
    plugin("surface", (api) => {
      offeredProposalsSource = api.offers(SURFACE_SOURCE).map((o) => o.value).find((s) => s.id === "rin.proposals");
      offeredProposalsSlice = api.offers(GLANCE_SLICE).map((o) => o.value).find((s) => s.id === "rin.proposals");
    }),
  );
  await host.serve();

  const ownerClient = await connectAsOwner(home.path);
  cleanups.push(() => ownerClient.close());
  const rinToken = host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*", "request.ask"]) });
  const rinClient = await connect({ home: home.path, id: "session:rin", token: rinToken });
  cleanups.push(() => rinClient.close());

  const proposed = await rinClient.call(rinCharterPropose, {
    about: "attention.ci",
    text: "Batch flaky CI alerts until next contact",
    corrections: [],
  });
  expect(proposed.status).toBe("proposed");

  // Wait for confirm-rule handler to create the owner request and link requestId onto rin_charter_rules.
  let openReqId: string | undefined;
  await eventually(async () => {
    const open = await ownerClient.call(requestOpen, { to: ownerAddr });
    const match = open.requests.find((r) => "question" in r && r.question === "rin.charter.confirm");
    if (match && "id" in match) openReqId = match.id;
    if (openReqId === undefined) return false;

    const snap = await offeredProposalsSource!.snapshot("default", snapshotAt(100, clock.now()));
    const row = snap.rows.find((r) => (r as { id: string }).id === proposed.rule) as { requestId?: string } | undefined;
    return row?.requestId === openReqId;
  });

  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const snap = await offeredProposalsSource!.snapshot("default", snapshotAt(100, clock.now()));
  const row = snap.rows.find((r) => (r as { id: string }).id === proposed.rule)!;
  const item = offeredProposalsSlice!.project(
    offeredProposalsSource!.visible(ownerAuth, row)!,
    makeSliceCtx(ownerAuth, clock.now()),
  )!;
  expect(item.decisionKey).toBe(`request:${openReqId!}`);
});

test("UI_MODULE manifest is valid, matches src/ui/index.tsx, and src/surface.ts stays React-free", () => {
  const manifest = createRinUiModule();
  expect(() => defineUiModule(manifest)).not.toThrow();
  expect(manifest.id).toBe("rin");
  expect(existsSync(manifest.entry)).toBe(true);
  expect(manifest.screens.map((s) => s.id).sort()).toEqual([
    "rin.attention",
    "rin.cases",
    "rin.charter",
    "rin.inbox",
    "rin.now",
  ]);
  expect(manifest.screens.map((s) => s.id).sort()).toEqual(Object.keys(rinUiModule.screens).sort());

  // Verify src/surface.ts imports zero React or browser UI packages.
  const surfacePath = fileURLToPath(new URL("../src/surface.ts", import.meta.url));
  const surfaceSource = readFileSync(surfacePath, "utf8");
  expect(surfaceSource).not.toMatch(/from\s+["']react(?:["'/])/);
  expect(surfaceSource).not.toMatch(/from\s+["']@niwa-labs\/ui(?:-kit)?["'/]/);
  expect(surfaceSource).not.toMatch(/from\s+["']\.\/ui\//);
  expect(surfaceSource).toContain('from "@niwa-labs/niwa/surface/contract"');

  // Verify UI_MODULE offer key targets surface plugin optionally.
  expect(UI_MODULE.reader).toBe("surface");
  expect(UI_MODULE.optional).toBe(true);
});

test("real surfaces() engine exposes Rin catalog, target resolution, and decisionKey dedup with requests.open", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());
  const clock = testClock(NOON);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => host.close());

  const bind = (caller: Caller): Address | undefined => {
    if (caller.kind !== "client") return undefined;
    if (caller.principal?.kind === "owner") return { kind: "owner" };
    if (caller.principal?.kind === "session") return { kind: "agent", id: String(caller.principal.id) };
    return { kind: "client", id: caller.id };
  };

  host.use(
    agents(),
    sessions({ harnesses: [] }),
    timers([]),
    plugin("workflow", (api) => api.declare(RunStarted, RunFinished)),
    messages({ bind }),
    requests({ bind }),
    memory({ bind }),
    rinPlugin({ bind, harness: "claude" }),
    surfaces({
      views: {
        rin_decisions: view({
          sections: [
            {
              id: "decisions",
              title: "Decisions",
              select: ["requests.open", "rin.proposals"],
            },
          ],
        }),
      },
    }),
  );
  await host.serve();

  const ownerClient = await connectAsOwner(home.path);
  cleanups.push(() => ownerClient.close());
  const rinToken = host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*", "request.ask"]) });
  const rinClient = await connect({ home: home.path, id: "session:rin", token: rinToken });
  cleanups.push(() => rinClient.close());

  // 1. Catalog includes Rin's UI module and all 5 screens.
  const catalog = await ownerClient.call(SURFACE_CATALOG_ACTION, {});
  const rinMod = catalog.modules.find((m) => m.id === "rin");
  expect(rinMod).toBeDefined();
  expect(rinMod!.screens.map((s) => s.id).sort()).toEqual([
    "rin.attention",
    "rin.cases",
    "rin.charter",
    "rin.inbox",
    "rin.now",
  ]);

  // 2. Resolve canonical Rin screen & owned entity targets.
  const resolvedNow = await ownerClient.call(SURFACE_RESOLVE_ACTION, {
    target: target.screen("rin.now"),
  });
  expect(resolvedNow.found).toBe(true);
  expect(resolvedNow.screen?.screenId).toBe("rin.now");

  const resolvedCase = await ownerClient.call(SURFACE_RESOLVE_ACTION, {
    target: target.entity("rin.case", "case-0000000001"),
  });
  expect(resolvedCase.found).toBe(true);
  expect(resolvedCase.screen?.screenId).toBe("rin.cases");

  // 3. Propose a charter rule -> merged via decisionKey "request:<id>" into ONE item with requests.open.
  const proposed = await rinClient.call(rinCharterPropose, {
    about: "tone",
    text: "Keep daily status summaries to three bullet points",
    corrections: [],
  });

  let openReqId: string | undefined;
  await eventually(async () => {
    clock.advance(60);
    const open = await ownerClient.call(requestOpen, { to: ownerAddr });
    const match = open.requests.find((r) => "question" in r && r.question === "rin.charter.confirm");
    if (match && "id" in match) openReqId = match.id;
    if (openReqId === undefined) return false;
    const readRes = await ownerClient.call(SURFACE_READ_ACTION, { view: "rin_decisions" });
    if (readRes.state !== "ok") return false;
    const items = readRes.value.sections[0]?.items ?? [];
    const hit = items.find((i) => i.decisionKey === `request:${openReqId}`);
    if (hit === undefined) return false;
    const refs = [hit.subject, ...(hit.related ?? [])];
    return (
      refs.some((r) => r.kind === "request" && r.id === openReqId) &&
      refs.some((r) => r.kind === "rin.rule" && r.id === proposed.rule)
    );
  });

  const readRes = await ownerClient.call(SURFACE_READ_ACTION, { view: "rin_decisions" });
  expect(readRes.state).toBe("ok");
  if (readRes.state === "ok") {
    const items = readRes.value.sections[0]?.items ?? [];
    const matching = items.filter((i) => i.decisionKey === `request:${openReqId!}`);
    expect(matching).toHaveLength(1);
    const mergedRefs = [matching[0]!.subject, ...(matching[0]!.related ?? [])];
    expect(mergedRefs).toContainEqual({ kind: "request", id: openReqId! });
    expect(mergedRefs).toContainEqual({ kind: "rin.rule", id: proposed.rule });
  }
});

test("src/ui/index.tsx bundles cleanly for the browser without Node builtins", async () => {
  const entry = fileURLToPath(new URL("../src/ui/index.tsx", import.meta.url));
  const built = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    external: ["react", "react-dom", "react/jsx-runtime", "@niwa-labs/niwa/ui", "@niwa-labs/niwa/ui-kit"],
  });
  expect(built.success).toBe(true);
  const code = await built.outputs[0]!.text();
  expect(code).not.toMatch(/from\s+["']node:/);
  expect(code).not.toContain("@niwa-labs/cockpit-sdk");
});
