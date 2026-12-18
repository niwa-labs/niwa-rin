/**
 * Focused tests for Rin's optional live-event bridge: dynamic Zod validation with zero
 * compile-time dependency on watch/triage/swarm, graceful degradation, idempotency, child
 * filtering, host-clock purity, and the `"next-contact"` default delivery policy.
 */

import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, actionRef, grant, principalOf, record } from "@niwa-labs/niwa/core";
import type { Address, Caller, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { AGENT_TYPES, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { requests } from "@niwa-labs/niwa/requests";
import { RunFinished, RunRequested, RunStarted } from "@niwa-labs/niwa/workflow/records";
import { connect, connectAsOwner, createNiwa, eventually, messages, tempHome, testClock, timers } from "@niwa-labs/niwa/testing";
import type { NiwaApi, TestClock } from "@niwa-labs/niwa/testing";

import { rinOccasions } from "../src/db.ts";
import { rinPlugin } from "../src/plugin.ts";
import type { RinOptions } from "../src/plugin.ts";
import { rinAttend, rinAttention, rinBriefing, rinNotice, rinNow } from "../src/records.ts";

const NOON = new Date(2026, 10, 20, 12, 0).getTime();

// All optional record types are declared with unknown schemas so tests can also emit malformed
// payloads; Rin's own dynamic Zod schemas remain the validation boundary.
const OptionalWatchStuck = record("watch.stuck", z.unknown());
const OptionalWatchRecovered = record("watch.recovered", z.unknown());
const OptionalTriageReported = record("triage.reported", z.unknown());
const OptionalSwarmStateChanged = record("swarm.state-changed", z.unknown());
const OptionalSwarmClosed = record("swarm.closed", z.unknown());
const OptionalSwarmNodeChanged = record("swarm.node-changed", z.unknown());
const OptionalSwarmIncidentChanged = record("swarm.incident-changed", z.unknown());
const OptionalSwarmDecisionChanged = record("swarm.decision-changed", z.unknown());
const OptionalSwarmRollup = record("swarm.rollup", z.unknown());
const OPTIONAL_TYPES = [
  OptionalWatchStuck,
  OptionalWatchRecovered,
  OptionalTriageReported,
  OptionalSwarmStateChanged,
  OptionalSwarmClosed,
  OptionalSwarmNodeChanged,
  OptionalSwarmIncidentChanged,
  OptionalSwarmDecisionChanged,
  OptionalSwarmRollup,
] as const;

const eventWriteRef = actionRef("optional-events.write", {
  description: "Write an optional-plugin record.",
  input: z.object({ type: z.string(), data: z.unknown() }),
  output: z.object({ id: z.string() }),
});

function bind(caller: Caller): Address | undefined {
  if (caller.kind !== "client") return undefined;
  if (caller.principal?.kind === "owner") return { kind: "owner" };
  if (caller.principal?.kind === "session") return { id: String(caller.principal.id), kind: "agent" };
  return { kind: "client", id: caller.id };
}

function writer(
  name: string,
  types: readonly { name: string }[],
  extra: (api: Parameters<Parameters<typeof plugin>[1]>[0]) => void = () => {},
): Plugin {
  return plugin(name, (api) => {
    api.declare(...(types as never[]));
    api.action(
      action(
        actionRef(`${name}.write`, {
          description: "Write a record of a declared type.",
          input: z.object({ type: z.string(), data: z.unknown() }),
          output: z.object({ id: z.string() }),
        }),
        {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            const type = types.find((one) => one.name === input.type);
            if (type === undefined) throw new Error(`no type ${input.type}`);
            return { id: String((await ctx.emit(type as never, input.data as never)).id) };
          },
        },
      ),
    );
    extra(api);
  });
}

function optionalWriter(): Plugin {
  return plugin("optional-events", (api) => {
    api.declare(...OPTIONAL_TYPES);
    api.action(
      action(eventWriteRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const type = OPTIONAL_TYPES.find((one) => one.name === input.type);
          if (type === undefined) throw new Error(`no type ${input.type}`);
          return { id: String((await ctx.emit(type as never, input.data as never)).id) };
        },
      }),
    );
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

interface TestWorld {
  readonly home: string;
  readonly clock: TestClock;
  readonly host: ReturnType<typeof createNiwa>;
  readonly owner: NiwaApi;
  readonly rin: NiwaApi;
  readonly told: string[];
  readonly sent: string[];
  readonly records: (type: string) => Promise<StoredRecord[]>;
  readonly emitEvent: (type: string, data: unknown) => Promise<string>;
}

async function setupWorld(opts: { withEvents?: boolean; start?: number; rinOptions?: Partial<RinOptions> } = {}): Promise<TestWorld> {
  const home = await tempHome();
  const clock = testClock(opts.start ?? NOON);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  const told: string[] = [];
  const sent: string[] = [];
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
            return { turn: `fact-${(told.length + 0xb00000).toString(16)}` };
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
  if (opts.withEvents !== false) plugins.push(optionalWriter());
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
    token: host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*"]) }),
  });
  cleanups.push(() => owner.close());
  cleanups.push(() => rin.close());

  return {
    home: home.path,
    clock,
    host,
    owner,
    rin,
    told,
    sent,
    records: async (type: string) => (await host.records.read()).filter((row) => row.type === type),
    emitEvent: async (type, data) => (await owner.call(eventWriteRef, { type, data })).id,
  };
}

