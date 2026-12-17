import { expect, test } from "bun:test";
import { z } from "zod";
import { agents } from "@niwa-labs/niwa/agent";
import { action, actionName, actionRef, grant, principalOf, record, type OperationId } from "@niwa-labs/niwa/core";
import { messageSendRef } from "@niwa-labs/niwa/messages/records";
import { BUILTIN_WORKFLOW, plugin, type CallerBinding } from "@niwa-labs/niwa/plugin";
import { requests } from "@niwa-labs/niwa/requests";
import {
  connect, connectAsOwner, createNiwa, eventually, fakeHarness, FAKE_HARNESS, messages, openBoxes,
  sessions, tasks, tempHome, testClock, timers, workflow,
} from "@niwa-labs/niwa/testing";
import { RunFinished, workflowList, workflowStart } from "@niwa-labs/niwa/workflow/records";
import {
  initiativeCheck, initiativeGet, initiativeSubmit, initiativeView,
} from "@niwa-labs/niwa-initiative/records";
import { addressingOf, fullPersonalInitiative, rin, rinCaseList, rinNow } from "../src/index.ts";

const Release = record("dev.release", z.object({ id: z.string() }));
const Accepted = record("dev.accepted", z.object({
  ref: z.string(), builtin: z.object({ id: z.string(), version: z.string() }),
}), { providerOnly: "dev" });
const devStart = actionRef("dev.start", {
  description: "Start the installed development workflow on behalf of the authenticated caller",
  input: z.object({ mode: z.string() }),
  output: z.object({ run: z.string() }),
});

// Exercise Niwa's real built-in registration, principal propagation and runner. A display
// label or data supplied by a caller must never stand in for the binding in the journal.
function dev(file: string) {
  return plugin("dev", (api) => {
    api.declare(Release, Accepted);
    api.offer(BUILTIN_WORKFLOW, { name: "start", file, description: "Development fixture" });
    api.action(action(devStart, {
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async ({ mode }, ctx) => {
        if (ctx.caller.kind !== "client" || !ctx.caller.principal) throw new Error("Missing caller");
        const as = ctx.caller.principal;
        const registered = (await ctx.step(workflowList, {}, { as })).items
          .find((item) => item.builtin?.plugin === "dev" && item.builtin.name === "start");
        if (!registered) throw new Error("Missing built-in");
        const ref = crypto.randomUUID();
        const builtin = { id: registered.id, version: registered.version };
        await ctx.emit(Accepted, { ref, builtin });
        const { run } = await api.call(workflowStart, {
          ...builtin, args: { ref, mode, task: { request: "Private task body", cwd: "/private/path" } },
        }, { as, operationId: ("dev/" + ref + "/start") as OperationId });
        return { run };
      },
    }));
  });
}

const script = `export default workflow({
  description: "Development fixture",
  uses: ["niwa.records.read"],
  input: z.object({ ref: z.string(), mode: z.string(), task: z.object({ request: z.string(), cwd: z.string() }) }),
  output: z.union([z.string(), z.object({ status: z.string(), summary: z.string(), receipt: z.string().optional(), evidence: z.array(z.string()).optional() })]),
}, async ({ mode }) => {
  if (mode === "hold") await wait("dev.release", { filter: { id: "done" }, from: 0 });
  if (mode === "text") return "done: session:fake:turn:9";
  if (mode === "no-proof") return { status: "done", summary: "Success" };
  if (mode === "unverified") return { status: "done", summary: "Private summary", receipt: "forged" };
  if (mode === "failed" || mode === "blocked") return { status: mode, summary: "Private error" };
  return { status: "done", summary: "Private result", receipt: "session:approved:turn:5", evidence: ["step:5"] };
});`;

