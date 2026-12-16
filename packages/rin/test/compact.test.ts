// Compact read contracts, pagination, cursors, internal flags, and lossless continuation across all Rin actions.

import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { NotSent, action, actionName, actionRef, grant, principalOf } from "@niwa-labs/niwa/core";
import type { Address, Caller, Description } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { AGENT_TYPES, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { NoteCorrected, NoteErased, NoteRetracted, NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { messageSendRef } from "@niwa-labs/niwa/messages/records";
import { requests } from "@niwa-labs/niwa/requests";
import { requestAsk } from "@niwa-labs/niwa/requests/records";
import { RunFinished, RunRequested, RunStarted } from "@niwa-labs/niwa/workflow/records";
import { connect, connectAsOwner, createNiwa, eventually, messages, tempHome, testClock, timers } from "@niwa-labs/niwa/testing";

import { rinCaseList, rinCaseTrack } from "../src/case-records.ts";
import { rinPlugin } from "../src/plugin.ts";
import type { RinOptions } from "../src/plugin.ts";
import {
  rinAttend,
  rinAttention,
  rinBriefing,
  rinCharter,
  rinCharterLearn,
  rinCharterPropose,
  rinContext,
  rinConversation,
  rinCorrect,
  rinInbox,
  rinNotice,
  rinPromptCharter,
  rinSelfHistory,
  rinSelfInstall,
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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: Partial<RinOptions> = {}, start = NOON) {
  const home = await tempHome();
  const clock = testClock(start);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  const told: string[] = [];
  const sent: string[] = [];
  const failSay = { on: false, unsure: false };

  host.use(
    messages({ bind }),
    requests({ bind }),
    timers([]),
    writer("agents", AGENT_TYPES, (api) => {
      api.action(action(agentTell, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({ message: "m-0" }) }));
      api.action(action(agentReply, { recovery: "repeat", effect: "record", world: "niwa", run: async () => ({ turn: "msg-000000" }) }));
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
    writer("memory", [NoteWritten, NoteCorrected, NoteRetracted, NoteErased], (api) => {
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
          description: "Send a text.",
          input: z.object({ text: z.string() }),
          output: z.object({ messageId: z.number() }),
          recovery: "do-not-repeat",
          effect: "write",
          world: "local",
          run: async (input) => {
            if (failSay.on) throw failSay.unsure ? new Error("timeout") : new NotSent("offline");
            sent.push(input.text);
            return { messageId: sent.length };
          },
        }),
      );
    }),
    rinPlugin({ bind, harness: "claude", telegram: true, quietHours: { from: "23:00", to: "08:00" }, ...options }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  cleanups.push(() => owner.close());
  const rin = await connect({
    home: home.path,
    id: "session:rin",
    token: host.issueToken(principalOf("session", "rin"), { grant: grant(["rin.*", "request.ask", "message.send"]) }),
  });
  cleanups.push(() => rin.close());

  return {
    home: home.path,
    host,
    clock,
    owner,
    rin,
    told,
    sent,
    failSay,
    agents: async (type: string, data: unknown) => (await owner.call(writeRef("agents"), { type, data })).id,
    records: async (type: string) => (await host.records.read()).filter((row) => row.type === type),
  };
}

test("rin plugin exposes summary and marks all 7 internal actions internal: true", async () => {
  const w = await setup();
  const described = (await w.host.describe()) as Description;
  const rinSummary = described.plugins?.find((p) => String(p.name) === "rin");
  expect(rinSummary?.summary).toBe("Personal agent inbox, attention, charter, and cases");
  expect(rinSummary?.skill).toBe("niwa-rin");

  const expectedInternal = [
    "rin.internal.occasion",
    "rin.internal.attention",
    "rin.internal.correct",
    "rin.internal.charter",
    "rin.internal.self",
    "rin.internal.notice",
    "rin.internal.case.close",
  ];
  for (const name of expectedInternal) {
    const found = described.actions.find((a) => String(a.name) === name);
    expect(found?.internal).toBe(true);
  }

  // Default niwa.describe excludes internal actions.
  const publicDesc = (await w.owner.call(actionName("niwa.describe"), { prefix: "rin.", limit: 100 })) as {
    plugins?: Array<{ name: string; summary?: string }>;
    actions?: Array<{ name: string; internal?: boolean }>;
  };
  const publicNames = (publicDesc.actions ?? []).map((a) => a.name);
  for (const name of expectedInternal) {
    expect(publicNames).not.toContain(name);
  }
  const withInternal = (await w.owner.call(actionName("niwa.describe"), {
    prefix: "rin.",
    includeInternal: true,
    limit: 100,
  })) as { actions?: Array<{ name: string; internal?: boolean }> };
  const allRinNames = (withInternal.actions ?? []).map((a) => a.name);
  for (const name of expectedInternal) {
    expect(allRinNames).toContain(name);
  }
});

test("rin.inbox paginates newest-first (default 10), previews long text with truncated flag, and reads full text by turn", async () => {
  const w = await setup();
  const longText = "A".repeat(420);
  for (let i = 1; i <= 13; i += 1) {
    const turn = `fact-${i.toString(16).padStart(6, "0")}`;
    await w.agents("agent.turn.queued", {
      agent: "rin",
      turn,
      kind: "fact",
      author: { kind: "niwa", by: "tasks" },
      text: i === 13 ? longText : `Fact ${i}`,
    });
  }
  await eventually(async () => (await w.rin.call(rinInbox, {})).turns.length === 10);

  const page1 = await w.rin.call(rinInbox, {});
  expect(page1.decided).toBe(false);
  expect(page1.turns).toHaveLength(10);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();
  expect(page1.turns[0]!.turn).toBe("fact-00000d");
  expect(page1.turns[0]!.truncated).toBe(true);
  expect(page1.turns[0]!.totalChars).toBe(420);
  expect(Array.from(page1.turns[0]!.text).length).toBeLessThanOrEqual(300);

  // Full text via turn + detail: "full" without silent data loss
  const full = await w.rin.call(rinInbox, { turn: "fact-00000d", detail: "full" });
  expect(full.turns).toHaveLength(1);
  expect(full.turns[0]!.text).toBe(longText);
  expect(full.turns[0]!.truncated).toBeUndefined();
  expect(full.turns[0]!.decided).toBe(false);

  // Second page exhausts remaining 3 turns with no duplicate and no extra cursor
  const page2 = await w.rin.call(rinInbox, { cursor: page1.nextCursor });
  expect(page2.turns).toHaveLength(3);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();
  expect([...page1.turns, ...page2.turns].map((t) => t.turn)).toEqual(
    Array.from({ length: 13 }, (_, idx) => `fact-${(13 - idx).toString(16).padStart(6, "0")}`),
  );

  // Cursor with mismatched filter is rejected
  await expect(w.rin.call(rinInbox, { decided: true, cursor: page1.nextCursor })).rejects.toThrow("cursor is not valid");
  // Strict limit rejects 0 and > 100
  await expect(w.rin.call(rinInbox, { limit: 0 })).rejects.toThrow();
  await expect(w.rin.call(rinInbox, { limit: 101 })).rejects.toThrow();
});

test("rin.conversation paginates backwards chronologically, previews >240 chars, and preserves all delivery statuses", async () => {
  const w = await setup();
  const replyTo = { channel: "cockpit", conversation: "rin" } as const;
  const ids: string[] = [];
  const longMessage = "B".repeat(320);

  for (let i = 1; i <= 12; i += 1) {
    const sent = await w.owner.call(messageSendRef, {
      to: { kind: "agent", id: "rin" },
      replyTo,
      body: { type: "update", text: i === 12 ? longMessage : `Message ${i}` },
    });
    ids.push(sent.id);
  }
  await eventually(async () => (await w.owner.call(rinConversation, { limit: 20 })).messages.length === 12);

  // Set distinct delivery statuses
  await w.agents("agent.turn.delivered", { agent: "rin", turn: ids[9]!, session: "claude s1", receipt: { status: "started" } });
  await w.agents("agent.turn.failed", { agent: "rin", turn: ids[10]!, status: "unsent", reason: "offline" });
  await w.agents("agent.turn.failed", { agent: "rin", turn: ids[11]!, status: "possibly-sent", reason: "timeout" });
  await eventually(async () => {
    const msgs = (await w.owner.call(rinConversation, {})).messages;
    return msgs.at(-1)?.delivery === "possibly-sent" && msgs.at(-2)?.delivery === "unsent" && msgs.at(-3)?.delivery === "delivered";
  });

  // Default returns last 10 in chronological order with summary preview
  const page1 = await w.owner.call(rinConversation, {});
  expect(page1.messages).toHaveLength(10);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();
  expect(page1.messages[0]!.id).toBe(ids[2]!);
  expect(page1.messages[9]!.id).toBe(ids[11]!);
  expect(page1.messages[9]!.truncated).toBe(true);
  expect(page1.messages[9]!.delivery).toBe("possibly-sent");
  expect(page1.messages[8]!.delivery).toBe("unsent");
  expect(page1.messages[7]!.delivery).toBe("delivered");
  expect(page1.messages[6]!.delivery).toBe("waiting");

  // Full message by id + detail: "full"
  const full = await w.owner.call(rinConversation, { id: ids[11]!, detail: "full" });
  expect(full.messages).toHaveLength(1);
  expect(full.messages[0]!.text).toBe(longMessage);
  expect(full.messages[0]!.truncated).toBeUndefined();

  // Older page gives the first 2 messages in chronological order
  const page2 = await w.owner.call(rinConversation, { cursor: page1.nextCursor });
  expect(page2.messages.map((m) => m.id)).toEqual([ids[0]!, ids[1]!]);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();
});

test("rin.context overview caps at 3 per section with active-only charter and paginates each section cleanly", async () => {
  const w = await setup({ charterMode: "auto" });
  // 4 active working sessions
  for (let i = 1; i <= 4; i += 1) {
    await w.agents("agent.attached", { agent: `a${i}`, session: `claude s${i}`, cwd: `/work/${i}` });
  }
  // 4 ruled rules + 1 proposed rule (proposed must NOT appear in rin.context charter!)
  for (let i = 1; i <= 4; i += 1) {
    await w.owner.call(rinCharterPropose, { about: `topic.t${i}`, text: `Confirmed rule ${i}` });
  }
  await w.rin.call(rinCharterPropose, { about: "topic.pending", text: "Pending proposed rule" });
  // 4 occasions + 4 held items
  for (let i = 1; i <= 4; i += 1) {
    const opened = await w.owner.call(rinNotice, { key: `ci:pr-${i}`, kind: "ci", text: `CI failed on PR ${i}` });
    await w.rin.call(rinAttend, {
      subject: { kind: "occasion", occasion: opened.occasion! },
      decision: "next-contact",
      text: `PR ${i} is red`,
    });
  }
  await eventually(async () => (await w.rin.call(rinContext, {})).counts.working === 4);

  const overview = await w.rin.call(rinContext, {});
  expect(overview.counts).toEqual({ working: 4, charter: 4, occasions: 4, held: 4 });
  expect(overview.ceiling).toMatchObject({ count: 12, windowMs: 24 * 3_600_000, left: 12 });
  expect(overview.working).toHaveLength(3);
  expect(overview.charter).toHaveLength(3);
  expect(overview.occasions).toHaveLength(3);
  expect(overview.held).toHaveLength(3);
  expect(overview.charter?.every((r) => r.status === "ruled" || r.status === "learned")).toBe(true);
  expect(overview.charter?.every((r) => r.corrections === undefined)).toBe(true);
  expect(overview.cursors?.working).toBeDefined();
  expect(overview.cursors?.charter).toBeDefined();
  expect(overview.cursors?.occasions).toBeDefined();
  expect(overview.cursors?.held).toBeDefined();

  // Follow cursor for each section to get the 4th item with zero overlap
  const working2 = await w.rin.call(rinContext, { section: "working", cursor: overview.cursors!.working });
  expect(working2.working).toHaveLength(1);
  expect(working2.nextCursor).toBeUndefined();

  const charter2 = await w.rin.call(rinContext, { section: "charter", cursor: overview.cursors!.charter, detail: "full" });
  expect(charter2.charter).toHaveLength(1);
  expect(charter2.charter![0]!.corrections).toEqual([]);

  const occasions2 = await w.rin.call(rinContext, { section: "occasions", cursor: overview.cursors!.occasions });
  expect(occasions2.occasions).toHaveLength(1);

  const held2 = await w.rin.call(rinContext, { section: "held", cursor: overview.cursors!.held, detail: "full" });
  expect(held2.held).toHaveLength(1);
  expect(held2.held![0]!.subject).toBeDefined();

  // Reject overview limit > 20 without section
  await expect(w.rin.call(rinContext, { limit: 25 })).rejects.toThrow("at most 20");
});

test("rin.attention.list defaults to held/sending, supports countsOnly GROUP BY, unsure filter, and section occasions", async () => {
  const w = await setup();
  const occ1 = await w.owner.call(rinNotice, { key: "ci:1", kind: "ci", text: "Fail 1" });
  const occ2 = await w.owner.call(rinNotice, { key: "ci:2", kind: "ci", text: "Fail 2" });
  const occ3 = await w.owner.call(rinNotice, { key: "ci:3", kind: "ci", text: "Fail 3" });

  await w.rin.call(rinAttend, { subject: { kind: "occasion", occasion: occ1.occasion! }, decision: "next-contact", text: "Held item" });
  await w.rin.call(rinAttend, { subject: { kind: "occasion", occasion: occ2.occasion! }, decision: "now", text: "Said item" });
  await eventually(() => w.sent.length === 1);

  w.failSay.on = true;
  w.failSay.unsure = true;
  await w.rin.call(rinAttend, { subject: { kind: "occasion", occasion: occ3.occasion! }, decision: "now", text: "Unsure item" });
  await eventually(async () => ((await w.owner.call(rinAttention, { status: "unsure" })).items?.length ?? 0) === 1);

  // Default returns only active held/sending items and NO occasions array
  const active = await w.owner.call(rinAttention, {});
  expect(active.occasions).toBeUndefined();
  expect(active.items?.map((i) => [i.text, i.status])).toEqual([["Held item", "held"]]);
  expect(active.items?.[0]?.subject).toBeUndefined();

  // detail: "full" restores subject/until/rule
  const activeFull = await w.owner.call(rinAttention, { detail: "full" });
  expect(activeFull.items?.[0]?.subject).toEqual({ kind: "occasion", occasion: occ1.occasion! });
  expect(activeFull.items?.[0]?.until).toBe("contact");

  // countsOnly returns exact per-status counts with no items/occasions payloads
  const countsRes = await w.owner.call(rinAttention, { countsOnly: true });
  expect(countsRes.items).toBeUndefined();
  expect(countsRes.occasions).toBeUndefined();
  expect(countsRes.counts).toEqual({
    held: 1,
    sending: 0,
    unsure: 1,
    said: 1,
    brought: 0,
    dropped: 0,
    dismissed: 0,
  });

  // section: "occasions" paginates open occasions separately
  const occPage = await w.owner.call(rinAttention, { section: "occasions", limit: 2 });
  expect(occPage.items).toBeUndefined();
  expect(occPage.occasions).toHaveLength(2);
  expect(occPage.hasMore).toBe(true);
  const occPage2 = await w.owner.call(rinAttention, { section: "occasions", limit: 2, cursor: occPage.nextCursor });
  expect(occPage2.occasions).toHaveLength(1);
  expect(occPage2.nextCursor).toBeUndefined();

  // Conflicting status + allStatuses rejected
  await expect(w.owner.call(rinAttention, { status: "held", allStatuses: true })).rejects.toThrow("cannot pass both");
});

test("rin.charter defaults to active rules with countsByStatus and paginates rules and corrections with topic prefix", async () => {
  const w = await setup({ charterMode: "auto" });
  const c1 = await w.owner.call(rinCorrect, { about: "tone.brief", what: "Keep status short" });
  const c2 = await w.owner.call(rinCorrect, { about: "attention.ci", what: "Ignore draft CI" });
  const learned = await w.rin.call(rinCharterLearn, {
    about: "tone.brief",
    preference: "concise",
    basis: "explicit",
    corrections: [c1.correction],
  });
  const ruled = await w.owner.call(rinCharterPropose, { about: "attention.ci", text: "Skip draft CI", corrections: [c2.correction] });
  await w.rin.call(rinCharterPropose, { about: "attention.deploy", text: "Wait on staging deploys" });

  // Default: active rules (ruled + learned) without corrections array or learning.evidence
  const summary = await w.owner.call(rinCharter, {});
  expect(summary.corrections).toBeUndefined();
  expect(summary.correctionsCount).toBe(2);
  expect(summary.countsByStatus).toEqual({ proposed: 1, ruled: 1, learned: 1, declined: 0, retired: 0 });
  expect(summary.rules).toHaveLength(2);
  expect(summary.rules?.[0]?.corrections).toBeUndefined();
  expect(summary.rules?.[0]?.correctionsCount).toBe(1);
  expect(summary.rules?.[0]?.learning?.evidence).toBeUndefined();
  expect(summary.rules?.[0]?.learning?.evidenceCount).toBe(1);

  // Single rule lookup returns full evidence & corrections
  const single = await w.owner.call(rinCharter, { rule: learned.rule });
  expect(single.rules?.[0]?.corrections).toEqual([c1.correction]);
  expect(single.rules?.[0]?.learning?.evidence).toHaveLength(1);

  // Topic prefix filter on rules
  const filtered = await w.owner.call(rinCharter, { about: "attention" });
  expect(filtered.rules?.map((r) => r.rule)).toEqual([ruled.rule]);

  // Section corrections with prefix and single correction lookup
  const corPage = await w.owner.call(rinCharter, { section: "corrections", about: "tone", limit: 1 });
  expect(corPage.rules).toBeUndefined();
  expect(corPage.corrections?.map((c) => c.correction)).toEqual([c1.correction]);
  expect(corPage.nextCursor).toBeUndefined();

  const oneCor = await w.owner.call(rinCharter, { correction: c2.correction });
  expect(oneCor.corrections?.[0]?.what).toBe("Ignore draft CI");
});

test("rin.case.list orders by due ASC, omits signal in summary, includes signal in full/single, and paginates with dueBefore", async () => {
  const w = await setup();
  const req = await w.owner.call(requestAsk, {
    to: { kind: "owner" },
    question: "rin.case.q" as never,
    input: { kind: "choice", title: "Ready?", options: [{ id: "yes", label: "Yes", flavor: "plain" }] } as never,
  });
  const c1 = await w.rin.call(rinCaseTrack, {
    subject: "First",
    expected: "Reply 1",
    due: NOON + 10_000,
    signal: { kind: "request-answered", request: req.id },
  });
  const c2 = await w.rin.call(rinCaseTrack, { subject: "Second", expected: "Reply 2", due: NOON + 20_000 });
  const c3 = await w.rin.call(rinCaseTrack, { subject: "Third", expected: "Reply 3", due: NOON + 30_000 });

  const page1 = await w.owner.call(rinCaseList, { limit: 2 });
  expect(page1.cases.map((c) => c.case)).toEqual([c1.case, c2.case]);
  expect(page1.cases[0]!.signal).toBeUndefined();
  expect(page1.cases[0]!.hasSignal).toBe(true);
  expect(page1.hasMore).toBe(true);

  const page2 = await w.owner.call(rinCaseList, { limit: 2, cursor: page1.nextCursor });
  expect(page2.cases.map((c) => c.case)).toEqual([c3.case]);
  expect(page2.nextCursor).toBeUndefined();

  // dueBefore filter
  const early = await w.owner.call(rinCaseList, { dueBefore: NOON + 20_000 });
  expect(early.cases.map((c) => c.case)).toEqual([c1.case, c2.case]);

  // Exact case returns signal
  const one = await w.owner.call(rinCaseList, { case: c1.case });
  expect(one.cases).toHaveLength(1);
  expect(one.cases[0]!.signal).toEqual({ kind: "request-answered", request: req.id });
});

test("rin.self.history paginates edits and installed sections separately while preserving full 64-hex hashes", async () => {
  const w = await setup({ selfEdit: "free" });
  const writeMod = async (name: string, version: string) => {
    const path = `${w.home}/${name.replace("/", "-")}.ts`;
    await Bun.write(
      path,
      `import { plugin } from ${JSON.stringify(import.meta.resolve("@niwa-labs/niwa/plugin"))};\nexport default plugin(${JSON.stringify(name)}, () => {}, { version: ${JSON.stringify(version)} });\n`,
    );
    return path;
  };
  const m1 = await writeMod("rin/alpha", "v1");
  const m2 = await writeMod("rin/beta", "v1");
  const e1 = await w.rin.call(rinSelfInstall, { plugin: "rin/alpha", module: m1, why: "W".repeat(300) });
  await eventually(async () => (await w.records("rin.self-edit.settled")).length === 1);
  await w.clock.advance(1000);
  const e2 = await w.rin.call(rinSelfInstall, { plugin: "rin/beta", module: m2, why: "Second module" });
  await eventually(async () => (await w.records("rin.self-edit.settled")).length === 2);

  // Edits newest-first with why preview in summary
  const edits1 = await w.owner.call(rinSelfHistory, { limit: 1 });
  expect(edits1.mode).toBe("free");
  expect(edits1.installed).toBeUndefined();
  expect(edits1.installedCount).toBe(2);
  expect(edits1.edits?.[0]?.edit).toBe(e2.edit);
  expect(edits1.hasMore).toBe(true);

  const edits2 = await w.owner.call(rinSelfHistory, { limit: 1, cursor: edits1.nextCursor });
  expect(edits2.edits?.[0]?.edit).toBe(e1.edit);
  expect(edits2.edits?.[0]?.whyTruncated).toBe(true);
  expect(edits2.nextCursor).toBeUndefined();

  // Single edit lookup returns untruncated why
  const fullEdit = await w.owner.call(rinSelfHistory, { edit: e1.edit });
  expect(fullEdit.edits?.[0]?.why).toBe("W".repeat(300));
  expect(fullEdit.edits?.[0]?.whyTruncated).toBeUndefined();

  // Installed section paginated by plugin ASC with full 64-hex hash
  const inst1 = await w.owner.call(rinSelfHistory, { section: "installed", limit: 1 });
  expect(inst1.edits).toBeUndefined();
  expect(inst1.installed).toEqual([{ plugin: "rin/alpha", hash: e1.hash, version: "v1" }]);
  expect(inst1.installed?.[0]?.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(inst1.hasMore).toBe(true);

  const inst2 = await w.owner.call(rinSelfHistory, { section: "installed", limit: 1, cursor: inst1.nextCursor });
  expect(inst2.installed).toEqual([{ plugin: "rin/beta", hash: e2.hash, version: "v1" }]);
  expect(inst2.nextCursor).toBeUndefined();
});

test("rin.briefing and rin.prompt.charter support budget + cursor continuation and never silently drop charter rules at session start", async () => {
  const w = await setup();
  // Create 7 held items to verify 5-item cap + explicit pointer in rin.briefing
  for (let i = 1; i <= 7; i += 1) {
    const occ = await w.owner.call(rinNotice, { key: `brief:${i}`, kind: "task", text: `Task ${i} done` });
    await w.rin.call(rinAttend, {
      subject: { kind: "occasion", occasion: occ.occasion! },
      decision: "next-contact",
      text: `Held summary ${i}: ${"x".repeat(220)}`,
    });
  }
  // Small budget forces continuation cursor on rin.briefing
  const b1 = await w.owner.call(rinBriefing, { agent: "rin", budget: 256 });
  expect(b1.truncated).toBe(true);
  expect(b1.hasMore).toBe(true);
  expect(b1.nextCursor).toBeDefined();
  const chunks = [b1.text];
  let cursor = b1.nextCursor;
  while (cursor !== undefined) {
    const next = await w.owner.call(rinBriefing, { agent: "rin", budget: 256, cursor });
    chunks.push(next.text);
    cursor = next.nextCursor;
  }
  const fullBriefing = chunks.join("");
  expect(fullBriefing).toContain("Held summary 1");
  expect(fullBriefing).toContain("Held summary 5");
  expect(fullBriefing).toContain('2 more held items; read them via rin.attention.list({ status: "held" })');

  // Create enough confirmed charter rules to exceed a 256-token budget
  for (let i = 1; i <= 12; i += 1) {
    await w.owner.call(rinCharterPropose, {
      about: `rule.r${i}`,
      text: `Rule number ${i}: ${"y".repeat(140)}`,
    });
  }
  const c1 = await w.owner.call(rinPromptCharter, { agent: "rin", budget: 256 });
  expect(c1.truncated).toBe(true);
  expect(c1.nextCursor).toBeDefined();
  const charterChunks = [c1.text];
  let cCursor = c1.nextCursor;
  while (cCursor !== undefined) {
    const next = await w.owner.call(rinPromptCharter, { agent: "rin", budget: 256, cursor: cCursor });
    charterChunks.push(next.text);
    cCursor = next.nextCursor;
  }
  const reconstructedCharter = charterChunks.join("");
  for (let i = 1; i <= 12; i += 1) {
    expect(reconstructedCharter).toContain(`Rule number ${i}:`);
  }

  // Host/internal session-start call reads all active rules completely (no truncation)
  const internalOk = (await w.host.call(rinPromptCharter.name, { agent: "rin" })) as { text: string; truncated?: boolean };
  expect(internalOk.truncated).toBeUndefined();
  expect(internalOk.text).toBe(reconstructedCharter);

  // Exceeding the 8000-token (32 KiB) ceiling on internal session start throws explicitly instead of silently dropping rules
  for (let i = 13; i <= 35; i += 1) {
    await w.owner.call(rinCharterPropose, {
      about: `big.r${i}`,
      text: `Large rule ${i}: ${"z".repeat(1600)}`,
    });
  }
  await expect(w.host.call(rinPromptCharter.name, { agent: "rin" })).rejects.toThrow("exceeds the 8000-token session prompt ceiling");
});