const openOccasions = (w: TestWorld) =>
  w.host.db.client.select().from(rinOccasions).all().filter((row) => row.status === "open");

test("watch and triage anomalies coalesce idempotently, clear on recovery, and ignore child subjects", async () => {
  const w = await setupWorld();
  const subject = "session:claude abc";

  const stuck = { subject, since: NOON - 5000, last: NOON - 1000, kind: "silent" };
  await w.emitEvent("watch.stuck", stuck);
  await eventually(() => openOccasions(w).length === 1);
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return (
      held.items?.some(
        (item) =>
          item.subject?.kind === "occasion" &&
          item.why === "next-contact" &&
          item.until === "contact" &&
          item.text.includes("is stuck"),
      ) ?? false
    );
  });

  // Replaying the same anomaly with another record id does not add an occasion/count.
  await w.emitEvent("watch.stuck", stuck);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const afterDuplicate = openOccasions(w);
  expect(afterDuplicate).toHaveLength(1);
  expect(afterDuplicate[0]?.count).toBe(1);
  expect(afterDuplicate[0]?.decision).toBeNull();
  expect(w.told).toEqual([]);
  expect(w.sent).toEqual([]);

  // Triage for the same subject coalesces into the same anomaly and refreshes the held text.
  const report = {
    id: "tri-1",
    subject,
    trigger: "watch.stuck",
    tier: "standard",
    verdict: {
      category: "stuck",
      confidence: "high",
      summary: "Tool loop never narrows its search.",
      recommendedAction: "restart",
    },
  };
  await w.emitEvent("triage.reported", report);
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return held.items?.some((item) => item.text.includes("Tool loop never narrows")) ?? false;
  });
  expect(openOccasions(w)).toHaveLength(1);
  const afterTriage = openOccasions(w)[0]!;
  expect(afterTriage.count).toBeGreaterThanOrEqual(2);

  // Duplicate triage report id stays idempotent.
  const countAfterTriage = afterTriage.count;
  await w.emitEvent("triage.reported", report);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(openOccasions(w)[0]?.count).toBe(countAfterTriage);

  // Recovery clears the anomaly and its held item.
  await w.emitEvent("watch.recovered", { subject, since: NOON - 5000, kind: "silent" });
  await eventually(() =>
    w.host.db.client.select().from(rinOccasions).all().some((row) => row.status === "ended" && row.kind === "anomaly"),
  );
  expect(openOccasions(w)).toHaveLength(0);
  const heldAfter = await w.owner.call(rinAttention, { status: "held", detail: "full" });
  expect(heldAfter.items ?? []).toHaveLength(0);

  // Nested subagent / child-session subjects never create standalone anomaly occasions.
  await w.emitEvent("watch.stuck", {
    subject: "session:actor-kind main.sub-1",
    since: NOON,
    last: NOON + 1,
    kind: "looping",
  });
  await w.emitEvent("triage.reported", {
    ...report,
    id: "tri-child",
    subject: "subagent child-session",
  });
  await w.emitEvent("watch.stuck", { subject: 42 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(openOccasions(w)).toHaveLength(0);
  expect(w.told).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("swarm completion, failure, attention, node and decision events open and resolve occasions", async () => {
  const w = await setupWorld();

  // Blocked node opens; accepted node resolves it.
  await w.emitEvent("swarm.node-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 1,
    at: NOON,
    actorId: "lead",
    epoch: 1,
    node: "n1",
    state: "blocked",
    op: "gate",
  });
  await eventually(() => openOccasions(w).some((row) => row.key.includes("/node/n1") && row.kind === "swarm"));
  await w.emitEvent("swarm.node-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 2,
    at: NOON + 1,
    actorId: "lead",
    epoch: 1,
    node: "n1",
    state: "accepted",
  });
  await eventually(() =>
    w.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((row) => row.key.includes("/node/n1") && row.status === "ended"),
  );

  // Incident opens; resolved closes.
  await w.emitEvent("swarm.incident-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 3,
    at: NOON + 2,
    actorId: "lead",
    epoch: 1,
    key: "inc-1",
    kind: "unread-coordinator",
    state: "opened",
  });
  await eventually(() => openOccasions(w).some((row) => row.key.includes("/incident/inc-1")));
  await w.emitEvent("swarm.incident-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 4,
    at: NOON + 3,
    actorId: "lead",
    epoch: 1,
    key: "inc-1",
    kind: "unread-coordinator",
    state: "resolved",
  });
  await eventually(() =>
    w.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((row) => row.key.includes("/incident/inc-1") && row.status === "ended"),
  );

  // Pending decision opens and is kept visible in briefing while held.
  await w.emitEvent("swarm.decision-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 5,
    at: NOON + 4,
    actorId: "lead",
    epoch: 1,
    id: "dec-1",
    state: "open",
  });
  await eventually(() => openOccasions(w).some((row) => row.kind === "decision" && row.text.includes("dec-1")));
  const briefing = await w.owner.call(rinBriefing, { agent: "rin" });
  expect(briefing.text).toContain("pending decision (dec-1)");
  await w.emitEvent("swarm.decision-changed", {
    v: 1,
    mission: "m_swarm",
    rev: 6,
    at: NOON + 5,
    actorId: "lead",
    epoch: 1,
    id: "dec-1",
    state: "answered",
  });
  await eventually(() =>
    w.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((row) => row.kind === "decision" && row.status === "ended"),
  );

  // Mission failure and closed outcomes surface once per mission key.
  await w.emitEvent("swarm.state-changed", {
    v: 1,
    mission: "m_fail",
    rev: 1,
    at: NOON + 6,
    actorId: "lead",
    epoch: 1,
    from: "running",
    to: "failed",
    reason: "worker crashed",
  });
  await eventually(() => openOccasions(w).some((row) => row.key === "swarm:m_fail" && row.text.includes("failed")));
  await w.emitEvent("swarm.closed", {
    v: 1,
    mission: "m_done",
    rev: 2,
    at: NOON + 7,
    actorId: "lead",
    epoch: 1,
    outcome: "completed",
  });
  await eventually(() => openOccasions(w).some((row) => row.key === "swarm:m_done" && row.text.includes("completed")));

  // Rollup attention opens a bounded attention occasion.
  await w.emitEvent("swarm.rollup", {
    v: 1,
    mission: "m_attn",
    rev: 1,
    at: NOON + 8,
    actorId: "lead",
    epoch: 1,
    rootId: "proj-a",
    anchor: "tn-1",
    title: "Triage swarm",
    goal: "Resolve stalled work",
    attentionCount: 2,
    state: "running",
  });
  await eventually(() =>
    openOccasions(w).some((row) => row.key.includes("m_attn") && row.text.includes("needs attention")),
  );
  const nowRes = await w.owner.call(rinNow, {});
  expect(nowRes.personal.items.some((item) => item.kind === "attention" && item.text.includes("m_fail"))).toBe(true);
  expect(nowRes.personal.items.some((item) => item.kind === "attention" && item.text.includes("m_attn"))).toBe(true);
  expect(w.told).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("generic words in free-text subjects such as nested menus are not mistaken for child identifiers", async () => {
  const w = await setupWorld();
  const subject = "session:claude nested menus";
  await w.emitEvent("watch.stuck", { subject, since: NOON - 1000, last: NOON, kind: "silent" });
  await eventually(() =>
    openOccasions(w).some((row) => row.kind === "anomaly" && row.text.includes("nested menus")),
  );
  await eventually(async () => {
    const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
    return held.items?.some((item) => item.text.includes("nested menus")) ?? false;
  });
  await w.emitEvent("watch.recovered", { subject, since: NOON - 1000, kind: "silent" });
  await eventually(() => openOccasions(w).length === 0);
});

