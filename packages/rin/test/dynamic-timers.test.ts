// Dynamic timer reminders for Rin: creation, firing, quiet hours, recurring lifecycles,
// creator provenance checks, honest truncation, and replay idempotency.

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cp } from "node:fs/promises";
import { z } from "zod";

import { JOURNAL_FILE, action, actionRef, grant, principalOf } from "@niwa-labs/niwa/core";
import type { Address, Caller, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { AGENT_TYPES, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { NoteCorrected, NoteErased, NoteRetracted, NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { requests } from "@niwa-labs/niwa/requests";
import {
  timer,
  timerCreate,
  timerGet,
  timerId,
  timerList,
  timerPause,
  timerRemove,
  timerResume,
  timerUpdate,
} from "@niwa-labs/niwa/timer";
import type { ScheduledTimerTrigger, TimerDef } from "@niwa-labs/niwa/timer";
import { RunFinished, RunRequested, RunStarted } from "@niwa-labs/niwa/workflow/records";
import { connect, connectAsOwner, createNiwa, eventually, messages, tempHome, testClock, timers } from "@niwa-labs/niwa/testing";
import type { NiwaApi, TestClock } from "@niwa-labs/niwa/testing";

import { CORE, HANDS, coreDigest, rinDefinition } from "../src/character.ts";
import { rinPlugin } from "../src/plugin.ts";
import type { RinOptions } from "../src/plugin.ts";
import { rinAttend, rinAttention } from "../src/records.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
/** Noon local time: outside quiet hours (23:00-08:00). */
const NOON = new Date(2026, 10, 20, 12, 0).getTime();

function bind(caller: Caller): Address | undefined {
  if (caller.kind !== "client") return undefined;
  if (caller.principal?.kind === "owner") return { kind: "owner" };
  if (caller.principal?.kind === "session") return { id: String(caller.principal.id), kind: "agent" };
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

interface World {
  readonly home: string;
  readonly host: ReturnType<typeof createNiwa>;
  readonly clock: TestClock;
  readonly told: string[];
  readonly sent: string[];
  readonly consolidated: string[];
  readonly owner: NiwaApi;
  readonly rin: NiwaApi;
  readonly lead: NiwaApi;
  readonly connectAs: (
    kind: "client" | "run" | "session" | "plugin",
    id: string,
    rules?: readonly string[],
  ) => Promise<NiwaApi>;
  readonly records: (type: string) => Promise<StoredRecord[]>;
  readonly lastOccasion: () => string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function world(
  options: {
    start?: number;
    rinOptions?: Partial<RinOptions>;
    staticTimers?: readonly (TimerDef | ScheduledTimerTrigger)[];
    prepareHome?: (path: string) => Promise<void>;
  } = {},
): Promise<World> {
  const home = await tempHome();
  await options.prepareHome?.(home.path);
  const clock = testClock(options.start ?? NOON);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  const told: string[] = [];
  const sent: string[] = [];
  const consolidated: string[] = [];

  const agentsStub = writer("agents", AGENT_TYPES, (api) => {
    api.action(action(agentTell, { recovery: "repeat", effect: "record", world: "niwa", run: async () => { throw new Error("not stubbed"); } }));
    api.action(action(agentReply, { recovery: "repeat", effect: "record", world: "niwa", run: async () => { throw new Error("not stubbed"); } }));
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
  });
  const workflowStub = writer("workflow", [RunRequested, RunStarted, RunFinished]);
  const memoryStub = writer("memory", [NoteWritten, NoteCorrected, NoteRetracted, NoteErased], (api) => {
    api.action(
      action(memoryConsolidate, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async ({ memory = "stub" }) => {
          consolidated.push(memory);
          return { memory, merged: [], lifted: [], dropped: [], retired: [] };
        },
      }),
    );
  });
  const telegram = plugin("telegram", (api) => {
    api.action(
      action("telegram.send", {
        description: "Send a text to the owner's chat.",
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
  });

  host.use(
    messages({ bind }),
    requests({ bind }),
    timers(options.staticTimers ?? []),
    agentsStub,
    workflowStub,
    memoryStub,
    telegram,
    rinPlugin({
      bind,
      harness: "claude",
      telegram: true,
      quietHours: { from: "23:00", to: "08:00" },
      ...options.rinOptions,
    }),
  );
  await host.serve();

  const owner = await connectAsOwner(home.path);
  cleanups.push(() => owner.close());

  const connectAs = async (
    kind: "client" | "run" | "session" | "plugin",
    id: string,
    rules: readonly string[] = ["timer.*", "rin.*"],
  ): Promise<NiwaApi> => {
    const token = host.issueToken(principalOf(kind, id), { grant: grant([...rules]) });
    const client = await connect({ home: home.path, id: `${kind}:${id}`, token });
    cleanups.push(() => client.close());
    return client;
  };

  const rin = await connectAs("session", "rin");
  const lead = await connectAs("session", "lead");
  const records = async (type: string) => (await host.records.read()).filter((row) => row.type === type);

  return {
    home: home.path,
    host,
    clock,
    told,
    sent,
    consolidated,
    owner,
    rin,
    lead,
    connectAs,
    records,
    lastOccasion: () => {
      const fact = [...told].reverse().find((text) => text.includes("(occasion occ-"));
      return /occasion (occ-[0-9a-f]{10})/.exec(fact ?? "")?.[1] ?? "";
    },
  };
}

async function toldCount(w: World, n: number): Promise<void> {
  await eventually(() => w.told.length >= n, 5000, `Rin to be told ${n} facts, got ${w.told.length}`);
}

test("HANDS includes all 7 timer actions and CORE digest is unchanged", () => {
  expect(coreDigest(CORE.text)).toBe("45ac4b7d9e0acb12");
  const timerHands = [
    "timer.create",
    "timer.list",
    "timer.get",
    "timer.update",
    "timer.pause",
    "timer.resume",
    "timer.remove",
  ] as const;
  const def = rinDefinition({ harness: "claude" });
  for (const name of timerHands) {
    expect(HANDS).toContain(name);
    expect(def.hands).toContain(name);
  }
});

test("one-shot reminder created by Rin fires, wakes Rin, and delivers via rin.attend", async () => {
  const w = await world();
  const due = NOON + 5 * MIN;
  const created = await w.rin.call(timerCreate, {
    name: "check-deploy",
    description: "Check production deploy metrics",
    schedule: { kind: "at", at: due },
    payload: { kind: "rin.reminder", text: "Check production deploy metrics" },
  });
  expect(created.name).toBe(timerId("check-deploy"));

  const listed = await w.rin.call(timerList, { section: "timers" });
  expect(listed.timers?.map((one) => one.name)).toContain(timerId("check-deploy"));
  const fetched = await w.rin.call(timerGet, { name: "check-deploy" });
  expect(fetched.payload).toEqual({ kind: "rin.reminder", text: "Check production deploy metrics" });

  await w.clock.advance(5 * MIN - 1);
  expect(await w.records("rin.occasion.opened")).toHaveLength(0);
  expect(w.told).toHaveLength(0);

  await w.clock.advance(1);
  await toldCount(w, 1);

  const opened = await w.records("rin.occasion.opened");
  expect(opened).toHaveLength(1);
  expect(opened[0]?.data).toMatchObject({
    key: `timer:check-deploy:${due}`,
    kind: "reminder",
    text: "Scheduled reminder (timer check-deploy): Check production deploy metrics",
    from: { kind: "niwa", by: "timer" },
  });
  expect(w.told[0]).toContain("reminder");
  expect(w.told[0]).toContain("Scheduled reminder (timer check-deploy): Check production deploy metrics");

  const occasion = w.lastOccasion();
  const decision = await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion },
    decision: "now",
    text: "Time to check the production deploy metrics",
  });
  expect(decision.outcome).toBe("sending");
  await eventually(() => w.sent.length === 1);
  expect(w.sent).toEqual(["Time to check the production deploy metrics"]);

  const said = await w.owner.call(rinAttention, { status: "said" });
  expect(said.items).toMatchObject([{ kind: "reminder", status: "said" }]);
});

test("one-shot reminder during quiet hours is held until rin-quiet-end without opening a spurious occasion", async () => {
  const night = new Date(2026, 10, 20, 23, 30).getTime();
  const w = await world({ start: night });
  await w.rin.call(timerCreate, {
    name: "backup-check",
    schedule: { kind: "at", at: night + 2 * MIN },
    payload: { kind: "rin.reminder", text: "Verify overnight backup completed" },
  });

  await w.clock.advance(2 * MIN);
  await toldCount(w, 1);

  const occasion = w.lastOccasion();
  const held = await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion },
    decision: "now",
    text: "Check overnight backup status",
  });
  expect(held).toMatchObject({ outcome: "held", why: "quiet-hours" });
  expect(w.sent).toEqual([]);

  // Advance past 08:00 local time so rin-quiet-end fires.
  await w.clock.advance(9 * HOUR);
  await eventually(() => w.sent.length === 1 && w.consolidated.length === 1);
  expect(w.sent).toEqual(["Check overnight backup status"]);
  // rin-quiet-end must not create a reminder occasion.
  expect(await w.records("rin.occasion.opened")).toHaveLength(1);
  expect(w.told).toHaveLength(1);
});

test("recurring reminder opens distinct occasions per firing and respects update, pause, resume, and remove", async () => {
  const w = await world();
  const period = 2 * MIN;
  await w.rin.call(timerCreate, {
    name: "CI_Watch@Main!",
    schedule: { kind: "every", ms: period },
    payload: { kind: "rin.reminder", text: "Check CI queue" },
  });

  // First firing
  await w.clock.advance(period);
  await toldCount(w, 1);
  const firstOccasion = w.lastOccasion();
  expect(firstOccasion).toMatch(/^occ-/);
  await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: firstOccasion },
    decision: "now",
    text: "CI check #1",
  });
  await eventually(() => w.sent.length === 1);

  // Update payload before second firing
  await w.rin.call(timerUpdate, {
    name: "CI_Watch@Main!",
    payload: { kind: "rin.reminder", text: "Check CI queue (updated)" },
  });

  // Second firing -> fresh occasion with different due key
  await w.clock.advance(period);
  await toldCount(w, 2);
  const secondOccasion = w.lastOccasion();
  expect(secondOccasion).toMatch(/^occ-/);
  expect(secondOccasion).not.toBe(firstOccasion);

  const opened = await w.records("rin.occasion.opened");
  expect(opened).toHaveLength(2);
  expect(opened[0]?.data).toMatchObject({
    key: `timer:ci_watch-main:${NOON + period}`,
    kind: "reminder",
    text: "Scheduled reminder (timer CI_Watch@Main!): Check CI queue",
  });
  expect(opened[1]?.data).toMatchObject({
    key: `timer:ci_watch-main:${NOON + 2 * period}`,
    kind: "reminder",
    text: "Scheduled reminder (timer CI_Watch@Main!): Check CI queue (updated)",
  });

  await w.rin.call(rinAttend, {
    subject: { kind: "occasion", occasion: secondOccasion },
    decision: "now",
    text: "CI check #2",
  });
  await eventually(() => w.sent.length === 2);
  expect(w.sent).toEqual(["CI check #1", "CI check #2"]);

  // Pause stops further firings
  await w.rin.call(timerPause, { name: "CI_Watch@Main!" });
  await w.clock.advance(3 * period);
  expect(await w.records("timer.fired")).toHaveLength(2);
  expect(await w.records("rin.occasion.opened")).toHaveLength(2);

  // Resume schedules next firing without bursting missed slots
  await w.rin.call(timerResume, { name: "CI_Watch@Main!" });
  expect(await w.records("timer.fired")).toHaveLength(2);
  await w.clock.advance(period);
  await toldCount(w, 3);
  const thirdOccasion = w.lastOccasion();
  expect(thirdOccasion).not.toBe(secondOccasion);
  expect(await w.records("rin.occasion.opened")).toHaveLength(3);

  // Remove cleans up and stops future firings permanently
  const removed = await w.rin.call(timerRemove, { name: "CI_Watch@Main!" });
  expect(removed).toEqual({ name: timerId("CI_Watch@Main!"), removed: true });
  await expect(w.rin.call(timerGet, { name: "CI_Watch@Main!" })).rejects.toThrow();
  await w.clock.advance(3 * period);
  expect(await w.records("rin.occasion.opened")).toHaveLength(3);
  expect(w.told).toHaveLength(3);
});

