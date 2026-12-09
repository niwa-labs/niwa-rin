// Rin's attention: quiet hours, safety ceiling, routing, occasions, and Drizzle attention state.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import {
  DEFAULT_CEILING,
  ceilingLeft,
  inQuietHours,
  insistRefusal,
  quietEnds,
  repeatRefusal,
  routeOf,
} from "../src/attention.ts";
import {
  RIN_MIGRATIONS,
  applyCommittedRecord,
  findOpenOccasionByKey,
  findPendingAbout,
  getAttentionItem,
  getOccasion,
  hasPresentedAbout,
  listBriefingText,
  writeAttentionBrought,
  writeAttentionDismissed,
  writeAttentionHeld,
  writeAttentionSending,
  writeOccasionEnded,
  writeOccasionOpened,
  writeOccasionRepeated,
} from "../src/db.ts";
import type { Decision, Subject } from "../src/records.ts";

const HOUR = 3_600_000;
/** A moment in the local time of the machine, as the quiet hours are read. */
const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const QUIET = { from: "23:00", to: "08:00" };

function openTestDb() {
  const sqlite = new Database(":memory:");
  for (const m of RIN_MIGRATIONS) {
    if (m.sql !== undefined) sqlite.exec(m.sql);
  }
  return { client: drizzle(sqlite), close: () => sqlite.close() };
}

describe("quiet hours", () => {
  test("hours that cross midnight hold on both sides of it", () => {
    expect(inQuietHours(local(20, 23, 30), QUIET)).toBe(true);
    expect(inQuietHours(local(21, 2), QUIET)).toBe(true);
    expect(inQuietHours(local(21, 7, 59), QUIET)).toBe(true);
    expect(inQuietHours(local(21, 8), QUIET)).toBe(false);
    expect(inQuietHours(local(21, 22, 59), QUIET)).toBe(false);
  });

  test("hours within one day hold only between their ends", () => {
    const lunch = { from: "13:00", to: "14:00" };
    expect(inQuietHours(local(21, 13, 30), lunch)).toBe(true);
    expect(inQuietHours(local(21, 12, 59), lunch)).toBe(false);
    expect(inQuietHours(local(21, 14), lunch)).toBe(false);
  });

  test("they end at the next 'to' on either side of midnight", () => {
    expect(quietEnds(local(20, 23, 30), QUIET)).toBe(local(21, 8));
    expect(quietEnds(local(21, 6), QUIET)).toBe(local(21, 8));
    expect(quietEnds(local(21, 9), QUIET)).toBeUndefined();
  });

  test("a time of day that is not one is refused", () => {
    expect(() => inQuietHours(local(21, 1), { from: "25:00", to: "08:00" })).toThrow();
    expect(() => inQuietHours(local(21, 1), { from: "7", to: "08:00" })).toThrow();
  });
});

describe("the safety ceiling", () => {
  test("counts what was said now within its window only", () => {
    const at = local(21, 12);
    const said = [at - 25 * HOUR, at - 23 * HOUR, at - HOUR];
    expect(ceilingLeft(said, at, { count: 3, windowMs: 24 * HOUR })).toBe(1);
    expect(ceilingLeft(said, at, { count: 2, windowMs: 24 * HOUR })).toBe(0);
  });

  test("is data with a default window of a day", () => {
    expect(DEFAULT_CEILING.count).toBeGreaterThan(6);
    expect(DEFAULT_CEILING.windowMs).toBe(24 * HOUR);
  });
});

describe("routing a decision", () => {
  const day = local(21, 12);
  const base = { at: day, quiet: QUIET, ceiling: { count: 2, windowMs: 24 * HOUR }, said: [] as number[] };

  test("silence and a note reach nobody", () => {
    expect(routeOf("silent", base)).toEqual({ kind: "keep" });
    expect(routeOf("note", base)).toEqual({ kind: "keep" });
  });

  test("the next contact holds until the owner is in touch", () => {
    expect(routeOf("next-contact", base)).toEqual({ kind: "hold", until: "contact", why: "next-contact" });
  });

  test("now is said, unless it is his quiet hours or the ceiling is reached", () => {
    expect(routeOf("now", base)).toEqual({ kind: "say" });
    expect(routeOf("insist", base)).toEqual({ kind: "say" });
    const night = { ...base, at: local(21, 1) };
    expect(routeOf("now", night)).toEqual({ kind: "hold", until: "quiet-end", why: "quiet-hours", at: local(21, 8) });
    const full = { ...base, said: [day - HOUR, day - 2 * HOUR] };
    expect(routeOf("now", full)).toEqual({ kind: "hold", until: "contact", why: "ceiling" });
  });
});

