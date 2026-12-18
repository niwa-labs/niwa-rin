/**
 * Comprehensive tests for Rin's optional Continuity consumer adapter, `rin.now` / `rin.overview`,
 * signal idempotency, MVP max-"note" policy, promise deduplication, reconnect reconciliation,
 * briefing context budget, and Section 12.1 isolation & migration invariants.
 */

import { afterEach, expect, test } from "bun:test";
import { cp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  action,
  actionName,
  actionRef,
  grant,
  principalOf,
  record,
} from "@niwa-labs/niwa/core";
import type { Address, Caller, Description, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { AGENT_TYPES, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { commitments } from "@niwa-labs/niwa-commitments";
import { commitmentMake } from "@niwa-labs/niwa-commitments/records";
import { NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { requests } from "@niwa-labs/niwa/requests";
import { RunFinished, RunRequested, RunStarted } from "@niwa-labs/niwa/workflow/records";
import { connect, connectAsOwner, createNiwa, eventually, messages, tempHome, testClock, timers } from "@niwa-labs/niwa/testing";
import type { NiwaApi, TestClock } from "@niwa-labs/niwa/testing";

import { rinCaseTrack } from "../src/case-records.ts";
import { rinOccasions } from "../src/db.ts";
import { rinPlugin } from "../src/plugin.ts";
import type { RinOptions } from "../src/plugin.ts";
import {
  ContinuityBoard,
  ContinuitySignal,
  ContinuitySignalChangedEnvelope,
  ContinuityViewChangedEnvelope,
  NowIn,
  RinNowChanged,
  continuityOccasionKey,
  parseContinuityOccasionKey,
  rinAttend,
  rinAttention,
  rinBriefing,
  rinNotice,
  rinNow,
  rinOverview,
} from "../src/records.ts";
import type { ContinuitySignal as ContinuitySignalData } from "../src/records.ts";

const HOUR = 3_600_000;
const NOON = new Date(2026, 10, 20, 12, 0).getTime();

function bind(caller: Caller): Address | undefined {
  if (caller.kind !== "client") return undefined;
  if (caller.principal?.kind === "owner") return { kind: "owner" };
  if (caller.principal?.kind === "session") return { id: String(caller.principal.id), kind: "agent" };
  if (caller.principal?.kind === "client" && String(caller.principal.id) === "owner-limited") {
    return { kind: "owner" };
  }
  return { kind: "client", id: caller.id };
}

const writeRef = (name: string) =>
  actionRef(`${name}.write`, {
    description: "Write a record of a declared type.",
    input: z.object({ type: z.string(), data: z.unknown() }),
    output: z.object({ id: z.string() }),
  });

function writer(
  name: string,
  types: readonly { name: string }[],
  extra: (api: Parameters<Parameters<typeof plugin>[1]>[0]) => void = () => {},
): Plugin {
  return plugin(name, (api) => {
    api.declare(...(types as never[]));
    api.action(
      action(writeRef(name), {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const type = types.find((one) => one.name === input.type);
          if (type === undefined) throw new Error(`no type ${input.type}`);
          return { id: String((await ctx.emit(type as never, input.data as never)).id) };
        },
      }),
    );
    extra(api);
  });
}

const MockSignalChanged = record("continuity.signal.changed", ContinuitySignalChangedEnvelope);
const MockViewChanged = record("continuity.view.changed", ContinuityViewChangedEnvelope);

interface MockContinuityControl {
  readonly signals: Map<string, ContinuitySignalData>;
  readonly overviewCalls: Array<{ input: unknown; caller: Caller }>;
  readonly signalGetCalls: Array<{ scope?: string; id: string }>;
  overviewDelayMs: number;
  overviewError?: Error;
  signalGetError?: Error;
  workstreamGet?: (input: { scope?: string; id: string }) => unknown;
  boardFactory?: (input: z.output<typeof NowIn>, nowMs: number) => z.output<typeof ContinuityBoard>;
}

function makeBoard(
  control: MockContinuityControl,
  input: z.output<typeof NowIn>,
  nowMs: number,
): z.output<typeof ContinuityBoard> {
  if (control.boardFactory !== undefined) return control.boardFactory(input, nowMs);
  const visibleSignals = [...control.signals.entries()]
    .filter(([key, sig]) => {
      if (sig.state !== "visible") return false;
      if (input.scope === undefined) return true;
      return key.startsWith(`${input.scope}\0`);
    })
    .map(([, sig]) => sig)
    .slice(0, input.limit);
  return {
    v: 1,
    at: 42,
    asOf: nowMs + 7,
    since: input.since ?? 0,
    attention: { items: visibleSignals, nextCursor: null, at: 42 },
    streams: { items: [], nextCursor: null, at: 42 },
    changes: { items: [], nextCursor: null, at: 42 },
    dreams: { items: [], nextCursor: null, at: 42 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  };
}

function mockContinuityPlugin(control: MockContinuityControl, clock: TestClock): Plugin {
  return writer("continuity", [MockSignalChanged, MockViewChanged], (api) => {
    api.action(
      action("continuity.overview", {
        description: "Mock Continuity board overview.",
        input: NowIn,
        output: ContinuityBoard,
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          control.overviewCalls.push({ input, caller: ctx.caller });
          if (control.overviewDelayMs > 0) {
            await new Promise<void>((resolveDelay) => {
              clock.schedule(clock.now() + control.overviewDelayMs, () => resolveDelay());
            });
          }
          if (control.overviewError !== undefined) throw control.overviewError;
          return makeBoard(control, input, clock.now());
        },
      }),
    );

    api.action(
      action("continuity.signal.get", {
        description: "Mock authorized Continuity signal read.",
        input: z.strictObject({
          scope: z.string().min(1).max(256).optional(),
          id: z.string().min(1).max(256),
        }),
        output: ContinuitySignal,
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          control.signalGetCalls.push({ ...(input.scope === undefined ? {} : { scope: input.scope }), id: input.id });
          if (control.signalGetError !== undefined) throw control.signalGetError;
          const scopeKey = input.scope === undefined ? undefined : control.signals.get(`${input.scope}\0${input.id}`);
          const found = scopeKey ?? [...control.signals.values()].find((sig) => sig.id === input.id);
          if (found === undefined) throw new Error("NOT_FOUND");
          return found;
        },
      }),
    );

    api.action(
      action("continuity.workstream.get", {
        description: "Mock workstream detail read for stale interruption reconciliation.",
        input: z.object({
          scope: z.string().min(1).max(256).optional(),
          id: z.string().min(1).max(256),
        }),
        output: z.unknown(),
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          if (control.workstreamGet === undefined) throw new Error("NOT_FOUND");
          return control.workstreamGet(input);
        },
      }),
    );
  });
}

