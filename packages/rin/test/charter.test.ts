// Rin's charter backed by Drizzle: corrections that repeat ask for a rule, and only the owner's word makes one.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { charterText, ruleView } from "../src/charter.ts";
import {
  RIN_MIGRATIONS,
  applyCommittedRecord,
  findDueCorrections,
  getRule,
  listCorrections,
  listRules,
  updateCharterRuleStatus,
  writeCharterProposed,
  writeCorrection,
} from "../src/db.ts";

const owner = { kind: "owner" as const };
const niwa = { kind: "niwa" as const, by: "rin" };

function openTestDb() {
  const sqlite = new Database(":memory:");
  for (const m of RIN_MIGRATIONS) {
    if (m.sql !== undefined) sqlite.exec(m.sql);
  }
  return { client: drizzle(sqlite), close: () => sqlite.close() };
}

const corId = (n: number) => `cor-00000000${n.toString(16).padStart(2, "0")}`;

describe("consolidation", () => {
  test("one correction is not yet a pattern; a second one about the same thing is", () => {
    const db = openTestDb();
    try {
      writeCorrection(db.client, { correction: corId(1), about: "attention.ci", what: "Do not wake me for CI on drafts", by: owner }, { recordId: "rec-1", at: 1000, seq: 1 });
      expect(findDueCorrections(db.client, "attention.ci", 2)).toBeUndefined();

      writeCorrection(db.client, { correction: corId(2), about: "tone", what: "Shorter", by: owner }, { recordId: "rec-2", at: 2000, seq: 2 });
      writeCorrection(db.client, { correction: corId(3), about: "attention.ci", what: "Draft PRs can wait", by: owner }, { recordId: "rec-3", at: 3000, seq: 3 });

      expect(findDueCorrections(db.client, "attention.ci", 2)).toEqual([corId(1), corId(3)]);
      expect(findDueCorrections(db.client, "tone", 2)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("corrections already put to her do not count again; the ones after them start a new count", () => {
    const db = openTestDb();
    try {
      writeCorrection(db.client, { correction: corId(1), about: "attention.ci", what: "a", by: owner }, { recordId: "rec-1", at: 1000, seq: 1 });
      writeCorrection(db.client, { correction: corId(2), about: "attention.ci", what: "b", by: owner }, { recordId: "rec-2", at: 2000, seq: 2 });
      applyCommittedRecord(db.client, {
        id: "rec-due" as never,
        type: "rin.charter.due" as never,
        data: { about: "attention.ci", corrections: [corId(1), corId(2)] },
        at: 3000 as never,
        seq: 3 as never,
      });
      writeCorrection(db.client, { correction: corId(3), about: "attention.ci", what: "c", by: owner }, { recordId: "rec-4", at: 4000, seq: 4 });
      expect(findDueCorrections(db.client, "attention.ci", 2)).toBeUndefined();

      writeCorrection(db.client, { correction: corId(4), about: "attention.ci", what: "d", by: owner }, { recordId: "rec-5", at: 9000, seq: 5 });
      expect(findDueCorrections(db.client, "attention.ci", 2)).toEqual([corId(3), corId(4)]);
    } finally {
      db.close();
    }
  });

  test("while a rule about it waits for the owner, nothing more is due", () => {
    const db = openTestDb();
    try {
      writeCorrection(db.client, { correction: corId(1), about: "attention.ci", what: "a", by: owner }, { recordId: "rec-1", at: 1000, seq: 1 });
      writeCharterProposed(db.client, { rule: "rule-0000000001", about: "attention.ci", text: "CI on drafts waits for the morning", corrections: [corId(1)], by: niwa }, { at: 2000, seq: 2 });
      writeCorrection(db.client, { correction: corId(2), about: "attention.ci", what: "b", by: owner }, { recordId: "rec-3", at: 3000, seq: 3 });
      writeCorrection(db.client, { correction: corId(3), about: "attention.ci", what: "c", by: owner }, { recordId: "rec-4", at: 4000, seq: 4 });
      expect(findDueCorrections(db.client, "attention.ci", 2)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe("the charter", () => {
  test("holds only the rules the owner confirmed and has not retired", () => {
    const db = openTestDb();
    try {
      writeCharterProposed(db.client, { rule: "rule-0000000001", about: "attention.ci", text: "CI on drafts waits for the morning", corrections: [], by: niwa }, { at: 1000, seq: 1 });
      writeCharterProposed(db.client, { rule: "rule-0000000002", about: "attention.ci", text: "Never mention CI", corrections: [], by: niwa }, { at: 2000, seq: 2 });
      writeCharterProposed(db.client, { rule: "rule-0000000003", about: "attention.ci", text: "Say a red main branch at once", corrections: [], by: niwa }, { at: 3000, seq: 3 });
      updateCharterRuleStatus(db.client, "rule-0000000001", "ruled");
      updateCharterRuleStatus(db.client, "rule-0000000002", "declined");
      updateCharterRuleStatus(db.client, "rule-0000000003", "ruled");
      updateCharterRuleStatus(db.client, "rule-0000000003", "retired");

      const ruled = listRules(db.client, ["ruled"]).map(ruleView);
      expect(ruled.map((rule) => rule.rule)).toEqual(["rule-0000000001"]);
      expect(getRule(db.client, "rule-0000000002")?.status).toBe("declined");
      expect(charterText(ruled)).toBe("- rule-0000000001 (attention.ci): CI on drafts waits for the morning");
    } finally {
      db.close();
    }
  });

  test("a rule's corrections are marked covered by it", () => {
    const db = openTestDb();
    try {
      writeCorrection(db.client, { correction: corId(1), about: "tone", what: "Shorter", by: owner }, { recordId: "rec-1", at: 1000, seq: 1 });
      writeCharterProposed(db.client, { rule: "rule-0000000001", about: "tone", text: "Three lines on Telegram", corrections: [corId(1)], by: niwa }, { at: 2000, seq: 2 });
      expect(listCorrections(db.client)[0]?.rule).toBe("rule-0000000001");
    } finally {
      db.close();
    }
  });
});