const occ = "occ-00000000a1";
const item = "att-00000000b1";
const ci: Subject = { kind: "occasion", occasion: occ };

describe("occasions", () => {
  test("a key that holds is one occasion: a repeat is counted, not opened again", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "CI is red on PR 101" }, { at: 1000, seq: 1 });
      writeOccasionRepeated(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101", text: "CI is red on PR 101 again" }, { at: 2000, seq: 2 });
      writeOccasionRepeated(db.client, { notice: "n-3", occasion: occ, key: "ci:pr-101", text: "CI is red on PR 101 again" }, { at: 3000, seq: 3 });

      expect(getOccasion(db.client, occ)?.count).toBe(3);
      expect(findOpenOccasionByKey(db.client, "ci:pr-101")?.occasion).toBe(occ);
      expect(findOpenOccasionByKey(db.client, "ci:pr-102")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("once it ended, the same key has no open occasion", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "red" }, { at: 1000, seq: 1 });
      writeOccasionEnded(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101" }, { at: 2000, seq: 2 });
      expect(findOpenOccasionByKey(db.client, "ci:pr-101")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("what she held about an occasion that ended is dropped by the end alone, not brought up", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "red" }, { at: 1000, seq: 1 });
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 is red", until: "contact", why: "next-contact" }, { at: 2000, seq: 2 });
      writeOccasionEnded(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101" }, { at: 3000, seq: 3 });
      expect(getAttentionItem(db.client, item)?.status).toBe("dropped");
      expect(listBriefingText(db.client)).toBe("");
    } finally {
      db.close();
    }
  });

  test("what is held after its occasion ended is dropped at once", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "red" }, { at: 1000, seq: 1 });
      writeOccasionEnded(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101" }, { at: 2000, seq: 2 });
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 is red", until: "contact", why: "undelivered" }, { at: 3000, seq: 3 });
      expect(getAttentionItem(db.client, item)?.status).toBe("dropped");
      expect(listBriefingText(db.client)).toBe("");
    } finally {
      db.close();
    }
  });

  test("what was on its way when its occasion ended is dropped by an explicit drop", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "red" }, { at: 1000, seq: 1 });
      writeAttentionSending(db.client, { item, subject: ci, text: "PR 101 is red" }, { at: 2000, seq: 2 });
      writeOccasionEnded(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101" }, { at: 3000, seq: 3 });
      applyCommittedRecord(db.client, {
        id: "rec-4" as never,
        type: "rin.attention.dropped" as never,
        data: { item, occasion: occ },
        at: 4000 as never,
        seq: 4 as never,
      });
      expect(getAttentionItem(db.client, item)?.status).toBe("dropped");
    } finally {
      db.close();
    }
  });
});