function signalEnvelope(
  scopeId: string,
  signal: ContinuitySignalData,
  eventId: string,
  at: number,
): z.output<typeof ContinuitySignalChangedEnvelope> {
  return {
    v: 1,
    eventId,
    scopeId,
    entityId: signal.id,
    rev: signal.rev,
    at,
    correlationId: `corr-${eventId}`,
    causationId: null,
    origin: "continuity",
    data: {
      streamId: signal.stream,
      detector: signal.detector,
      state: signal.state,
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

interface TestWorld {
  readonly home: string;
  readonly host: ReturnType<typeof createNiwa>;
  readonly clock: TestClock;
  readonly owner: NiwaApi;
  readonly rin: NiwaApi;
  readonly lead: NiwaApi;
  readonly told: string[];
  readonly sent: string[];
  readonly continuity?: MockContinuityControl;
  readonly records: (type: string) => Promise<StoredRecord[]>;
  readonly emitContinuity: (type: "continuity.signal.changed" | "continuity.view.changed", data: unknown) => Promise<string>;
}

async function setupWorld(opts: {
  withContinuity?: boolean;
  withCommitments?: boolean;
  start?: number;
  rinOptions?: Partial<RinOptions>;
  prepareHome?: (path: string) => Promise<void>;
  boardFactory?: MockContinuityControl["boardFactory"];
} = {}): Promise<TestWorld> {
  const home = await tempHome();
  await opts.prepareHome?.(home.path);
  const clock = testClock(opts.start ?? NOON);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  const told: string[] = [];
  const sent: string[] = [];
  const continuityControl: MockContinuityControl | undefined = opts.withContinuity
    ? {
        signals: new Map(),
        overviewCalls: [],
        signalGetCalls: [],
        overviewDelayMs: 0,
        ...(opts.boardFactory === undefined ? {} : { boardFactory: opts.boardFactory }),
      }
    : undefined;

  const plugins: Plugin[] = [
    messages({ bind }),
    requests({ bind }),
    timers([]),
    writer("agents", AGENT_TYPES, (api) => {
      api.action(action(agentTell, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({ message: "m-0" }) }));
      api.action(action(agentReply, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({}) }));
      api.action(
        action(agentNotify, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async (input) => {
            if (input.agent === "rin") told.push(input.text);
            return { turn: `fact-${(told.length + 0xa00000).toString(16)}` };
          },
        }),
      );
    }),
    writer("workflow", [RunRequested, RunStarted, RunFinished]),
    writer("memory", [NoteWritten], (api) => {
      api.action(
        action(memoryConsolidate, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async ({ memory = "rin" }) => ({ memory, merged: [], lifted: [], dropped: [], retired: [] }),
        }),
      );
    }),
    plugin("telegram", (api) => {
      api.action(
        action("telegram.send", {
          description: "Send a text to the owner.",
          input: z.object({ text: z.string() }),
          output: z.object({ messageId: z.number() }),
          recovery: "do-not-repeat",
          effect: "write",
          world: "local",
          run: async (input) => {
            sent.push(input.text);
            return { messageId: sent.length };
          },
        }),
      );
    }),
  ];

  if (opts.withCommitments) {
    plugins.push(commitments({ messages: { bind } }));
  }
  if (continuityControl !== undefined) {
    plugins.push(mockContinuityPlugin(continuityControl, clock));
  }
  plugins.push(
    rinPlugin({
      bind,
      harness: "claude",
      telegram: true,
      quietHours: { from: "23:00", to: "08:00" },
      ...opts.rinOptions,
    }),
  );

  host.use(...plugins);
  await host.serve();

  const owner = await connectAsOwner(home.path);
  const rin = await connect({
    home: home.path,
    id: "session:rin",
    token: host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*", "commitment.*"]) }),
  });
  const lead = await connect({
    home: home.path,
    id: "session:lead",
    token: host.issueToken(principalOf("session", "lead"), { grant: grant(["rin.*"]) }),
  });
  cleanups.push(() => owner.close());
  cleanups.push(() => rin.close());
  cleanups.push(() => lead.close());

  return {
    home: home.path,
    host,
    clock,
    owner,
    rin,
    lead,
    told,
    sent,
    ...(continuityControl === undefined ? {} : { continuity: continuityControl }),
    records: async (type: string) => (await host.records.read()).filter((row) => row.type === type),
    emitContinuity: async (type, data) => (await owner.call(writeRef("continuity"), { type, data })).id,
  };
}

test("Rin without Continuity returns personal-only on rin.now and rin.overview while preserving existing Rin flows", async () => {
  const w = await setupWorld({ withContinuity: false });

  // Empty personal state returns brief: null and availability: personal-only.
  const emptyNow = await w.owner.call(rinNow, {});
  expect(emptyNow).toEqual({
    availability: "personal-only",
    personal: { asOf: NOON, brief: null, items: [] },
    board: null,
    reason: "Continuity is not enabled on this host",
  });
  expect(await w.owner.call(rinOverview, {})).toEqual(emptyNow);

  // Strict input rejects unknown properties.
  await expect(w.owner.call(actionName("rin.now"), { extra: true })).rejects.toThrow();

  // Existing Rin flows (occasions, cases, attention, briefing) continue unchanged.
  const noticed = await w.owner.call(rinNotice, { key: "ci:main", kind: "ci", text: "Build failed on main" });
  expect(noticed.status).toBe("opened");
  await eventually(() => w.told.length === 1);

  const held = await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: noticed.occasion! },
    decision: "next-contact",
    text: "Main build failed; check CI log.",
  });
  expect(held.outcome).toBe("held");

  const tracked = await w.owner.call(rinCaseTrack, {
    subject: "Release sign-off",
    expected: "Owner approval",
    due: NOON + HOUR,
  });

  const toldBeforeNow = w.told.length;
  const nowRes = await w.owner.call(rinNow, { limit: 5 });
  expect(nowRes.availability).toBe("personal-only");
  expect(nowRes.board).toBeNull();
  expect(nowRes.personal.brief).toBe("1 attention item and 1 open case.");
  expect(nowRes.personal.items).toEqual([
    {
      kind: "attention",
      id: held.item!,
      text: "Main build failed; check CI log.",
      signalId: null,
      at: NOON,
    },
    {
      kind: "case",
      id: tracked.case,
      text: "Release sign-off — Owner approval",
      signalId: null,
      at: NOON + HOUR,
    },
  ]);
  // Calling rin.now / rin.overview never triggers LLM turns or pushes.
  expect(w.told.length).toBe(toldBeforeNow);
  expect(w.sent).toEqual([]);

  // Briefing works untouched and contains no Continuity block.
  const briefing = await w.owner.call(rinBriefing, { agent: "rin" });
  expect(briefing.text).toContain("Main build failed; check CI log.");
  expect(briefing.text).toContain("Release sign-off");
  expect(briefing.text).not.toContain("Continuity");

  // Never register proxy actions like rin.workstream.*, rin.distill.*, rin.dream.*.
  const described = (await w.host.describe()) as Description;
  const rinActionNames = described.actions.map((a) => String(a.name)).filter((n) => n.startsWith("rin."));
  expect(rinActionNames).toContain("rin.now");
  expect(rinActionNames).toContain("rin.overview");
  for (const forbidden of ["rin.workstream.", "rin.distill.", "rin.dream."]) {
    expect(rinActionNames.some((n) => n.startsWith(forbidden))).toBe(false);
  }
});