test("owner dev.start survives a restart and closes quietly with the executor receipt and journal proof", async () => {
  const home = await tempHome();
  const file = home.path + "/dev.ts";
  const clock = testClock(1700000000000);
  await Bun.write(file, script);
  let enabled = true;
  const launch = async () => {
    const host = createNiwa({ home: home.path, clock });
    const { control, instance } = fakeHarness({ answer: { kind: "quiet" } });
    const session = sessions({ sandbox: openBoxes(), harnesses: [{
      control,
      instance: { ...instance, sides: { control: { ...instance.sides.control!, tools: { allow: true, niwaOnly: true } } } },
    }] });
    const agent = agents();
    const normal = addressingOf([session, agent]);
    const bind: CallerBinding = (caller) => caller.kind === "client" && caller.principal?.kind === "session" &&
      caller.principal.id === "personal-rin" ? { kind: "agent", id: "rin" } : normal(caller);
    let owner: Awaited<ReturnType<typeof connectAsOwner>>;
    const calls: string[] = [];
    const policy = fullPersonalInitiative({
      owner: "alice",
      development: {
        authorize: (principal) => enabled && (principal.kind === "owner" ||
          (principal.kind === "session" && principal.id === "personal-rin")),
        verify: ({ receipt, evidence }) => receipt === "session:approved:turn:5" && evidence[0] === "step:5",
      },
      session: {
        cwd: home.path, harness: FAKE_HARNESS,
        call: (name, input) => {
          calls.push(name);
          return owner.call(actionName(name), input);
        },
      },
      observation: { coalesceMs: 40 },
    });
    expect(policy.modules).toEqual({ duty: true, attention: true, observation: true, reflection: true });
    host.use(messages({ bind }), requests({ bind }), tasks({ messages: { bind } }), timers([]), session, agent,
      dev(file), workflow(), ...rin({ bind, harness: FAKE_HARNESS, initiative: policy }));
    await host.serve();
    owner = await connectAsOwner(home.path);
    const token = host.issueToken(principalOf("client", "other"), {
      grant: grant(["dev.start", "workflow.*", "initiative.*", "rin.now", "niwa.records.read"]),
    });
    const other = await connect({ home: home.path, id: "owner", token });
    const assistant = await connect({
      home: home.path, id: "personal-rin",
      token: host.issueToken(principalOf("session", "personal-rin"), {
        grant: grant(["dev.start", "workflow.*", "initiative.*", "niwa.records.read"]),
      }),
    });
    const records = async (type: string) => (await host.records.read()).filter((r) => r.type === type);
    return {
      owner, other, assistant, host, records, control, calls,
      close: async () => { await other.close(); await assistant.close(); await owner.close(); await host.close(); },
    };
  };
  let w = await launch();
  try {
    await eventually(async () => (await w.owner.call(workflowList, {})).items
      .some((item) => item.builtin?.plugin === "dev"), 20000);
    const started = await w.owner.call(devStart, { mode: "hold" });
    const key = "dev:" + started.run;
    const view = () => w.owner.call(initiativeView, {});
    await eventually(async () => (await view()).items[0]?.status === "pending", 10000);
    expect((await view()).items[0]?.key).toBe(key);
    await expect(w.owner.call(initiativeCheck, { key, status: "done", receipt: "not proof" })).rejects.toThrow();
    await expect(w.owner.call(initiativeSubmit, { key, subject: "Not trusted", expected: "A" })).rejects.toThrow();
    await expect(w.other.call(initiativeView, {})).rejects.toThrow();
    await expect(w.other.call(rinNow, {})).rejects.toThrow();
    await w.owner.call(messageSendRef, {
      to: { kind: "agent", id: "someone-else" }, body: { type: "update", text: "Private DM" },
    });
    await eventually(async () => (await w.records("timer.sleep.requested"))
      .some((r) => JSON.stringify(r.data).includes("scan/")));
    await clock.advance(41);
    await eventually(() => w.calls.length === 3);
    expect(w.calls).toEqual(["session.start", "session.ask", "session.end"]);
    expect(w.control.asked[0]).toContain(key);
    expect(w.control.asked[0]).not.toContain("Private");
    expect(w.control.asked[0]).not.toContain("/private/path");
    expect((await w.owner.call(rinCaseList, {})).cases).toHaveLength(0);
    expect(await w.records("rin.occasion.opened")).toHaveLength(0);
    await w.close();
    w = await launch();
    await w.host.emit(Release, { id: "done" });
    await eventually(async () => (await view()).items[0]?.status === "done", 20000);
    const finished = (await w.records(RunFinished.name)).find((r) => RunFinished.schema.parse(r.data).run === started.run)!;
    expect((await view()).items[0]?.receipt).toBe("session:approved:turn:5 · " + finished.id);
    expect(await w.records("rin.occasion.opened")).toHaveLength(0);
    expect(await w.records("agent.turn.queued")).toHaveLength(0);
    enabled = false;
    expect((await view()).items).toHaveLength(0);
    await expect(w.owner.call(initiativeGet, { key })).rejects.toThrow();
    enabled = true;
    // Both the generic Rin run listener and the personal source see this run.
    // Only the latter should act, and it should keep a verified completion quiet.
    const hers = await w.assistant.call(devStart, { mode: "quick" });
    await eventually(async () => (await view()).items.some((item) =>
      item.key === "dev:" + hers.run && item.status === "done"), 15000);
    expect(await w.records("rin.occasion.opened")).toHaveLength(0);
    const foreign = await w.other.call(devStart, { mode: "failed" });
    const admitted = Accepted.schema.parse((await w.records(Accepted.name))[0]!.data);
    const args = { ref: admitted.ref, mode: "failed", task: { request: "Private unrelated", cwd: "/other" } };
    const unrelated = await w.owner.call(workflowStart, { file, label: "dev/start", args });
    const bypass = await w.owner.call(workflowStart, { ...admitted.builtin, args });
    await eventually(async () => (await w.records(RunFinished.name)).length >= 5, 15000);
    const bad = [];
    for (const mode of ["blocked", "failed", "text", "unverified", "no-proof"]) {
      const { run } = await w.owner.call(devStart, { mode });
      bad.push("dev:" + run);
    }
    await eventually(async () => (await w.records("rin.occasion.opened")).length >= bad.length, 20000);
    const state = await view();
    expect(state.items.filter((item) => item.status === "attention").map((item) => item.key).sort()).toEqual([...bad].sort());
    expect(state.uncertain.sort()).toEqual(bad.slice(2).sort());
    expect(JSON.stringify(state)).not.toContain("Private");
    expect(JSON.stringify(state)).not.toContain(foreign.run);
    expect(JSON.stringify(state)).not.toContain(unrelated.run);
    expect(JSON.stringify(state)).not.toContain(bypass.run);
    await w.close();
    w = await launch();
    expect((await view()).items).toHaveLength(bad.length + 2);
    await clock.advance(1000);
    expect(await w.records("rin.occasion.opened")).toHaveLength(bad.length);
    expect(await w.records("initiative.attention")).toHaveLength(bad.length);
    expect(await w.records("initiative.changed")).toHaveLength((bad.length + 2) * 2);
    expect(w.calls).toHaveLength(0);
    expect((await w.owner.call(rinCaseList, {})).cases).toHaveLength(0);
    expect(await w.records("task.created")).toHaveLength(0);
    expect(await w.records("niwa.handler.failed")).toHaveLength(0);
  } finally {
    await w.close();
    await home.cleanup();
  }
}, 100000);