describe("raising something again", () => {
  test("saying again what was said now is refused: it is insisting", () => {
    expect(repeatRefusal(true)).toContain("insist");
    expect(repeatRefusal(false)).toBeUndefined();
  });

  test("what only waits was not told yet: a new decision takes its place, and there is nothing to insist on", () => {
    const db = openTestDb();
    try {
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 is red", until: "contact", why: "next-contact" }, { at: 1000, seq: 1 });
      expect(hasPresentedAbout(db.client, ci)).toBe(false);
      expect(findPendingAbout(db.client, ci)).toBe(item);
      expect(insistRefusal(false, "rule-00000000c1", "ruled")).toContain("not told");
    } finally {
      db.close();
    }
  });

  test("what was brought up, or is on its way, counts as told, also after he waved it away", () => {
    const db = openTestDb();
    try {
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 is red", until: "contact", why: "next-contact" }, { at: 1000, seq: 1 });
      writeAttentionBrought(db.client, { items: [item], contact: { kind: "message", message: "msg-000001" } }, 2);
      expect(hasPresentedAbout(db.client, ci)).toBe(true);
      expect(findPendingAbout(db.client, ci)).toBeUndefined();
      expect(repeatRefusal(true)).toContain("insist");
      expect(insistRefusal(true, "rule-00000000c1", "ruled")).toBeUndefined();

      writeAttentionDismissed(db.client, item);
      expect(hasPresentedAbout(db.client, ci)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("what was not sent is not told: held again, it can be said", () => {
    const db = openTestDb();
    try {
      writeAttentionSending(db.client, { item, subject: ci, text: "x" }, { at: 1000, seq: 1 });
      writeAttentionHeld(db.client, { item, subject: ci, text: "x", until: "contact", why: "undelivered" }, { at: 2000, seq: 2 });
      expect(hasPresentedAbout(db.client, ci)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("insisting needs a confirmed rule of the charter and something told before", () => {
    const rule = "rule-00000000c1";
    expect(insistRefusal(true, rule, "ruled")).toBeUndefined();
    expect(insistRefusal(true, undefined, "ruled")).toContain("rule");
    expect(insistRefusal(true, rule, "proposed")).toContain("confirmed");
    expect(insistRefusal(false, rule, "ruled")).toContain("not told");
  });
});

describe("the briefing", () => {
  test("lists what waits for the next contact, with how often its occasion came up", () => {
    const db = openTestDb();
    try {
      writeOccasionOpened(db.client, { notice: "n-1", occasion: occ, key: "ci:pr-101", kind: "ci", text: "red" }, { at: 1000, seq: 1 });
      writeOccasionRepeated(db.client, { notice: "n-2", occasion: occ, key: "ci:pr-101", text: "red" }, { at: 2000, seq: 2 });
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 has been red all night", until: "contact", why: "next-contact" }, { at: 3000, seq: 3 });
      writeAttentionHeld(db.client, { item: "att-00000000b2", subject: { kind: "turn", turn: "fact-abcdef" }, text: "The review task is done", until: "quiet-end", why: "quiet-hours" }, { at: 4000, seq: 4 });

      expect(listBriefingText(db.client)).toBe([
        "- PR 101 has been red all night (came up 2 times)",
        "- The review task is done",
      ].join("\n"));
    } finally {
      db.close();
    }
  });

  test("what an attach brought up stays in the briefing of that attach", () => {
    const db = openTestDb();
    try {
      writeAttentionHeld(db.client, { item, subject: ci, text: "PR 101 is red", until: "contact", why: "next-contact" }, { at: 1000, seq: 1 });
      applyCommittedRecord(db.client, {
        id: "rec-2" as never,
        type: "agent.attached" as never,
        data: { agent: "rin", session: "claude s1", cwd: "/w" },
        at: 2000 as never,
        seq: 2 as never,
      });
      writeAttentionBrought(db.client, { items: [item], contact: { kind: "attach", session: "claude s1" } }, 3);
      expect(listBriefingText(db.client)).toBe("- PR 101 is red");

      applyCommittedRecord(db.client, {
        id: "rec-4" as never,
        type: "agent.attached" as never,
        data: { agent: "rin", session: "claude s2", cwd: "/w" },
        at: 4000 as never,
        seq: 4 as never,
      });
      expect(listBriefingText(db.client)).toBe("");
    } finally {
      db.close();
    }
  });
});

describe("a stub model decides, the mechanics route", () => {
  /** A model that stays quiet about CI at night, saves task outcomes for later, and speaks up about a stuck agent. */
  const stub = (kind: string): Decision => (kind === "agent" ? "now" : kind === "task" ? "next-contact" : "silent");

  test("each decision lands where the owner's hours and the ceiling allow", () => {
    const ctx = { quiet: QUIET, ceiling: { count: 1, windowMs: 24 * HOUR }, said: [] as number[] };
    const day = local(21, 15);
    const outcomes = ["ci", "task", "agent", "agent"].map((kind) => {
      const route = routeOf(stub(kind), { ...ctx, at: day });
      if (route.kind === "say") ctx.said.push(day);
      return route.kind === "hold" ? `${kind}:hold:${route.why}` : `${kind}:${route.kind}`;
    });
    expect(outcomes).toEqual(["ci:keep", "task:hold:next-contact", "agent:say", "agent:hold:ceiling"]);
  });
});