test("rin.now and rin.overview return ready with linked signalId, enforce owner-only FORBIDDEN, and never escalate privileges", async () => {
  const w = await setupWorld({ withContinuity: true });
  const sigA: ContinuitySignalData = {
    id: "sig-acp-1",
    rev: 1,
    stream: "ws-acp",
    detector: "return",
    title: "ACP support verified on local/stable",
    why: "Local smoke test passed on required revision.",
    refs: ["ev-1"],
    trigger: "tr-1",
    state: "visible",
    until: null,
    changedAt: NOON,
  };
  const sigB: ContinuitySignalData = {
    id: "sig-other-2",
    rev: 1,
    stream: "ws-b",
    detector: "contradiction",
    title: "Port mismatch in staging config",
    why: "Two conflicting port values observed.",
    refs: ["ev-2", "ev-3"],
    trigger: null,
    state: "visible",
    until: null,
    changedAt: NOON + 100,
  };
  w.continuity!.signals.set(`proj-a\0${sigA.id}`, sigA);
  w.continuity!.signals.set(`proj-b\0${sigB.id}`, sigB);

  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", sigA, "ev-s1", NOON));
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-b", sigB, "ev-s2", NOON + 100));
  await eventually(() => w.host.db.client.select().from(rinOccasions).all().length === 2);

  // Ready response links Personal.items[].signalId cleanly to Board.attention.items[].id with separate asOf.
  const ready = await w.owner.call(rinNow, { since: 10, limit: 5 });
  expect(ready.availability).toBe("ready");
  if (ready.availability !== "ready") throw new Error("expected ready");
  expect(ready.personal.asOf).toBe(NOON);
  expect(ready.board.asOf).toBe(NOON + 7);
  expect(ready.board.since).toBe(10);
  const boardSignalIds = new Set(ready.board.attention.items.map((item) => item.id));
  expect(boardSignalIds).toEqual(new Set(["sig-acp-1", "sig-other-2"]));
  expect(ready.personal.items.map((i) => i.signalId).sort()).toEqual(["sig-acp-1", "sig-other-2"]);
  for (const item of ready.personal.items) {
    expect(boardSignalIds.has(item.signalId!)).toBe(true);
  }

  // Scope filter narrows both Board and Personal continuity items.
  const scoped = await w.owner.call(rinOverview, { scope: "proj-a", limit: 5 });
  expect(scoped.availability).toBe("ready");
  if (scoped.availability !== "ready") throw new Error("expected ready");
  expect(scoped.board.attention.items.map((i) => i.id)).toEqual(["sig-acp-1"]);
  expect(scoped.personal.items.map((i) => i.signalId)).toEqual(["sig-acp-1"]);

  // Non-owner callers get FORBIDDEN and never invoke continuity.overview.
  const callsBeforeForbidden = w.continuity!.overviewCalls.length;
  for (const caller of [w.rin, w.lead]) {
    let caught: (Error & { code?: string }) | undefined;
    try {
      await caller.call(rinNow, {});
    } catch (error) {
      caught = error as Error & { code?: string };
    }
    expect(caught).toBeDefined();
    expect(caught?.code).toBe("FORBIDDEN");
    expect(caught?.message).toContain("FORBIDDEN");

    let caughtOverview: (Error & { code?: string }) | undefined;
    try {
      await caller.call(rinOverview, {});
    } catch (error) {
      caughtOverview = error as Error & { code?: string };
    }
    expect(caughtOverview?.code).toBe("FORBIDDEN");
  }
  expect(w.continuity!.overviewCalls.length).toBe(callsBeforeForbidden);

  // Owner-bound client with a restricted grant lacking continuity.overview gets personal-only (zero privilege escalation!).
  const limitedOwner = await connect({
    home: w.home,
    id: "client:owner-limited",
    token: w.host.issueToken(principalOf("client", "owner-limited"), { grant: grant(["rin.*"]) }),
  });
  cleanups.push(() => limitedOwner.close());
  const degraded = await limitedOwner.call(rinNow, {});
  expect(degraded.availability).toBe("personal-only");
  if (degraded.availability !== "personal-only") throw new Error("expected personal-only");
  expect(degraded.board).toBeNull();
  expect(degraded.reason).toBe("Continuity board is not accessible");
  expect(w.continuity!.overviewCalls.length).toBe(callsBeforeForbidden);
});

test("rin.now enforces bounded timeout budget and never leaks raw internal errors", async () => {
  const w = await setupWorld({
    withContinuity: true,
    rinOptions: { continuity: { overviewTimeoutMs: 60 } },
  });

  // Slow continuity.overview exceeds 60ms budget -> personal-only cleanly.
  w.continuity!.overviewDelayMs = 250;
  const callsBeforeTimeout = w.continuity!.overviewCalls.length;
  const pending = w.owner.call(rinNow, {});
  await eventually(() => w.continuity!.overviewCalls.length > callsBeforeTimeout);
  // The timeout runs on the injected host clock: advancing virtual time fires it deterministically.
  await w.clock.advance(60);
  const timedOut = await pending;
  expect(timedOut.availability).toBe("personal-only");
  if (timedOut.availability !== "personal-only") throw new Error("expected personal-only");
  expect(timedOut.board).toBeNull();
  expect(timedOut.reason).toBe("Continuity overview timed out");

  // Internal failure with sensitive text -> generic safe non-leaking reason.
  w.continuity!.overviewDelayMs = 0;
  w.continuity!.overviewError = new Error("SQLITE_BUSY on /private/secret/scope-xyz");
  const failed = await w.owner.call(rinNow, {});
  expect(failed.availability).toBe("personal-only");
  if (failed.availability !== "personal-only") throw new Error("expected personal-only");
  expect(failed.reason).toBe("Continuity board is temporarily unavailable");
  expect(failed.reason).not.toContain("secret");
  expect(failed.reason).not.toContain("SQLITE_BUSY");
});