test("non-Rin timers and untrusted third-party timers are strictly ignored while owner reminders are accepted", async () => {
  const staticHeartbeat = timer.every(2 * MIN, { id: "static-heartbeat", description: "Static host heartbeat" });
  const w = await world({ staticTimers: [staticHeartbeat] });
  const thirdParty = await w.connectAs("client", "untrusted-client", ["timer.*"]);
  const workflowRun = await w.connectAs("run", "run-abc", ["timer.*"]);
  const otherPlugin = await w.connectAs("plugin", "third-party-plugin", ["timer.*"]);

  const firstDue = NOON + 2 * MIN;
  // Timers that must ALL be ignored:
  await w.rin.call(timerCreate, {
    name: "no-payload",
    schedule: { kind: "at", at: firstDue },
  });
  await w.rin.call(timerCreate, {
    name: "other-kind",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "other.event", text: "Not for Rin" },
  });
  await w.rin.call(timerCreate, {
    name: "blank-text",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "   " },
  });
  await thirdParty.call(timerCreate, {
    name: "spoofed-client",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "Spoofed by third-party client" },
  });
  await w.lead.call(timerCreate, {
    name: "spoofed-agent",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "Spoofed by another agent" },
  });
  await workflowRun.call(timerCreate, {
    name: "spoofed-run",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "Spoofed by workflow run" },
  });
  await otherPlugin.call(timerCreate, {
    name: "spoofed-plugin",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "Spoofed by untrusted plugin client" },
  });

  // Legitimate owner-created reminder firing slightly later also acts as an ordering barrier.
  const secondDue = NOON + 4 * MIN;
  await w.owner.call(timerCreate, {
    name: "owner-ping",
    schedule: { kind: "at", at: secondDue },
    payload: { kind: "rin.reminder", text: "Follow up on lease" },
  });

  await w.clock.advance(2 * MIN);
  await eventually(async () => (await w.records("timer.fired")).length >= 8);

  await w.clock.advance(2 * MIN);
  await toldCount(w, 1);

  const opened = await w.records("rin.occasion.opened");
  expect(opened).toHaveLength(1);
  expect(opened[0]?.data).toMatchObject({
    key: `timer:owner-ping:${secondDue}`,
    kind: "reminder",
    text: "Scheduled reminder (timer owner-ping): Follow up on lease",
  });
  expect(w.told).toHaveLength(1);
});

