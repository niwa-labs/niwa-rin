// Whether the owner is working now: the native sessions he attached, as their watch last saw them.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import {
  RIN_MIGRATIONS,
  listWorkingNow,
  markPresenceActivity,
  markPresenceClosed,
  upsertPresenceAttached,
} from "../src/db.ts";
import { sessionNameOf } from "../src/presence.ts";

function openTestDb() {
  const sqlite = new Database(":memory:");
  for (const m of RIN_MIGRATIONS) {
    if (m.sql !== undefined) sqlite.exec(m.sql);
  }
  return { client: drizzle(sqlite), close: () => sqlite.close() };
}

function applyAll(client: ReturnType<typeof openTestDb>["client"], events: Array<[string, Record<string, unknown>]>) {
  for (const [index, [type, data]] of events.entries()) {
    const seq = index + 1;
    switch (type) {
      case "agent.attached":
        upsertPresenceAttached(client, data as { agent: string; session: string; cwd: string }, seq);
        break;
      case "agent.detached":
        markPresenceClosed(client, String(data.session));
        break;
      case "history.session.ended": {
        const name = sessionNameOf(data.session);
        if (name !== undefined) markPresenceClosed(client, name);
        break;
      }
      case "history.session.paused":
        markPresenceActivity(client, data.session, true);
        break;
      case "history.session.seen":
      case "session.progress":
        markPresenceActivity(client, data.session, false);
        break;
    }
  }
}

const s1 = { harness: "claude", native: "s1" };
const s2 = { harness: "codex", native: "s2" };

test("an attached session works until it pauses, ends or is let go of", () => {
  const db = openTestDb();
  try {
    applyAll(db.client, [
      ["agent.attached", { agent: "rin", session: "claude s1", cwd: "/work/a" }],
      ["agent.attached", { agent: "lead", session: "codex s2", cwd: "/work/b" }],
    ]);
    expect(listWorkingNow(db.client).map((one) => one.session)).toEqual(["claude s1", "codex s2"]);

    applyAll(db.client, [
      ["agent.attached", { agent: "rin", session: "claude s1", cwd: "/work/a" }],
      ["agent.attached", { agent: "lead", session: "codex s2", cwd: "/work/b" }],
      ["history.session.paused", { session: s1, upto: "l1", why: "idle" }],
    ]);
    expect(listWorkingNow(db.client).map((one) => one.session)).toEqual(["codex s2"]);

    applyAll(db.client, [
      ["agent.attached", { agent: "rin", session: "claude s1", cwd: "/work/a" }],
      ["agent.attached", { agent: "lead", session: "codex s2", cwd: "/work/b" }],
      ["history.session.ended", { session: s2, certainty: "guessed", why: "idle" }],
    ]);
    expect(listWorkingNow(db.client).map((one) => one.session)).toEqual(["claude s1"]);

    applyAll(db.client, [
      ["agent.attached", { agent: "rin", session: "claude s1", cwd: "/work/a" }],
      ["agent.attached", { agent: "lead", session: "codex s2", cwd: "/work/b" }],
      ["agent.detached", { agent: "rin", session: "claude s1" }],
    ]);
    expect(listWorkingNow(db.client).map((one) => one.session)).toEqual(["codex s2"]);
  } finally {
    db.close();
  }
});

test("progress after a pause says he is back", () => {
  const db = openTestDb();
  try {
    applyAll(db.client, [
      ["agent.attached", { agent: "rin", session: "claude s1", cwd: "/work/a" }],
      ["history.session.paused", { session: s1, upto: "l1", why: "idle" }],
      ["session.progress", { session: s1, done: 2, total: 5 }],
    ]);
    expect(listWorkingNow(db.client)).toEqual([{ session: "claude s1", cwd: "/work/a", agent: "rin" }]);
  } finally {
    db.close();
  }
});