test("continuity.signal.changed is idempotent for same (id, rev), queues next-contact held by default, and clears only matching occasion", async () => {
  const w = await setupWorld({ withContinuity: true });

  // Open an unrelated Rin occasion and hold an attention item on it.
  const unrelated = await w.owner.call(rinNotice, { key: "ops:deploy", kind: "ops", text: "Deploy pending" });
  await eventually(() => w.told.length === 1);
  const unrelatedHeld = await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: unrelated.occasion! },
    decision: "next-contact",
    text: "Deploy still awaits sign-off.",
  });
  expect(unrelatedHeld.outcome).toBe("held");

  const sig: ContinuitySignalData = {
    id: "sig-ret-1",
    rev: 1,
    stream: "ws-acp",
    detector: "return",
    title: "Return condition matched",
    why: "Transport smoke passed on target version.",
    refs: ["ev-1"],
    trigger: "tr-1",
    state: "visible",
    until: null,
    changedAt: NOON,
  };
  w.continuity!.signals.set(`proj-a\0${sig.id}`, sig);

  // Ingest the exact same (id, rev) TWICE.
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", sig, "ev-dup-1", NOON));
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", sig, "ev-dup-2", NOON + 10));

  const expectedKey = continuityOccasionKey("proj-a", sig.id);
  expect(expectedKey).toBe("continuity/proj-a/sig-ret-1");
  expect(parseContinuityOccasionKey(expectedKey)).toEqual({ scopeId: "proj-a", signalId: "sig-ret-1" });

  await eventually(() =>
    w.host.db.client.select().from(rinOccasions).all().some((o) => o.key === expectedKey && o.status === "open"),
  );
  // Wait for the queued held attention item and confirm duplicate event settles without incrementing count.
  await eventually(() => w.continuity!.signalGetCalls.length >= 2);
  const occ = w.host.db.client.select().from(rinOccasions).all().find((o) => o.key === expectedKey);
  expect(occ).toBeDefined();
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return (
      held.items?.some(
        (item) =>
          item.subject?.kind === "occasion" &&
          item.subject?.occasion === occ!.occasion &&
          item.why === "next-contact" &&
          item.until === "contact",
      ) ?? false
    );
  });

  const continuityOccasions = w.host.db.client.select().from(rinOccasions).all().filter((o) => o.key === expectedKey);
  expect(continuityOccasions).toHaveLength(1);
  expect(continuityOccasions[0]?.count).toBe(1);
  expect(continuityOccasions[0]?.status).toBe("open");
  expect(continuityOccasions[0]?.decision).toBeNull();

  // Default next-contact: zero unsolicited agent turns for continuity signal, zero telegram.send pushes.
  expect(w.told).toHaveLength(1); // Only the unrelated ops:deploy occasion earlier.
  expect(w.sent).toEqual([]);

  // Direct now/insist remain refused under default next-contact; explicit next-contact is allowed and stays held.
  const occSubject = { kind: "occasion", occasion: continuityOccasions[0]!.occasion } as const;
  await expect(w.rin.call(rinAttend, { subject: occSubject, decision: "now", text: "Push" })).rejects.toThrow("Proactive delivery");
  await expect(w.rin.call(rinAttend, { subject: occSubject, decision: "insist", text: "Insist" })).rejects.toThrow("never generate insist");
  const heldAgain = await w.rin.call(rinAttend, { subject: occSubject, decision: "next-contact", text: "Hold until contact" });
  expect(heldAgain.outcome).toBe("held");
  expect(w.sent).toEqual([]);

  // Verify cleared, snoozed, and closed each end ONLY the matching continuity occasion, leaving ops:deploy untouched.
  for (const [idx, endState] of (["cleared", "snoozed", "closed"] as const).entries()) {
    const sigId = `sig-end-${String(idx + 1)}`;
    const openSig: ContinuitySignalData = { ...sig, id: sigId, rev: 1, state: "visible" };
    const key = continuityOccasionKey("proj-a", sigId);
    w.continuity!.signals.set(`proj-a\0${sigId}`, openSig);
    await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", openSig, `ev-open-${idx}`, NOON + idx * 100));
    await eventually(() => w.host.db.client.select().from(rinOccasions).all().some((o) => o.key === key && o.status === "open"));

    const endedSig: ContinuitySignalData = {
      ...openSig,
      rev: 2,
      state: endState,
      until: endState === "snoozed" ? NOON + HOUR : null,
    };
    w.continuity!.signals.set(`proj-a\0${sigId}`, endedSig);
    await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", endedSig, `ev-end-${idx}`, NOON + idx * 100 + 50));
    await eventually(() => w.host.db.client.select().from(rinOccasions).all().some((o) => o.key === key && o.status === "ended"));
  }

  // Unrelated ops:deploy occasion and its held item remain completely untouched!
  const opsRow = w.host.db.client.select().from(rinOccasions).all().find((o) => o.key === "ops:deploy");
  expect(opsRow?.status).toBe("open");
  const activeAttention = await w.owner.call(rinAttention, { status: "held" });
  expect(activeAttention.items?.map((i) => i.item)).toContain(unrelatedHeld.item!);
});

test("promise signal deduplicates against existing commitment reminder without double-notifying", async () => {
  const w = await setupWorld({ withContinuity: true, withCommitments: true });

  // Create a real commitment that falls due and is delivered to Rin.
  const made = await w.owner.call(commitmentMake, {
    text: "Send API spec to partner",
    description: "Send API spec",
    to: "rin",
    party: "owner",
    due: NOON + 60_000,
  });
  await w.clock.advance(60_000);
  await eventually(async () => (await w.records("commitment.delivered")).length === 1);
  const toldBeforeSignal = w.told.length;

  // Continuity emits a `promise` signal referencing the exact same commitment ID.
  const promiseSig: ContinuitySignalData = {
    id: "sig-prom-1",
    rev: 1,
    stream: "ws-acp",
    detector: "promise",
    title: `Promise due: ${made.id}`,
    why: `Commitment ${made.id} reached its deadline without a closing receipt.`,
    refs: [made.id],
    trigger: null,
    state: "visible",
    until: null,
    changedAt: w.clock.now(),
  };
  w.continuity!.signals.set(`proj-a\0${promiseSig.id}`, promiseSig);
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", promiseSig, "ev-prom-1", w.clock.now()));
  await eventually(() => w.continuity!.signalGetCalls.some((c) => c.id === "sig-prom-1"));

  // Allow any async handlers to flush and verify zero duplicate continuity occasion and zero second notification.
  await new Promise((r) => setTimeout(r, 30));
  const continuityOccasions = w.host.db.client
    .select()
    .from(rinOccasions)
    .all()
    .filter((o) => o.key.startsWith("continuity/"));
  expect(continuityOccasions).toHaveLength(0);
  expect(w.told.length).toBe(toldBeforeSignal);
  expect(w.sent).toEqual([]);

  // `rin.now` links `signalId` onto the commitment item so UI deduplicates them into one card.
  const nowRes = await w.owner.call(rinNow, {});
  expect(nowRes.availability).toBe("ready");
  const comItem = nowRes.personal.items.find((item) => item.kind === "commitment" && item.id === made.id);
  expect(comItem).toBeDefined();
  expect(comItem?.signalId).toBe("sig-prom-1");
});

