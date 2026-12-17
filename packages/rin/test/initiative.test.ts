import { rin, addressingOf, personalInitiative, rinCaseList, rinNow } from "../src/index.ts";
import { initiativeDecide, initiativeView } from "@niwa-labs/niwa-initiative/records";
import { commitmentMake } from "@niwa-labs/niwa-commitments/records";
import { rinCaseTrack, rinCaseClose } from "../src/index.ts";
import { CaseClosed } from "../src/case-records.ts";
import { test, expect } from "bun:test";
import { agents } from "@niwa-labs/niwa/agent";
import { requests } from "@niwa-labs/niwa/requests";
import {
  initiativeDelegate,
  initiativeSubmit,
  initiativeGet,
  initiativeCheck,
  initiativeRefresh,
} from "@niwa-labs/niwa-initiative/records";
import {
  createNiwa,
  tempHome,
  connectAsOwner,
  eventually,
  FAKE_HARNESS,
  fakeHarness,
  messages,
  timers,
  sessions,
  workflow,
  tasks,
  testClock,
} from "@niwa-labs/niwa/testing";

test("the owner delegates once, checks a lost response by key and ends the same Rin occasion", async () => {
  const home = await tempHome(),
    clock = testClock(1700000000000);
  const duty = { key: "release:42", subject: "Changelog", expected: "Published link" };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let status = "done";
  const launch = async () => {
    const host = createNiwa({ home: home.path, clock });
    const session = sessions({ harnesses: [fakeHarness().binding] }),
      agent = agents();
    const bind = addressingOf([session, agent]);
    host.use(
      messages({ bind }),
      requests({ bind }),
      tasks({ messages: { bind } }),
      timers([]),
      session,
      agent,
      workflow(),
      ...rin({
        bind,
        harness: FAKE_HARNESS,
        initiative: {
          owner: "alice",
          remote: {
            tools: { submit: "remote_duty_submit", get: "remote_duty_get" },
            authorized: (d) => d.subject === duty.subject && d.expected === duty.expected,
            intervalMs: 1000,
            call: async (name, args) => {
              calls.push({ name, args });
              if (name === "remote_duty_submit") throw new Error("transport lost");
              return {
                structuredContent: { ...duty, key: args.key, status, ...(status === "done" ? { receipt: "proof:42" } : {}) },
              };
            },
          },
        },
      }),
    );
    await host.serve();
    const owner = await connectAsOwner(home.path);
    return {
      owner,
      records: async (type: string) => (await host.records.read()).filter((r) => r.type === type),
      close: async () => {
        await owner.close();
        await host.close();
      },
    };
  };
  let w = await launch();
  try {
    await expect(w.owner.call(initiativeDelegate, { ...duty, expected: "Other audience" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect((await w.owner.call(initiativeDelegate, duty)).status).toBe("attention");
    await w.owner.call(initiativeDelegate, duty);
    await expect(w.owner.call(initiativeSubmit, duty)).rejects.toThrow();
    await expect(w.owner.call(initiativeCheck, { key: duty.key, status: "done", receipt: "fake" })).rejects.toThrow();
    await eventually(async () => (await w.records("rin.occasion.opened")).length === 1);
    await eventually(async () =>
      (await w.records("timer.sleep.requested")).some((r) => JSON.stringify(r.data).includes("initiative-poll:")),
    );
    expect((await w.owner.call(rinCaseList, {})).cases).toHaveLength(0);
    expect((await w.owner.call(rinNow, {})).personal).toBeDefined();
    await w.close();
    w = await launch();
    await clock.advance(1100);
    await eventually(async () => (await w.owner.call(initiativeGet, { key: duty.key })).status === "done");
    await eventually(async () => (await w.records("rin.occasion.ended")).length === 1);
    expect(await w.records("initiative.changed")).toHaveLength(0);
    expect(calls).toEqual([
      { name: "remote_duty_submit", args: duty },
      { name: "remote_duty_get", args: { key: duty.key } },
    ]);
    status = "cancelled";
    const cancelled = { ...duty, key: "release:43" };
    await w.owner.call(initiativeDelegate, cancelled);
    expect((await w.owner.call(initiativeRefresh, { key: cancelled.key })).status).toBe("cancelled");
    await w.owner.call(initiativeDelegate, cancelled);
    await clock.advance(2000);
    expect(calls).toHaveLength(4);
  } finally {
    await w.close();
    await home.cleanup();
  }
}, 15000);

test("opt-in Rin signals correlate privately and reflect into a closure duty only after consent", async () => {
  const home = await tempHome(),
    clock = testClock(1700000000000);
  const host = createNiwa({ home: home.path, clock });
  const session = sessions({ harnesses: [fakeHarness().binding] }),
    agent = agents();
  const bind = addressingOf([session, agent]);
  const subject = "Private case subject";
  let enabled = true;
  const scans: string[] = [];
  host.use(
    messages({ bind }),
    requests({ bind }),
    tasks({ messages: { bind } }),
    timers([]),
    session,
    agent,
    workflow(),
    ...rin({
      bind,
      harness: FAKE_HARNESS,
      initiative: {
        owner: "alice",
        caseReview: { subject, enabled: () => enabled },
        observer: {
          authorize: (s) => s.namespace === "rin" && s.user === "alice",
          coalesceMs: 50,
          analyze: async (_, scan) => {
            scans.push(JSON.stringify(scan));
            return { kind: "quiet" };
          },
        },
      },
    }),
  );
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const track = () => owner.call(rinCaseTrack, { subject, expected: "Private destination", due: clock.now() + 3600000 });
      const view = () => owner.call(initiativeView, {});
      await track();
      await owner.call(commitmentMake, { text: subject, to: "rin", party: "owner" });
      await eventually(async () => (await view()).findings.length === 1);
      await track();
      await eventually(async () => (await view()).proposals.length === 1);
      await eventually(async () =>
        (await host.records.read()).some(
          (r) => r.type === "timer.sleep.requested" && JSON.stringify(r.data).includes("scan/"),
        ),
      );
      await clock.advance(51);
      await eventually(() => scans.length === 1);
      expect(scans[0]).not.toContain("Private");
      expect(scans[0]).toContain("rin.case.tracked");
      expect(scans[0]).toContain("обещание");
      const state = await view();
      expect(state.items).toHaveLength(0);
      expect(JSON.stringify(state)).not.toContain("Private");
      await owner.call(initiativeDecide, { rule: state.proposals[0]!.rule, allow: true });
      const active = await track();
      await owner.call(rinCaseClose, active);
      await eventually(async () => (await view()).items[0]?.status === "done");
      const receipt = (await view()).items[0]!.receipt;
      expect((await host.records.read()).find((row) => row.id === receipt)?.type).toBe(CaseClosed.name);
      enabled = false;
      expect((await view()).findings).toHaveLength(0);
      await track();
      expect((await view()).items).toHaveLength(1);
      expect(
        (await host.records.read()).filter((r) => ["rin.occasion.opened", "agent.turn.queued"].includes(r.type)),
      ).toHaveLength(0);
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 15000);

test("personalInitiative rejects invalid remote duty tool names up front", () => {
  const bind = () => undefined;
  expect(() =>
    personalInitiative(bind, {
      owner: "alice",
      remote: {
        tools: { submit: "bad/tool", get: "duty_get" },
        authorized: () => true,
        call: async () => ({}),
      },
    }),
  ).toThrow("remote duty tools are invalid");
});
