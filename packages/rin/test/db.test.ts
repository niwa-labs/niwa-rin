import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { NotSent, action, actionRef, grant, principalOf } from "@niwa-labs/niwa/core";
import type { Address, Caller } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { AGENT_TYPES, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { requests } from "@niwa-labs/niwa/requests";
import { RunFinished, RunRequested, RunStarted } from "@niwa-labs/niwa/workflow/records";
import { connect, connectAsOwner, createNiwa, eventually, messages, tempHome, testClock, timers } from "@niwa-labs/niwa/testing";

import { rinCaseClose, rinCaseList, rinCaseTrack } from "../src/case-records.ts";
import {
  rinAttentionDecisions,
  rinAttentionItems,
  rinAttentionSaid,
  rinCases,
  rinCharterRules,
  rinCorrections,
  rinInbox as rinInboxTable,
  rinNotices,
  rinOccasions,
  rinPresence,
} from "../src/db.ts";
import { rinPlugin } from "../src/plugin.ts";
import {
  rinAttend,
  rinAttention,
  rinCharterPropose,
  rinContext,
  rinCorrect,
  rinInbox,
  rinNotice,
} from "../src/records.ts";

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

function writer(name: string, types: readonly { name: string }[], extra: (api: Parameters<Parameters<typeof plugin>[1]>[0]) => void = () => {}) {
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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

async function setupHost(opts: { database?: ":memory:" } = {}) {
  const home = await tempHome();
  const clock = testClock(NOON);
  const host = createNiwa({
    home: home.path,
    clock,
    ...(opts.database === undefined ? {} : { database: opts.database }),
  });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  const told: string[] = [];
  const sent: string[] = [];
  host.use(
    messages({ bind }),
    requests({ bind }),
    timers([]),
    writer("agents", AGENT_TYPES, (api) => {
      api.action(action(agentTell, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({ message: "m-0" }) }));
      api.action(action(agentReply, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({}) }));
      api.action(action(agentNotify, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input) => {
          if (input.agent === "rin") told.push(input.text);
          return { turn: `fact-${(told.length + 0xa00000).toString(16)}` };
        },
      }));
    }),
    writer("workflow", [RunRequested, RunStarted, RunFinished]),
    writer("memory", [NoteWritten], (api) => {
      api.action(action(memoryConsolidate, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async ({ memory = "rin" }) => ({ memory, merged: [], lifted: [], dropped: [], retired: [] }),
      }));
    }),
    plugin("telegram", (api) => {
      api.action(action("telegram.send", {
        description: "Send a text.",
        input: z.object({ text: z.string() }),
        output: z.object({ messageId: z.number() }),
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (input) => {
          if (input.text === "fail") throw new NotSent("offline");
          sent.push(input.text);
          return { messageId: sent.length };
        },
      }));
    }),
    rinPlugin({ bind, harness: "claude", telegram: true, quietHours: { from: "23:00", to: "08:00" } }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const rin = await connect({
    home: home.path,
    id: "session:rin",
    token: host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*"]) }),
  });
  cleanups.push(() => owner.close());
  cleanups.push(() => rin.close());

  return { home: home.path, host, owner, rin, told, sent };
}

test("rin migrations register cleanly and write domain entities atomically onto indexed Drizzle tables", async () => {
  const w = await setupHost({ database: ":memory:" });
  expect(w.host.db.appliedMigrations("rin").map((m) => [m.version, m.name])).toEqual([
    [1, "create_rin_tables"],
    [2, "add_reactive_request_ids_and_say_attempts"],
  ]);

  const tracked = await w.rin.call(rinCaseTrack, {
    subject: "Release sign-off",
    expected: "Approval",
    due: NOON + 60_000,
  });
  expect(w.host.db.client.select().from(rinCases).all()).toHaveLength(1);
  expect((await w.owner.call(rinCaseList, {})).cases).toHaveLength(1);

  const noticed = await w.owner.call(rinNotice, { key: "ci:main", kind: "ci", text: "Main failed" });
  expect(noticed.status).toBe("opened");
  expect(w.host.db.client.select().from(rinNotices).all()).toHaveLength(1);
  expect(w.host.db.client.select().from(rinOccasions).all()).toHaveLength(1);
  await eventually(() => w.told.length >= 1);

  await w.owner.call(rinNotice, { key: "ci:main", kind: "ci", text: "Main failed again" });
  expect(w.host.db.client.select().from(rinOccasions).all()[0]?.count).toBe(2);

  // Check rin_inbox table & decision update
  await w.owner.call(writeRef("agents"), {
    type: "agent.turn.queued",
    data: { agent: "rin", turn: "fact-111111", kind: "fact", author: { kind: "niwa", by: "tasks" }, text: "Task 1 done" },
  });
  await w.owner.call(writeRef("agents"), {
    type: "agent.turn.queued",
    data: { agent: "rin", turn: "fact-222222", kind: "fact", author: { kind: "niwa", by: "tasks" }, text: "Task 2 done" },
  });
  expect(w.host.db.client.select().from(rinInboxTable).all()).toHaveLength(2);
  expect((await w.rin.call(rinInbox, {})).turns.map((t) => t.turn)).toEqual(["fact-222222", "fact-111111"]);

  const attended = await w.rin.call(rinAttend, {
    subject: { kind: "turn", turn: "fact-111111" },
    decision: "now",
    text: "Task 1 finished",
  });
  expect(attended.outcome).toBe("sending");
  await eventually(() => w.sent.length === 1);

  expect((await w.rin.call(rinInbox, {})).turns.map((t) => t.turn)).toEqual(["fact-222222"]);
  expect((await w.rin.call(rinInbox, { decided: true })).turns.map((t) => t.turn)).toEqual(["fact-111111"]);
  expect(w.host.db.client.select().from(rinAttentionDecisions).all()).toHaveLength(1);
  expect(w.host.db.client.select().from(rinAttentionItems).all()).toHaveLength(1);
  expect(w.host.db.client.select().from(rinAttentionSaid).all()).toHaveLength(1);

  // Check charter & presence tables
  await w.owner.call(rinCorrect, { about: "tone", what: "Keep updates concise" });
  await w.owner.call(rinCharterPropose, { about: "tone", text: "Keep updates to two lines" });
  expect(w.host.db.client.select().from(rinCorrections).all()).toHaveLength(1);
  expect(w.host.db.client.select().from(rinCharterRules).all()).toHaveLength(1);

  await w.owner.call(writeRef("agents"), {
    type: "agent.attached",
    data: { agent: "rin", session: "claude s1", cwd: "/work" },
  });
  await eventually(() => w.host.db.client.select().from(rinPresence).all().length === 1);
  expect((await w.rin.call(rinContext, {})).working).toEqual([{ session: "claude s1", cwd: "/work", agent: "rin" }]);

  await w.owner.call(rinCaseClose, { case: tracked.case });
  expect((await w.owner.call(rinCaseList, {})).cases).toEqual([]);
  expect((await w.owner.call(rinAttention, { allStatuses: true })).items).toHaveLength(1);
});