test("proactiveDelivery opt-in re-verifies signal freshness before telegram.send and suppresses when Continuity is unavailable on reconnect", async () => {
  const first = await setupWorld({
    withContinuity: true,
    start: new Date(2026, 10, 20, 23, 30).getTime(), // Quiet hours active!
    rinOptions: { continuity: { proactiveDelivery: true } },
  });

  const sig: ContinuitySignalData = {
    id: "sig-proactive-1",
    rev: 1,
    stream: "ws-acp",
    detector: "return",
    title: "ACP ready",
    why: "Verified in smoke test.",
    refs: ["ev-1"],
    trigger: "tr-1",
    state: "visible",
    until: null,
    changedAt: first.clock.now(),
  };
  first.continuity!.signals.set(`proj-a\0${sig.id}`, sig);
  await first.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", sig, "ev-p1", first.clock.now()));
  await eventually(() => first.told.length === 1);

  const occ = first.host.db.client.select().from(rinOccasions).all().find((o) => o.key === "continuity/proj-a/sig-proactive-1")!;
  // Unrelated Rin occasion also held for quiet-end.
  const other = await first.owner.call(rinNotice, { key: "ops:backup", kind: "ops", text: "Backup warning" });
  await eventually(() => first.told.length === 2);

  // Rin decides `now` during quiet hours -> both are held until quiet-end.
  const heldCont = await first.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: occ.occasion },
    decision: "now",
    text: "ACP smoke passed.",
  });
  const heldOther = await first.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: other.occasion! },
    decision: "now",
    text: "Backup warning needs review.",
  });
  expect(heldCont.outcome).toBe("held");
  expect(heldOther.outcome).toBe("held");
  expect(first.sent).toEqual([]);

  // Copy state to a restarted host WITHOUT Continuity (simulating temporary unavailability on reconnect).
  const snapshotPath = first.home;
  await first.host.close();

  const restartedOffline = await setupWorld({
    withContinuity: false,
    start: new Date(2026, 10, 21, 7, 59).getTime(),
    rinOptions: { continuity: { proactiveDelivery: true } },
    prepareHome: async (dest) => {
      await cp(snapshotPath, dest, { recursive: true });
    },
  });

  // Advance past quiet-end (08:00): unrelated backup warning IS delivered, while continuity occasion is suppressed (not deleted, not sent!).
  await restartedOffline.clock.advance(2 * 60_000);
  await eventually(() => restartedOffline.sent.length === 1);
  await eventually(async () => (await restartedOffline.records("rin.attention.said")).length === 1);
  expect(restartedOffline.sent).toEqual(["Backup warning needs review."]);
  const contRowOffline = restartedOffline.host.db.client
    .select()
    .from(rinOccasions)
    .all()
    .find((o) => o.key === "continuity/proj-a/sig-proactive-1");
  expect(contRowOffline?.status).toBe("open");

  // Now restart WITH Continuity online where sig-proactive-1 has transitioned to cleared -> reconcile closes ONLY it!
  const snapshot2 = restartedOffline.home;
  await restartedOffline.host.close();
  const restartedOnline = await setupWorld({
    withContinuity: true,
    start: new Date(2026, 10, 21, 9, 0).getTime(),
    rinOptions: { continuity: { proactiveDelivery: true } },
    prepareHome: async (dest) => {
      await cp(snapshot2, dest, { recursive: true });
    },
  });
  restartedOnline.continuity!.signals.set(`proj-a\0${sig.id}`, { ...sig, rev: 2, state: "cleared" });
  // Trigger view.changed to reconcile immediately (in case startup reconcile ran before signal map populated).
  await restartedOnline.emitContinuity("continuity.view.changed", {
    v: 1,
    eventId: "ev-view-1",
    scopeId: "proj-a",
    entityId: "board",
    rev: 2,
    at: restartedOnline.clock.now(),
    correlationId: "corr-view-1",
    causationId: null,
    origin: "continuity",
    data: { sections: ["attention"], streamId: null },
  });

  await eventually(() =>
    restartedOnline.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((o) => o.key === "continuity/proj-a/sig-proactive-1" && o.status === "ended"),
  );
  // Unrelated ops:backup occasion stayed untouched, and view.changed triggered ZERO unsolicited Rin turns.
  const otherRow = restartedOnline.host.db.client.select().from(rinOccasions).all().find((o) => o.key === "ops:backup");
  expect(otherRow?.status).toBe("open");
  expect(restartedOnline.told).toEqual([]);
  expect(restartedOnline.sent).toEqual([]);
});

test("proactiveDelivery re-checks signal state right before telegram.send and drops stale signals", async () => {
  const w = await setupWorld({
    withContinuity: true,
    start: NOON,
    rinOptions: { continuity: { proactiveDelivery: true } },
  });

  const staleSig: ContinuitySignalData = {
    id: "sig-stale-1",
    rev: 1,
    stream: "ws-acp",
    detector: "return",
    title: "Stale signal",
    why: "Was visible momentarily.",
    refs: ["ev-1"],
    trigger: "tr-1",
    state: "visible",
    until: null,
    changedAt: NOON,
  };
  w.continuity!.signals.set(`proj-a\0${staleSig.id}`, staleSig);
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", staleSig, "ev-st-1", NOON));
  await eventually(() => w.told.length === 1);

  const staleOcc = w.host.db.client.select().from(rinOccasions).all().find((o) => o.key === "continuity/proj-a/sig-stale-1")!;
  // Signal clears on Continuity before Rin sends!
  w.continuity!.signals.set(`proj-a\0${staleSig.id}`, { ...staleSig, rev: 2, state: "cleared" });

  await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: staleOcc.occasion },
    decision: "now",
    text: "Stale update",
  });
  await eventually(async () => (await w.records("rin.attention.dropped")).length === 1);
  expect(w.sent).toEqual([]);

  // A still-visible signal passes pre-send verification and sends once via existing channel.
  const freshSig: ContinuitySignalData = { ...staleSig, id: "sig-fresh-1", title: "Fresh signal" };
  w.continuity!.signals.set(`proj-a\0${freshSig.id}`, freshSig);
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", freshSig, "ev-fr-1", NOON + 10));
  await eventually(() => w.told.length === 2);

  const freshOcc = w.host.db.client.select().from(rinOccasions).all().find((o) => o.key === "continuity/proj-a/sig-fresh-1")!;
  await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: freshOcc.occasion },
    decision: "now",
    text: "Fresh update",
  });
  await eventually(async () => (await w.records("rin.attention.said")).length === 1);
  expect(w.sent).toEqual(["Fresh update"]);
});

