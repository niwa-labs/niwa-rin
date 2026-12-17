// The core of Rin's character is the owner's text with a version, and her definition follows her options.

import { expect, test } from "bun:test";

import { AgentDefinition } from "@niwa-labs/niwa/agent/records";

import { CONTINUITY_READ_HANDS, CORE, HANDS, RIN_AGENT, coreDigest, rinDefinition } from "../src/character.ts";

/** The words of each version of the core. A changed text with the same version fails here: give it a new one. */
const VERSIONS: Record<number, string> = { 1: "45ac4b7d9e0acb12" };

test("the core text is pinned to its version", () => {
  expect(coreDigest(CORE.text)).toBe(VERSIONS[CORE.version]!);
});

test("her definition is one the agents module serves, with only niwa's tools", () => {
  const definition = AgentDefinition.parse(rinDefinition({ harness: "claude" }));
  expect(definition.name).toBe(RIN_AGENT);
  expect(definition.character).toBe(CORE.text);
  expect(definition.tools).toBe("niwa-only");
  expect(definition.hands).toEqual([...HANDS]);
  expect(() => rinDefinition({})).toThrow("exactly one");
  expect(() => rinDefinition({ harness: "claude", role: "assistant" })).toThrow("exactly one");
});

test("she changes herself by code only when the owner turned it on, and only plugins of her own group", () => {
  const plain = rinDefinition({ role: "assistant" });
  expect(plain.hands?.some((hand) => hand.startsWith("plugin.install"))).toBe(false);
  expect(plain.hands).not.toContain("rin.self.install");
  expect(plain.prompt).not.toContain("rin.self.install");
  const selfEdit = rinDefinition({ role: "assistant", selfEdit: "ask" });
  // Her hand is her own action, which asks the owner; the host's install, even scoped to her group, asks nobody.
  expect(selfEdit.hands).toContain("rin.self.install");
  expect(selfEdit.hands?.some((hand) => hand.startsWith("plugin.install"))).toBe(false);
  expect(selfEdit.prompt).toContain("rin.self.install");
});

test("her prompt answers when a conversation may make a promise and what of his memory may leave", () => {
  const prompt = rinDefinition({ harness: "claude" }).prompt;
  expect(prompt).toContain("A promise on his behalf, or one that sets him a deadline, exists only when he worded it himself or confirmed");
  expect(prompt).toContain("Notes about the owner himself do not leave without his answer");
});

test("her hands and prompt include dynamic timer management for scheduled reminders", () => {
  const definition = rinDefinition({ harness: "claude" });
  for (const hand of ["timer.create", "timer.list", "timer.get", "timer.update", "timer.pause", "timer.resume", "timer.remove"] as const) {
    expect(HANDS).toContain(hand);
    expect(definition.hands).toContain(hand);
  }
  expect(definition.prompt).toContain("timer.create");
  expect(definition.prompt).toContain("rin.reminder");
  expect(definition.prompt).toContain("rin.attend");
  expect(definition.prompt).toContain("quiet hours");
});

test("her hands include read-only local session and history discovery without session control", () => {
  const definition = rinDefinition({ harness: "claude" });
  for (const hand of ["session.list", "session.get", "session.running", "session.read", "session.search", "history.list", "history.search", "history.read"] as const) {
    expect(HANDS).toContain(hand);
    expect(definition.hands).toContain(hand);
  }
  for (const forbidden of ["session.start", "session.send", "session.resume", "session.end"] as const) {
    expect(definition.hands).not.toContain(forbidden);
  }
});

test("her hands include read-only Continuity actions without any mutating or review actions", () => {
  const definition = rinDefinition({ harness: "claude" });
  const expectedReadOnly = [
    "continuity.overview",
    "continuity.workstream.list",
    "continuity.workstream.get",
    "continuity.changes.list",
    "continuity.evidence.get",
    "continuity.capsule.list",
    "continuity.capsule.get",
    "continuity.trigger.list",
    "continuity.signal.list",
  ] as const;
  expect([...CONTINUITY_READ_HANDS]).toEqual([...expectedReadOnly]);
  for (const hand of expectedReadOnly) {
    expect(HANDS).toContain(hand);
    expect(definition.hands).toContain(hand);
  }
  for (const forbidden of [
    "continuity.workstream.create",
    "continuity.workstream.update",
    "continuity.workstream.link",
    "continuity.workstream.unlink",
    "continuity.distill.configure",
    "continuity.distill.run",
    "continuity.trigger.create",
    "continuity.trigger.arm",
    "continuity.trigger.confirm",
    "continuity.trigger.cancel",
    "continuity.trigger.resolve",
    "continuity.signal.snooze",
    "continuity.signal.close",
    "continuity.dream.run",
    "continuity.dream.apply",
    "continuity.dream.reject",
    "session.message.send",
    "rin.now",
    "rin.overview",
  ] as const) {
    expect(HANDS).not.toContain(forbidden);
    expect(definition.hands).not.toContain(forbidden);
  }
});

test("her definition exposes remote delegation hands and prompt only when remote initiative is configured", () => {
  const withoutRemote = rinDefinition({ harness: "claude", initiative: { owner: "alice" } });
  expect(withoutRemote.hands).not.toContain("initiative.delegate");
  expect(withoutRemote.hands).not.toContain("initiative.refresh");
  expect(withoutRemote.prompt).not.toContain("initiative.delegate");

  const remote = {
    tools: { submit: "remote_duty_submit", get: "remote_duty_get" },
    authorized: () => true,
    call: async () => ({}),
  };
  const withRemote = rinDefinition({ harness: "claude", initiative: { owner: "alice", remote } });
  expect(withRemote.hands).toContain("initiative.delegate");
  expect(withRemote.hands).toContain("initiative.refresh");
  expect(withRemote.prompt).toContain(
    "Use initiative.delegate only for exact owner-authorized assignments. The remote host executes them. Reconcile with initiative.refresh. Never repeat an uncertain delivery or create another case for it.",
  );

  const dutyDisabled = rinDefinition({
    harness: "claude",
    initiative: { owner: "alice", remote, modules: { duty: false } },
  });
  expect(dutyDisabled.hands).not.toContain("initiative.delegate");
  expect(dutyDisabled.hands).not.toContain("initiative.refresh");
});