test("explicit proactive opt-in notifies Rin and allows now delivery; off keeps note only", async () => {
  const w = await setupWorld({ rinOptions: { continuity: { proactiveDelivery: "now" } } });
  await w.emitEvent("watch.stuck", {
    subject: "session:claude optin",
    since: NOON - 1000,
    last: NOON,
    kind: "silent",
  });
  await eventually(() => w.told.length === 1);
  expect(w.told[0]).toContain("session:claude optin");
  const occ = openOccasions(w).find((row) => row.kind === "anomaly");
  expect(occ).toBeDefined();
  expect(occ?.decision).toBeNull();
  const held = await w.owner.call(rinAttention, { status: "held", detail: "full" });
  expect(held.items ?? []).toHaveLength(0);
  await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: occ!.occasion },
    decision: "now",
    text: "Anomaly needs a look.",
  });
  await eventually(async () => (await w.records("rin.attention.said")).length === 1);
  expect(w.sent).toEqual(["Anomaly needs a look."]);

  const off = await setupWorld({ rinOptions: { continuity: { proactiveDelivery: "off" } } });
  await off.emitEvent("watch.stuck", {
    subject: "session:claude off",
    since: NOON - 1000,
    last: NOON,
    kind: "looping",
  });
  await eventually(() =>
    off.host.db.client
      .select()
      .from(rinOccasions)
      .all()
      .some((row) => row.kind === "anomaly" && row.decision === "note"),
  );
  expect(off.told).toEqual([]);
  expect(off.sent).toEqual([]);
  const offHeld = await off.owner.call(rinAttention, { status: "held", detail: "full" });
  expect(offHeld.items ?? []).toHaveLength(0);
});

test("Rin remains fully functional when optional event plugins are absent", async () => {
  const w = await setupWorld({ withEvents: false });
  const notice = await w.owner.call(rinNotice, { key: "ops:plain", kind: "ops", text: "Plain notice" });
  await eventually(() => w.told.length === 1);
  expect(w.told[0]).toContain("Plain notice");
  const now = await w.owner.call(rinNow, {});
  expect(now.availability).toBe("personal-only");
  expect(now.personal.items.some((item) => item.kind === "attention" && item.id === notice.occasion)).toBe(true);
  expect(w.sent).toEqual([]);
});

test("Rin runtime continuity and event sources use the injected host clock, not wall-clock timers", async () => {
  const srcRoot = join(import.meta.dir, "..", "src");
  for (const file of ["continuity.ts", "events.ts"]) {
    const source = await readFile(join(srcRoot, file), "utf8");
    expect(source).not.toMatch(/\bsetTimeout\s*\(/);
    expect(source).not.toMatch(/\bDate\.now\s*\(/);
    expect(source).not.toMatch(/\bsetInterval\s*\(/);
  }
});