test("rin.briefing appends a bounded ~700-token Continuity summary when relevant and emits metadata-only rin.now.changed", async () => {
  const w = await setupWorld({ withContinuity: true });
  await eventually(() => w.continuity!.overviewCalls.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Non-empty streams and signals appear cleanly in briefing, bounded within 700-token state budget.
  const longGoal = "Detailed workstream progress summary. ".repeat(30);
  w.continuity!.boardFactory = (_input, nowMs) => ({
    v: 1,
    at: 50,
    asOf: nowMs,
    since: 0,
    attention: {
      items: Array.from({ length: 5 }, (_, i) => ({
        id: `sig-b-${i}`,
        rev: 1,
        stream: `ws-${i}`,
        detector: "return" as const,
        title: `Signal ${i} ${"T".repeat(120)}`,
        why: `Evidence details ${"W".repeat(300)}`,
        refs: [`ev-${i}`],
        trigger: null,
        state: "visible" as const,
        until: null,
        changedAt: nowMs,
      })),
      nextCursor: null,
      at: 50,
    },
    streams: {
      items: Array.from({ length: 5 }, (_, i) => ({
        id: `ws-${i}`,
        scope: "proj-a",
        title: `Workstream ${i} ${"X".repeat(100)}`,
        goal: longGoal.slice(0, 950),
        state: "active" as const,
        rev: 1,
        changedAt: nowMs,
        delta: { text: `Latest delta ${"D".repeat(300)}`, refs: [`ev-${i}`] },
        openLoops: 1,
        sessionCount: 1,
        disputed: false,
      })),
      nextCursor: null,
      at: 50,
    },
    changes: { items: [], nextCursor: null, at: 50 },
    dreams: { items: [], nextCursor: null, at: 50 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  });

  const briefing = await w.owner.call(rinBriefing, { agent: "rin" });
  expect(briefing.text).toContain("Active Continuity workstreams:");
  expect(briefing.text).toContain("Visible Continuity signals:");
  expect(Buffer.byteLength(briefing.text, "utf8")).toBeLessThanOrEqual(700 * 4);

  // Empty board -> returns empty Continuity block.
  w.continuity!.boardFactory = (_input, nowMs) => ({
    v: 1,
    at: 51,
    asOf: nowMs,
    since: 0,
    attention: { items: [], nextCursor: null, at: 51 },
    streams: { items: [], nextCursor: null, at: 51 },
    changes: { items: [], nextCursor: null, at: 51 },
    dreams: { items: [], nextCursor: null, at: 51 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  });
  expect((await w.owner.call(rinBriefing, { agent: "rin" })).text).toBe("");

  // Trigger personal projection changes and verify metadata-only `rin.now.changed` (`{ rev }` only, strictly increasing).
  await w.owner.call(rinCaseTrack, { subject: "Secret client note", expected: "Reply", due: NOON + HOUR });
  await w.owner.call(rinNotice, { key: "ops:check", kind: "ops", text: "Private detail" });
  await eventually(async () => (await w.records(RinNowChanged.name)).length >= 2);
  const nowChangedRecords = await w.records(RinNowChanged.name);
  let prevRev = 0;
  for (const row of nowChangedRecords) {
    const data = row.data as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(["rev"]);
    expect(typeof data["rev"]).toBe("number");
    expect((data["rev"] as number) > prevRev).toBe(true);
    prevRev = data["rev"] as number;
    expect(JSON.stringify(data)).not.toContain("Secret");
    expect(JSON.stringify(data)).not.toContain("Private");
  }

  // Clients cannot forge `rin.now.changed` directly (`providerOnly: "rin"`).
  await expect(w.owner.emit(RinNowChanged, { rev: 999 })).rejects.toThrow();
});

test("restart summaries surface active and interrupted workstreams in rin.now and rin.briefing while filtering child fragments and scopes", async () => {
  const w = await setupWorld({ withContinuity: true, start: NOON });
  await eventually(() => w.continuity!.overviewCalls.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const workstream = (overrides: {
    id: string;
    scope: string;
    title: string;
    changedAt: number;
    state?: "active" | "waiting" | "provisional";
  }) => ({
    id: overrides.id,
    scope: overrides.scope,
    title: overrides.title,
    goal: `Goal for ${overrides.title}`,
    state: overrides.state ?? ("active" as const),
    rev: 1,
    changedAt: overrides.changedAt,
    delta: { text: `Latest delta for ${overrides.title}`, refs: ["ev-ws"] },
    openLoops: 1,
    sessionCount: 1,
    disputed: false,
  });
  w.continuity!.boardFactory = (_input, nowMs) => ({
    v: 1,
    at: 60,
    asOf: nowMs,
    since: 0,
    attention: { items: [], nextCursor: null, at: 60 },
    streams: {
      items: [
        workstream({ id: "ws-live", scope: "proj-a", title: "Live refactor", changedAt: NOON }),
        workstream({ id: "ws-nested", scope: "proj-a", title: "Fix nested menus", changedAt: NOON }),
        workstream({ id: "ws-old", scope: "proj-a", title: "Interrupted migration", changedAt: NOON - 60_000 }),
        workstream({ id: "ws-sub-1", scope: "proj-a", title: "subagent audit fragment", changedAt: NOON - 30_000 }),
        workstream({ id: "ws-other", scope: "proj-b", title: "Other scope work", changedAt: NOON - 20_000 }),
      ],
      nextCursor: null,
      at: 60,
    },
    changes: { items: [], nextCursor: null, at: 60 },
    dreams: { items: [], nextCursor: null, at: 60 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  });

  const scopedNow = await w.owner.call(rinNow, { scope: "proj-a", limit: 10 });
  expect(scopedNow.availability).toBe("ready");
  const workItems = scopedNow.personal.items.filter((item) => item.kind === "workstream");
  expect(workItems.map((item) => item.id)).toEqual(["ws-old", "ws-live", "ws-nested"]);
  expect(workItems[0]?.text).toContain("Interrupted workstream: Interrupted migration");
  expect(workItems[1]?.text).toContain("Workstream: Live refactor");
  expect(workItems[2]?.text).toContain("Workstream: Fix nested menus");
  expect(workItems[0]?.signalId).toBeNull();
  expect(scopedNow.personal.brief).toBe("1 interrupted workstream and 2 active workstreams.");

  const briefing = await w.owner.call(rinBriefing, { agent: "rin" });
  expect(briefing.text).toContain("Interrupted Continuity workstreams:");
  expect(briefing.text).toContain("Interrupted migration [interrupted, active]");
  expect(briefing.text).toContain("Active Continuity workstreams:");
  expect(briefing.text).toContain("Live refactor [active]");
  expect(briefing.text).toContain("Fix nested menus [active]");
  expect(briefing.text).not.toContain("subagent audit fragment");
});

test("same-clock restart surfaces a previously active stream once and resumed work is not interrupted", async () => {
  const boardFactory: NonNullable<MockContinuityControl["boardFactory"]> = (_input, nowMs) => ({
    v: 1,
    at: 61,
    asOf: nowMs,
    since: 0,
    attention: { items: [], nextCursor: null, at: 61 },
    streams: {
      items: [
        {
          id: "ws-persist",
          scope: "proj-a",
          title: "Persisted workstream",
          goal: "Finish the migration",
          state: "active",
          rev: 1,
          changedAt: NOON,
          delta: { text: "Stopped mid-step", refs: ["ev-ws"] },
          openLoops: 1,
          sessionCount: 1,
          disputed: false,
        },
      ],
      nextCursor: null,
      at: 61,
    },
    changes: { items: [], nextCursor: null, at: 61 },
    dreams: { items: [], nextCursor: null, at: 61 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  });
  const first = await setupWorld({ withContinuity: true, start: NOON, boardFactory });
  await eventually(() =>
    first.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((o) => o.key.includes("ws-persist") && o.status === "open"),
  );
  await eventually(async () => {
    const held = await first.owner.call(rinAttention, { status: "held", detail: "full" });
    return held.items?.some((item) => item.text.includes("Persisted workstream")) ?? false;
  });
  const firstNow = await first.owner.call(rinNow, { scope: "proj-a" });
  const persistedItem = firstNow.personal.items.find((item) => item.kind === "workstream");
  expect(persistedItem?.text).toContain("Interrupted workstream: Persisted workstream");

  const snapshot = first.home;
  await first.host.close();
  const second = await setupWorld({
    withContinuity: true,
    start: NOON,
    boardFactory,
    prepareHome: async (dest) => {
      await cp(snapshot, dest, { recursive: true });
    },
  });
  await eventually(() => second.continuity!.overviewCalls.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const workstreamOccasions = second.host.db.client
    .select()
    .from(rinOccasions)
    .all()
    .filter((o) => o.key.includes("ws-persist"));
  expect(workstreamOccasions).toHaveLength(1);
  expect(workstreamOccasions[0]?.count).toBe(1);
  const heldAfterRestart = await second.owner.call(rinAttention, { status: "held", detail: "full" });
  expect((heldAfterRestart.items ?? []).filter((item) => item.text.includes("Persisted workstream"))).toHaveLength(1);

  // A stream resumed/updated at the same clock reading is no longer marked interrupted.
  const resumedFactory: NonNullable<MockContinuityControl["boardFactory"]> = (input, nowMs) => {
    const base = boardFactory(input, nowMs);
    return {
      ...base,
      streams: {
        ...base.streams,
        items: base.streams.items.map((ws) => ({ ...ws, rev: 2, changedAt: NOON })),
      },
    };
  };
  second.continuity!.boardFactory = resumedFactory;
  const resumedNow = await second.owner.call(rinNow, { scope: "proj-a" });
  const resumedItem = resumedNow.personal.items.find((item) => item.kind === "workstream");
  expect(resumedItem?.text).toContain("Workstream: Persisted workstream");
  expect(resumedItem?.text).not.toContain("Interrupted");
});

test("continuity.view.changed closes resumed or completed workstream interruptions only on verified reads", async () => {
  const makeWs = (
    id: string,
    title: string,
    overrides: {
      state?: "provisional" | "active" | "waiting" | "done" | "archived";
      rev?: number;
      changedAt?: number;
    } = {},
  ) => ({
    id,
    scope: "proj-a",
    title,
    goal: `Goal for ${title}`,
    state: overrides.state ?? ("active" as const),
    rev: overrides.rev ?? 1,
    changedAt: overrides.changedAt ?? NOON - 60_000,
    delta: { text: `Delta for ${title}`, refs: ["ev-ws"] },
    openLoops: 1,
    sessionCount: 1,
    disputed: false,
  });
  const initial = [
    makeWs("ws-resume", "Resume me"),
    makeWs("ws-done", "Finish me"),
    makeWs("ws-other", "Keep me"),
  ];
  let boardItems: z.output<typeof ContinuityBoard>["streams"]["items"] = [...initial];
  const boardFactory: NonNullable<MockContinuityControl["boardFactory"]> = (_input, nowMs) => ({
    v: 1,
    at: 62,
    asOf: nowMs,
    since: 0,
    attention: { items: [], nextCursor: null, at: 62 },
    streams: { items: boardItems, nextCursor: null, at: 62 },
    changes: { items: [], nextCursor: null, at: 62 },
    dreams: { items: [], nextCursor: null, at: 62 },
    health: { status: "ok", lastScan: nowMs, pending: 0, delayed: 0, unreadable: 0, reason: null },
  });
  const w = await setupWorld({ withContinuity: true, start: NOON, boardFactory });
  const workstreamOccasions = () =>
    w.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .filter((o) => o.key.startsWith("continuity-ws:"));
  await eventually(() => workstreamOccasions().filter((o) => o.status === "open").length === 3);
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return (held.items ?? []).length === 3;
  });

  const unrelated = await w.owner.call(rinNotice, { key: "ops:keep", kind: "ops", text: "Unrelated notice" });
  await eventually(() => w.told.length === 1);
  const unrelatedHeld = await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: unrelated.occasion! },
    decision: "next-contact",
    text: "Unrelated hold",
  });
  expect(unrelatedHeld.outcome).toBe("held");

  let viewSeq = 0;
  const emitView = async (streamId: string): Promise<void> => {
    viewSeq += 1;
    await w.emitContinuity("continuity.view.changed", {
      v: 1,
      eventId: `ev-view-${String(viewSeq)}`,
      scopeId: "proj-a",
      entityId: streamId,
      rev: viewSeq + 1,
      at: w.clock.now(),
      correlationId: `corr-view-${String(viewSeq)}`,
      causationId: null,
      origin: "continuity",
      data: { sections: ["streams", "changes"], streamId },
    });
  };

  // A failed/partial overview read must leave every interruption and held item untouched.
  w.continuity!.overviewError = new Error("partial read unavailable");
  const callsBeforeFailed = w.continuity!.overviewCalls.length;
  await emitView("ws-resume");
  await eventually(() => w.continuity!.overviewCalls.length > callsBeforeFailed);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(workstreamOccasions().filter((o) => o.status === "open")).toHaveLength(3);
  expect((await w.owner.call(rinAttention, { status: "held", detail: "full" })).items ?? []).toHaveLength(4);

  // Partial board read has ws-resume present (resumed), ws-done verified done via get, and ws-other's get failing.
  w.continuity!.overviewError = undefined;
  boardItems = [{ ...initial[0]!, rev: 2, changedAt: NOON, delta: { text: "Resumed now", refs: ["ev-ws"] } }];
  w.continuity!.workstreamGet = (input) => {
    if (input.id === "ws-done") return { ...initial[1]!, state: "done", rev: 2, changedAt: NOON };
    if (input.id === "ws-other") throw new Error("read failed");
    throw new Error("NOT_FOUND");
  };
  const callsBeforeResume = w.continuity!.overviewCalls.length;
  await emitView("ws-resume");
  await eventually(() => w.continuity!.overviewCalls.length > callsBeforeResume);
  await eventually(() => {
    const all = workstreamOccasions();
    return (
      all.find((o) => o.key.endsWith("ws-resume"))?.status === "ended" &&
      all.find((o) => o.key.endsWith("ws-done"))?.status === "ended"
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(workstreamOccasions().find((o) => o.key.endsWith("ws-other"))?.status).toBe("open");
  const heldAfterPartial = await w.owner.call(rinAttention, { status: "held", detail: "full" });
  expect(heldAfterPartial.items ?? []).toHaveLength(2);
  const heldAfterPartialIds = (heldAfterPartial.items ?? []).map((item) => item.item);
  expect(heldAfterPartialIds).toContain(unrelatedHeld.item!);
  const heldAfterPartialOccasions = (heldAfterPartial.items ?? []).map((item) =>
    item.subject?.kind === "occasion" ? item.subject.occasion : undefined,
  );
  expect(heldAfterPartialOccasions).toContain(
    workstreamOccasions().find((o) => o.key.endsWith("ws-other"))?.occasion,
  );

  // Absent from an empty partial board but verified resumed via get -> closes the last workstream occasion.
  boardItems = [];
  w.continuity!.workstreamGet = (input) => {
    if (input.id === "ws-other") return { ...initial[2]!, state: "active", rev: 2, changedAt: NOON };
    throw new Error("NOT_FOUND");
  };
  const callsBeforeOther = w.continuity!.overviewCalls.length;
  await emitView("ws-other");
  await eventually(() => w.continuity!.overviewCalls.length > callsBeforeOther);
  await eventually(() => workstreamOccasions().find((o) => o.key.endsWith("ws-other"))?.status === "ended");
  await new Promise((resolve) => setTimeout(resolve, 25));
  const finalHeld = await w.owner.call(rinAttention, { status: "held", detail: "full" });
  expect((finalHeld.items ?? []).map((item) => item.item)).toContain(unrelatedHeld.item!);
  expect((finalHeld.items ?? []).filter((item) => item.item !== unrelatedHeld.item)).toHaveLength(0);
});

test("default next-contact holds Continuity signals quietly through quiet hours with zero agent turns and zero sends", async () => {
  const late = new Date(2026, 10, 20, 23, 30).getTime();
  const w = await setupWorld({ withContinuity: true, start: late });
  const sig: ContinuitySignalData = {
    id: "sig-night-1",
    rev: 1,
    stream: "ws-acp",
    detector: "return",
    title: "Night signal",
    why: "Return condition matched at night.",
    refs: ["ev-night"],
    trigger: "tr-night",
    state: "visible",
    until: null,
    changedAt: late,
  };
  w.continuity!.signals.set(`proj-a\0${sig.id}`, sig);
  await w.emitContinuity("continuity.signal.changed", signalEnvelope("proj-a", sig, "ev-night-1", late));
  const key = continuityOccasionKey("proj-a", sig.id);
  await eventually(() => w.host.db.client.select().from(rinOccasions).all().some((o) => o.key === key && o.status === "open"));
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return held.items?.some((item) => item.why === "next-contact" && item.until === "contact") ?? false;
  });
  const quietNow = await w.owner.call(rinNow, {});
  expect(quietNow.personal.brief).toContain("Quiet hours active");
  expect(quietNow.personal.items.some((item) => item.kind === "attention" && item.signalId === sig.id)).toBe(true);

  // Even after quiet hours pass, a next-contact item stays held for contact instead of being pushed at night/background.
  await w.clock.advance(9 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(w.told).toEqual([]);
  expect(w.sent).toEqual([]);
  expect((await w.records("rin.attention.said")).length).toBe(0);

  const nowRes = await w.owner.call(rinNow, {});
  expect(nowRes.personal.items.some((item) => item.kind === "attention" && item.signalId === sig.id)).toBe(true);
  const briefing = await w.owner.call(rinBriefing, { agent: "rin" });
  expect(briefing.text).toContain("Night signal");
});

test("Section 12.1 migration & isolation invariants: zero DDL changes to rin_* tables and zero @niwa-labs/continuity imports", async () => {
  const w = await setupWorld({ withContinuity: false });

  // Applied migrations for Rin remain strictly versions 1 and 2 — zero new migrations.
  expect(w.host.db.appliedMigrations("rin").map((m) => [m.version, m.name])).toEqual([
    [1, "create_rin_tables"],
    [2, "add_reactive_request_ids_and_say_attempts"],
  ]);

  // Exact set of `rin_*` tables is preserved verbatim.
  const rinTables = w.host.db.sqlite
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'rin_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  expect(rinTables).toEqual([
    "rin_attention_decisions",
    "rin_attention_items",
    "rin_attention_said",
    "rin_cases",
    "rin_charter_rules",
    "rin_conversation_messages",
    "rin_corrections",
    "rin_inbox",
    "rin_notices",
    "rin_occasions",
    "rin_presence",
    "rin_say_attempts",
    "rin_self_edits",
  ]);

  // Zero compile-time dependency or import of `@niwa-labs/niwa-continuity` anywhere in `packages/rin`.
  const pkgRoot = resolve(import.meta.dir, "..");
  const manifestText = await readFile(join(pkgRoot, "package.json"), "utf8");
  expect(manifestText).not.toContain("@niwa-labs/niwa-continuity");

  for await (const rel of new Bun.Glob("src/**/*.{ts,tsx}").scan({ cwd: pkgRoot })) {
    const source = await readFile(join(pkgRoot, rel), "utf8");
    const importMatches = [...source.matchAll(/\b(?:import|export)\b[^"'`]*["'`]([^"'`]+)["'`]/g)];
    for (const match of importMatches) {
      expect(match[1]!.startsWith("@niwa-labs/niwa-continuity")).toBe(false);
    }
    expect(source).not.toMatch(/from\s+["']@niwa-labs\/continuity/);
    expect(source).not.toMatch(/import\(\s*["']@niwa-labs\/continuity/);
  }
});