test("long reminder text is clamped within 2000 chars with an honest truncation note", async () => {
  const w = await world();
  const due = NOON + 2 * MIN;
  await w.rin.call(timerCreate, {
    name: "long-note",
    schedule: { kind: "at", at: due },
    payload: { kind: "rin.reminder", text: "a".repeat(2500) },
  });

  await w.clock.advance(2 * MIN);
  await toldCount(w, 1);

  const opened = await w.records("rin.occasion.opened");
  expect(opened).toHaveLength(1);
  const text = (opened[0]?.data as { text: string }).text;
  expect(text.length).toBeLessThanOrEqual(2000);
  expect(text).toStartWith("Scheduled reminder (timer long-note): ");
  expect(text).toContain('[truncated; full payload in timer.get("long-note")]');
});

test("replaying the same timer.fired record is idempotent and does not duplicate occasion or wake", async () => {
  const first = await world({ start: NOON });
  const firstDue = NOON + 2 * MIN;
  await first.rin.call(timerCreate, {
    name: "once-only",
    schedule: { kind: "at", at: firstDue },
    payload: { kind: "rin.reminder", text: "Run weekly reconciliation" },
  });

  await first.clock.advance(2 * MIN);
  await toldCount(first, 1);
  expect(await first.records("rin.occasion.opened")).toHaveLength(1);
  await first.host.close();

  const restarted = await world({
    start: firstDue,
    prepareHome: async (path) => {
      await cp(first.home, path, { recursive: true });
      const db = new Database(`${path}/${JOURNAL_FILE}`);
      try {
        // Force rin/reminder-fired to replay the already-committed timer.fired record with the same stored.id.
        db.run("UPDATE subscription_cursors SET seq = 0 WHERE id = 'rin/reminder-fired'");
      } finally {
        db.close();
      }
    },
  });

  // Schedule a second reminder after restart to confirm the handler processed the replayed record and caught up.
  const secondDue = firstDue + 2 * MIN;
  await restarted.rin.call(timerCreate, {
    name: "after-replay",
    schedule: { kind: "at", at: secondDue },
    payload: { kind: "rin.reminder", text: "Post-restart reminder" },
  });
  await restarted.clock.advance(2 * MIN);
  await toldCount(restarted, 1);

  const opened = await restarted.records("rin.occasion.opened");
  expect(opened).toHaveLength(2);
  expect(opened.map((row) => (row.data as { key: string }).key)).toEqual([
    `timer:once-only:${firstDue}`,
    `timer:after-replay:${secondDue}`,
  ]);
  expect(restarted.told).toHaveLength(1);
  expect(restarted.told[0]).toContain("Post-restart reminder");
});
