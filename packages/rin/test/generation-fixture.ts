import { agents } from "@niwa-labs/niwa/agent";
import { actionName, grant, principalOf } from "@niwa-labs/niwa/core";
import type { CallerBinding, Plugin } from "@niwa-labs/niwa/plugin";
import { requests } from "@niwa-labs/niwa/requests";
import {
  connect, connectAsOwner, createNiwa, fakeHarness, FAKE_HARNESS, kv, messages, openBoxes,
  sessions, tasks, tempHome, timers, workflow,
} from "@niwa-labs/niwa/testing";
import { addressingOf, fullPersonalInitiative, rin, rinDefinition } from "../src/index.ts";

export const job = { key: "workspace", kind: "app" as const, subject: "My work", expected: "Show status" };
export const plan = {
  title: "Work summary", description: "Local work", source: "personal", layout: "table",
  columns: [{ field: "status", label: "Status" }],
  sortBy: "status", groupBy: "status", order: "asc", aggregate: "total",
};

export async function generationWorld(apps?: Plugin) {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const { control, instance } = fakeHarness({ answer: plan });
  const session = sessions({ sandbox: openBoxes(), harnesses: [{
    control,
    instance: { ...instance, sides: { control: { ...instance.sides.control!, tools: { allow: true, niwaOnly: true } } } },
  }] });
  const agent = agents();
  const normal = addressingOf([session, agent]);
  const bind: CallerBinding = (caller) => caller.kind === "client" && caller.principal?.kind === "session" &&
    caller.principal.id === "personal-rin" ? { kind: "agent", id: "rin" } : normal(caller);
  let owner: Awaited<ReturnType<typeof connectAsOwner>>;
  let authorized = true;
  const calls: string[] = [];
  const call = (name: string, input: Record<string, unknown>) => {
    calls.push(name);
    if (!apps && name.startsWith("app.")) throw new Error("A rejection must never publish");
    return owner.call(actionName(name), input);
  };
  const initiative = fullPersonalInitiative({
    owner: "alice",
    development: { authorize: (p) => p.kind === "owner" },
    session: { cwd: home.path, harness: FAKE_HARNESS, call },
    generation: {
      authorize: (s, request) => authorized && s.namespace === "rin" && s.user === "alice" &&
        (((request.key === job.key || request.key === "revision") && request.kind === job.kind) ||
          (request.key === "summary" && request.kind === "report")) &&
        request.subject === job.subject && request.expected === job.expected,
      sources: [{ id: "personal", title: "My work", fields: ["status"], read: () => [{ status: "PRIVATE ROW" }] }],
      apps: (_, name, input) => call(name, input),
      approve: (_, input) => call("app.approve", input),
    },
  });
  const hands = rinDefinition({ initiative, harness: FAKE_HARNESS }).hands!;
  host.use(messages({ bind }), requests({ bind }), tasks({ messages: { bind } }), timers([]), session, agent,
    ...(apps ? [kv(), apps] : []), workflow(), ...rin({ bind, harness: FAKE_HARNESS, initiative }));
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  const close = async () => {
    for (const client of clients.reverse()) await client.close();
    await host.close();
    await home.cleanup();
  };
  try {
    await host.serve();
    owner = await connectAsOwner(home.path);
    clients.push(owner);
    const client = async (name: string, rules: readonly string[]) => {
      const connected = await connect({
        home: home.path, id: name,
        token: host.issueToken(principalOf("session", name), { grant: grant([...rules]) }),
      });
      clients.push(connected);
      return connected;
    };
    const assistant = await client("personal-rin", hands);
    const stranger = await client("other", ["initiative.*", "rin.*", "request.*"]);
    return {
      owner, assistant, stranger, calls, control, host, hands, close,
      setAuthorized: (allow: boolean) => { authorized = allow; },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
