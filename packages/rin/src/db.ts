/**
 * Rin's Drizzle ORM tables, additive migrations, direct mutation helpers, and indexed queries
 * over the host's single SQLite database.
 */

import { and, asc, count, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { CORE_TYPES } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import type { DrizzleDb, PluginMigration } from "@niwa-labs/plugin";
import { AgentTurnDelivered, AgentTurnFailed, AgentTurnQueued, AgentTurnReplied } from "@niwa-labs/agent/records";
import type { TurnAuthor } from "@niwa-labs/agent/records";
import { Message as MessageEnvelope, MessageSent, contentText } from "@niwa-labs/messages/records";

import { CaseClosed, CaseTracked } from "./case-records.ts";
import type { CaseId, CaseSignal } from "./case-records.ts";
import { CHARTER_RULE_TRANSITIONS, COMMUNICATION_TEXT } from "./charter.ts";
import type { Correction, Rule } from "./charter.ts";
import { PRESENCE_TYPES, sessionNameOf } from "./presence.ts";
import type { Working } from "./presence.ts";
import {
  AttentionBrought,
  AttentionDecided,
  AttentionDismissed,
  AttentionDropped,
  AttentionHeld,
  AttentionSaid,
  AttentionSending,
  AttentionUnsure,
  CharterDeclined,
  CharterDue,
  CharterLearned,
  CharterProposed,
  CharterRetired,
  CharterRuled,
  Corrected,
  OccasionClaimed,
  OccasionEnded,
  OccasionIgnored,
  OccasionNotified,
  OccasionOpened,
  OccasionRepeated,
  SelfEditClaimed,
  SelfEditProposed,
  SelfEditSettled,
  pluginInstall,
  rinSelfHistory,
} from "./records.ts";
import type {
  AttentionItem,
  Contact,
  CorrectionId,
  Decision,
  Delivery,
  HoldReason,
  ItemId,
  ItemStatus,
  NoteChange,
  OccasionId,
  OccasionItem,
  RuleId,
  SelfEditMode,
  Subject,
  Topic,
} from "./records.ts";

const RIN_AGENT = "rin";

// ---- Drizzle tables -----------------------------------------------------------------------------------------

export const rinCases = sqliteTable(
  "rin_cases",
  {
    caseId: text("case_id").primaryKey(),
    subject: text("subject").notNull(),
    expected: text("expected").notNull(),
    due: integer("due").notNull(),
    signalKind: text("signal_kind"),
    signalRequest: text("signal_request"),
    signalAgent: text("signal_agent"),
    signalTurn: text("signal_turn"),
    signalJson: text("signal_json"),
    byJson: text("by_json").notNull(),
    status: text("status").notNull(),
    closedByJson: text("closed_by_json"),
    closedReason: text("closed_reason"),
    signalRecord: text("signal_record"),
    createdAt: integer("created_at").notNull(),
    closedAt: integer("closed_at"),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("rin_cases_status_due_idx").on(table.status, table.due, table.caseId),
    index("rin_cases_signal_request_idx").on(table.signalKind, table.signalRequest),
    index("rin_cases_signal_turn_idx").on(table.signalKind, table.signalTurn),
  ],
);

export const rinNotices = sqliteTable("rin_notices", {
  noticeId: text("notice_id").primaryKey(),
  key: text("key").notNull(),
  status: text("status").notNull(),
  occasion: text("occasion"),
  seq: integer("seq").notNull(),
  at: integer("at").notNull(),
});

export const rinOccasions = sqliteTable(
  "rin_occasions",
  {
    occasion: text("occasion").primaryKey(),
    key: text("key").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    count: integer("count").notNull(),
    status: text("status").notNull(),
    decision: text("decision"),
    notificationState: text("notification_state"),
    claimedText: text("claimed_text"),
    at: integer("at").notNull(),
    endedAt: integer("ended_at"),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("rin_occasions_status_key_idx").on(table.status, table.key),
    index("rin_occasions_status_seq_idx").on(table.status, table.seq),
  ],
);

export const rinAttentionDecisions = sqliteTable(
  "rin_attention_decisions",
  {
    seq: integer("seq").primaryKey(),
    subjectKind: text("subject_kind").notNull(),
    subjectId: text("subject_id").notNull(),
    decision: text("decision").notNull(),
    text: text("text"),
    rule: text("rule"),
    at: integer("at").notNull(),
  },
  (table) => [index("rin_attention_decisions_subject_idx").on(table.subjectKind, table.subjectId)],
);

export const rinAttentionItems = sqliteTable(
  "rin_attention_items",
  {
    item: text("item").primaryKey(),
    subjectKind: text("subject_kind").notNull(),
    subjectId: text("subject_id").notNull(),
    text: text("text").notNull(),
    status: text("status").notNull(),
    presented: integer("presented", { mode: "boolean" }).notNull(),
    until: text("until"),
    why: text("why"),
    rule: text("rule"),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
    createdSeq: integer("created_seq").notNull(),
    broughtContactJson: text("brought_contact_json"),
    broughtSeq: integer("brought_seq"),
  },
  (table) => [
    index("rin_attention_items_status_at_seq_idx").on(table.status, table.at, table.seq),
    index("rin_attention_items_subject_idx").on(table.subjectKind, table.subjectId),
    index("rin_attention_items_brought_seq_idx").on(table.status, table.broughtSeq),
  ],
);

export const rinAttentionSaid = sqliteTable(
  "rin_attention_said",
  {
    seq: integer("seq").primaryKey(),
    item: text("item").notNull(),
    at: integer("at").notNull(),
  },
  (table) => [index("rin_attention_said_at_idx").on(table.at)],
);

export const rinInbox = sqliteTable(
  "rin_inbox",
  {
    turn: text("turn").primaryKey(),
    kind: text("kind").notNull(),
    authorJson: text("author_json").notNull(),
    text: text("text").notNull(),
    decided: integer("decided", { mode: "boolean" }).notNull(),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [index("rin_inbox_decided_seq_idx").on(table.decided, table.seq)],
);

export const rinCorrections = sqliteTable(
  "rin_corrections",
  {
    correction: text("correction").primaryKey(),
    about: text("about").notNull(),
    what: text("what").notNull(),
    byJson: text("by_json").notNull(),
    source: text("source"),
    noteJson: text("note_json"),
    rule: text("rule"),
    asked: integer("asked", { mode: "boolean" }).notNull(),
    recordId: text("record_id").notNull(),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("rin_corrections_seq_idx").on(table.seq),
    index("rin_corrections_about_open_idx").on(table.about, table.rule, table.asked, table.seq),
  ],
);

export const rinCharterRules = sqliteTable(
  "rin_charter_rules",
  {
    rule: text("rule").primaryKey(),
    about: text("about").notNull(),
    text: text("text").notNull(),
    status: text("status").notNull(),
    correctionsJson: text("corrections_json").notNull(),
    byJson: text("by_json"),
    learningJson: text("learning_json"),
    learningPreference: text("learning_preference"),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("rin_charter_rules_status_seq_idx").on(table.status, table.seq),
    index("rin_charter_rules_about_status_idx").on(table.about, table.status),
  ],
);

export const rinSelfEdits = sqliteTable(
  "rin_self_edits",
  {
    edit: text("edit").primaryKey(),
    plugin: text("plugin").notNull(),
    module: text("module").notNull(),
    hash: text("hash").notNull(),
    why: text("why").notNull(),
    mode: text("mode").notNull(),
    status: text("status").notNull(),
    detail: text("detail"),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("rin_self_edits_seq_idx").on(table.seq),
    index("rin_self_edits_plugin_hash_idx").on(table.plugin, table.hash),
  ],
);

export const rinSelfInstalled = sqliteTable("rin_self_installed", {
  plugin: text("plugin").primaryKey(),
  hash: text("hash").notNull(),
  version: text("version").notNull(),
  seq: integer("seq").notNull(),
});

export const rinPresence = sqliteTable(
  "rin_presence",
  {
    session: text("session").primaryKey(),
    agent: text("agent").notNull(),
    cwd: text("cwd").notNull(),
    status: text("status").notNull(),
    attachedSeq: integer("attached_seq").notNull(),
  },
  (table) => [
    index("rin_presence_status_seq_idx").on(table.status, table.attachedSeq),
    index("rin_presence_agent_seq_idx").on(table.agent, table.attachedSeq),
  ],
);

export const rinConversationMessages = sqliteTable(
  "rin_conversation_messages",
  {
    seq: integer("seq").primaryKey(),
    id: text("id").notNull(),
    turn: text("turn").notNull(),
    conversation: text("conversation").notNull(),
    sender: text("sender").notNull(),
    text: text("text").notNull(),
    at: integer("at").notNull(),
    delivery: text("delivery"),
  },
  (table) => [
    index("rin_conversation_conv_seq_idx").on(table.conversation, table.seq),
    index("rin_conversation_turn_idx").on(table.sender, table.turn),
  ],
);

// ---- additive, rollback-safe migrations ---------------------------------------------------------------------

export const RIN_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_rin_tables",
    sql: `
CREATE TABLE IF NOT EXISTS rin_cases (
  case_id        TEXT    PRIMARY KEY,
  subject        TEXT    NOT NULL,
  expected       TEXT    NOT NULL,
  due            INTEGER NOT NULL,
  signal_kind    TEXT,
  signal_request TEXT,
  signal_agent   TEXT,
  signal_turn    TEXT,
  signal_json    TEXT,
  by_json        TEXT    NOT NULL,
  status         TEXT    NOT NULL,
  closed_by_json TEXT,
  closed_reason  TEXT,
  signal_record  TEXT,
  created_at     INTEGER NOT NULL,
  closed_at      INTEGER,
  seq            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_cases_status_due_idx ON rin_cases (status, due, case_id);
CREATE INDEX IF NOT EXISTS rin_cases_signal_request_idx ON rin_cases (signal_kind, signal_request);
CREATE INDEX IF NOT EXISTS rin_cases_signal_turn_idx ON rin_cases (signal_kind, signal_turn);

CREATE TABLE IF NOT EXISTS rin_notices (
  notice_id TEXT    PRIMARY KEY,
  key       TEXT    NOT NULL,
  status    TEXT    NOT NULL,
  occasion  TEXT,
  seq       INTEGER NOT NULL,
  at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rin_occasions (
  occasion           TEXT    PRIMARY KEY,
  key                TEXT    NOT NULL,
  kind               TEXT    NOT NULL,
  text               TEXT    NOT NULL,
  count              INTEGER NOT NULL,
  status             TEXT    NOT NULL,
  decision           TEXT,
  notification_state TEXT,
  claimed_text       TEXT,
  at                 INTEGER NOT NULL,
  ended_at           INTEGER,
  seq                INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_occasions_status_key_idx ON rin_occasions (status, key);
CREATE INDEX IF NOT EXISTS rin_occasions_status_seq_idx ON rin_occasions (status, seq);

CREATE TABLE IF NOT EXISTS rin_attention_decisions (
  seq          INTEGER PRIMARY KEY,
  subject_kind TEXT    NOT NULL,
  subject_id   TEXT    NOT NULL,
  decision     TEXT    NOT NULL,
  text         TEXT,
  rule         TEXT,
  at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_attention_decisions_subject_idx ON rin_attention_decisions (subject_kind, subject_id);

CREATE TABLE IF NOT EXISTS rin_attention_items (
  item                 TEXT    PRIMARY KEY,
  subject_kind         TEXT    NOT NULL,
  subject_id           TEXT    NOT NULL,
  text                 TEXT    NOT NULL,
  status               TEXT    NOT NULL,
  presented            INTEGER NOT NULL,
  until                TEXT,
  why                  TEXT,
  rule                 TEXT,
  at                   INTEGER NOT NULL,
  seq                  INTEGER NOT NULL,
  created_seq          INTEGER NOT NULL,
  brought_contact_json TEXT,
  brought_seq          INTEGER
);
CREATE INDEX IF NOT EXISTS rin_attention_items_status_at_seq_idx ON rin_attention_items (status, at, seq);
CREATE INDEX IF NOT EXISTS rin_attention_items_subject_idx ON rin_attention_items (subject_kind, subject_id);
CREATE INDEX IF NOT EXISTS rin_attention_items_brought_seq_idx ON rin_attention_items (status, brought_seq);

CREATE TABLE IF NOT EXISTS rin_attention_said (
  seq  INTEGER PRIMARY KEY,
  item TEXT    NOT NULL,
  at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_attention_said_at_idx ON rin_attention_said (at);

CREATE TABLE IF NOT EXISTS rin_inbox (
  turn        TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL,
  author_json TEXT    NOT NULL,
  text        TEXT    NOT NULL,
  decided     INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  seq         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_inbox_decided_seq_idx ON rin_inbox (decided, seq);

CREATE TABLE IF NOT EXISTS rin_corrections (
  correction TEXT    PRIMARY KEY,
  about      TEXT    NOT NULL,
  what       TEXT    NOT NULL,
  by_json    TEXT    NOT NULL,
  source     TEXT,
  note_json  TEXT,
  rule       TEXT,
  asked      INTEGER NOT NULL,
  record_id  TEXT    NOT NULL,
  at         INTEGER NOT NULL,
  seq        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_corrections_seq_idx ON rin_corrections (seq);
CREATE INDEX IF NOT EXISTS rin_corrections_about_open_idx ON rin_corrections (about, rule, asked, seq);

CREATE TABLE IF NOT EXISTS rin_charter_rules (
  rule                TEXT    PRIMARY KEY,
  about               TEXT    NOT NULL,
  text                TEXT    NOT NULL,
  status              TEXT    NOT NULL,
  corrections_json    TEXT    NOT NULL,
  by_json             TEXT,
  learning_json       TEXT,
  learning_preference TEXT,
  at                  INTEGER NOT NULL,
  seq                 INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_charter_rules_status_seq_idx ON rin_charter_rules (status, seq);
CREATE INDEX IF NOT EXISTS rin_charter_rules_about_status_idx ON rin_charter_rules (about, status);

CREATE TABLE IF NOT EXISTS rin_self_edits (
  edit   TEXT    PRIMARY KEY,
  plugin TEXT    NOT NULL,
  module TEXT    NOT NULL,
  hash   TEXT    NOT NULL,
  why    TEXT    NOT NULL,
  mode   TEXT    NOT NULL,
  status TEXT    NOT NULL,
  detail TEXT,
  at     INTEGER NOT NULL,
  seq    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_self_edits_seq_idx ON rin_self_edits (seq);
CREATE INDEX IF NOT EXISTS rin_self_edits_plugin_hash_idx ON rin_self_edits (plugin, hash);

CREATE TABLE IF NOT EXISTS rin_self_installed (
  plugin  TEXT    PRIMARY KEY,
  hash    TEXT    NOT NULL,
  version TEXT    NOT NULL,
  seq     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rin_presence (
  session      TEXT    PRIMARY KEY,
  agent        TEXT    NOT NULL,
  cwd          TEXT    NOT NULL,
  status       TEXT    NOT NULL,
  attached_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rin_presence_status_seq_idx ON rin_presence (status, attached_seq);
CREATE INDEX IF NOT EXISTS rin_presence_agent_seq_idx ON rin_presence (agent, attached_seq);

CREATE TABLE IF NOT EXISTS rin_conversation_messages (
  seq          INTEGER PRIMARY KEY,
  id           TEXT    NOT NULL,
  turn         TEXT    NOT NULL,
  conversation TEXT    NOT NULL,
  sender       TEXT    NOT NULL,
  text         TEXT    NOT NULL,
  at           INTEGER NOT NULL,
  delivery     TEXT
);
CREATE INDEX IF NOT EXISTS rin_conversation_conv_seq_idx ON rin_conversation_messages (conversation, seq);
CREATE INDEX IF NOT EXISTS rin_conversation_turn_idx ON rin_conversation_messages (sender, turn);
`,
  },
];

// ---- shared helpers & direct mutations ----------------------------------------------------------------------

function subjectParts(subject: Subject): { kind: "occasion" | "turn"; id: string } {
  return subject.kind === "occasion" ? { kind: "occasion", id: subject.occasion } : { kind: "turn", id: subject.turn };
}

function subjectFromParts(kind: string, id: string): Subject {
  return kind === "occasion" ? { kind: "occasion", occasion: id as OccasionId } : { kind: "turn", turn: id };
}

function firstLine(text: string, max = 300): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

export function writeCaseTracked(
  client: DrizzleDb,
  data: {
    case: CaseId;
    subject: string;
    expected: string;
    due: number;
    signal?: CaseSignal;
    by: TurnAuthor;
  },
  meta: { at: number; seq: number },
): void {
  const signal = data.signal;
  client
    .insert(rinCases)
    .values({
      caseId: data.case,
      subject: data.subject,
      expected: data.expected,
      due: data.due,
      signalKind: signal?.kind ?? null,
      signalRequest: signal?.kind === "request-answered" ? signal.request : null,
      signalAgent: signal?.kind === "agent-replied" ? signal.agent : null,
      signalTurn: signal?.kind === "agent-replied" ? signal.turn : null,
      signalJson: signal === undefined ? null : JSON.stringify(signal),
      byJson: JSON.stringify(data.by),
      status: "open",
      closedByJson: null,
      closedReason: null,
      signalRecord: null,
      createdAt: meta.at,
      closedAt: null,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinCases.caseId })
    .run();
}

export function writeCaseClosed(
  client: DrizzleDb,
  data: { case: CaseId; by: TurnAuthor; reason?: string; signalRecord?: string },
  at: number,
): void {
  client
    .update(rinCases)
    .set({
      status: "closed",
      closedByJson: JSON.stringify(data.by),
      closedReason: data.reason ?? null,
      signalRecord: data.signalRecord ?? null,
      closedAt: at,
    })
    .where(and(eq(rinCases.caseId, data.case), eq(rinCases.status, "open")))
    .run();
}

export function writeOccasionOpened(
  client: DrizzleDb,
  data: { occasion: OccasionId; key: string; kind: string; text: string; notice: string },
  meta: { at: number; seq: number },
): void {
  client
    .insert(rinOccasions)
    .values({
      occasion: data.occasion,
      key: data.key,
      kind: data.kind,
      text: data.text,
      count: 1,
      status: "open",
      decision: null,
      notificationState: null,
      claimedText: null,
      at: meta.at,
      endedAt: null,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinOccasions.occasion })
    .run();
  client
    .insert(rinNotices)
    .values({ noticeId: data.notice, key: data.key, status: "opened", occasion: data.occasion, seq: meta.seq, at: meta.at })
    .onConflictDoNothing({ target: rinNotices.noticeId })
    .run();
}

export function writeOccasionRepeated(
  client: DrizzleDb,
  data: { occasion: OccasionId; key: string; text: string; notice: string },
  meta: { at: number; seq: number },
): void {
  if (findNotice(client, data.notice) !== undefined) return;
  client
    .update(rinOccasions)
    .set({ count: sql`${rinOccasions.count} + 1`, text: data.text })
    .where(eq(rinOccasions.occasion, data.occasion))
    .run();
  client
    .insert(rinNotices)
    .values({ noticeId: data.notice, key: data.key, status: "repeated", occasion: data.occasion, seq: meta.seq, at: meta.at })
    .onConflictDoNothing({ target: rinNotices.noticeId })
    .run();
}

export function writeOccasionEnded(
  client: DrizzleDb,
  data: { occasion: OccasionId; key: string; notice: string },
  meta: { at: number; seq: number },
): void {
  client
    .update(rinOccasions)
    .set({ status: "ended", endedAt: meta.at })
    .where(eq(rinOccasions.occasion, data.occasion))
    .run();
  client
    .update(rinAttentionItems)
    .set({ status: "dropped", until: null })
    .where(
      and(
        eq(rinAttentionItems.status, "held"),
        eq(rinAttentionItems.subjectKind, "occasion"),
        eq(rinAttentionItems.subjectId, data.occasion),
      ),
    )
    .run();
  client
    .insert(rinNotices)
    .values({ noticeId: data.notice, key: data.key, status: "ended", occasion: data.occasion, seq: meta.seq, at: meta.at })
    .onConflictDoNothing({ target: rinNotices.noticeId })
    .run();
}

export function writeOccasionIgnored(
  client: DrizzleDb,
  data: { key: string; notice: string },
  meta: { at: number; seq: number },
): void {
  client
    .insert(rinNotices)
    .values({ noticeId: data.notice, key: data.key, status: "none", occasion: null, seq: meta.seq, at: meta.at })
    .onConflictDoNothing({ target: rinNotices.noticeId })
    .run();
}

export function writeAttentionDecision(
  client: DrizzleDb,
  data: { subject: Subject; decision: Decision; text?: string; rule?: RuleId },
  meta: { at: number; seq: number },
): void {
  const subject = subjectParts(data.subject);
  client
    .insert(rinAttentionDecisions)
    .values({
      seq: meta.seq,
      subjectKind: subject.kind,
      subjectId: subject.id,
      decision: data.decision,
      text: data.text ?? null,
      rule: data.rule ?? null,
      at: meta.at,
    })
    .onConflictDoNothing({ target: rinAttentionDecisions.seq })
    .run();
  if (data.subject.kind === "occasion") {
    client
      .update(rinOccasions)
      .set({ decision: data.decision })
      .where(eq(rinOccasions.occasion, data.subject.occasion))
      .run();
  } else {
    client
      .update(rinInbox)
      .set({ decided: true })
      .where(eq(rinInbox.turn, data.subject.turn))
      .run();
  }
}

function upsertAttentionItem(
  client: DrizzleDb,
  values: {
    item: ItemId;
    subjectKind: string;
    subjectId: string;
    text: string;
    status: ItemStatus;
    presented: boolean;
    until: "contact" | "quiet-end" | null;
    why: HoldReason | null;
    rule: RuleId | null;
    at: number;
    seq: number;
    createdSeq: number;
  },
): void {
  client
    .insert(rinAttentionItems)
    .values({ ...values, broughtContactJson: null, broughtSeq: null })
    .onConflictDoUpdate({
      target: rinAttentionItems.item,
      set: {
        subjectKind: values.subjectKind,
        subjectId: values.subjectId,
        text: values.text,
        status: values.status,
        presented: values.presented,
        until: values.until,
        why: values.why,
        rule: values.rule,
        at: values.at,
        seq: values.seq,
        broughtContactJson: null,
        broughtSeq: null,
      },
    })
    .run();
}

export function writeAttentionHeld(
  client: DrizzleDb,
  data: { item: ItemId; subject: Subject; text: string; until: "contact" | "quiet-end"; why: HoldReason; rule?: RuleId },
  meta: { at: number; seq: number },
): void {
  const subject = subjectParts(data.subject);
  const before = client
    .select({ at: rinAttentionItems.at, createdSeq: rinAttentionItems.createdSeq })
    .from(rinAttentionItems)
    .where(eq(rinAttentionItems.item, data.item))
    .get();
  const occasionEnded =
    data.subject.kind === "occasion" &&
    client
      .select({ status: rinOccasions.status })
      .from(rinOccasions)
      .where(eq(rinOccasions.occasion, data.subject.occasion))
      .get()?.status === "ended";
  upsertAttentionItem(client, {
    item: data.item,
    subjectKind: subject.kind,
    subjectId: subject.id,
    text: data.text,
    status: occasionEnded ? "dropped" : "held",
    presented: false,
    until: occasionEnded ? null : data.until,
    why: data.why,
    rule: data.rule ?? null,
    at: before?.at ?? meta.at,
    seq: meta.seq,
    createdSeq: before?.createdSeq ?? meta.seq,
  });
}

export function writeAttentionSending(
  client: DrizzleDb,
  data: { item: ItemId; subject: Subject; text: string; rule?: RuleId },
  meta: { at: number; seq: number },
): void {
  const subject = subjectParts(data.subject);
  const before = client
    .select({ at: rinAttentionItems.at, createdSeq: rinAttentionItems.createdSeq })
    .from(rinAttentionItems)
    .where(eq(rinAttentionItems.item, data.item))
    .get();
  upsertAttentionItem(client, {
    item: data.item,
    subjectKind: subject.kind,
    subjectId: subject.id,
    text: data.text,
    status: "sending",
    presented: true,
    until: null,
    why: null,
    rule: data.rule ?? null,
    at: before?.at ?? meta.at,
    seq: meta.seq,
    createdSeq: before?.createdSeq ?? meta.seq,
  });
  client
    .insert(rinAttentionSaid)
    .values({ seq: meta.seq, item: data.item, at: meta.at })
    .onConflictDoNothing({ target: rinAttentionSaid.seq })
    .run();
}

export function writeAttentionBrought(
  client: DrizzleDb,
  data: { items: readonly ItemId[]; contact: Contact },
  seq: number,
): void {
  const contactJson = JSON.stringify(data.contact);
  for (const id of data.items) {
    client
      .update(rinAttentionItems)
      .set({
        status: "brought",
        presented: true,
        until: null,
        broughtContactJson: contactJson,
        broughtSeq: seq,
      })
      .where(and(eq(rinAttentionItems.item, id), eq(rinAttentionItems.status, "held")))
      .run();
  }
}

export function writeAttentionDismissed(client: DrizzleDb, item: ItemId): void {
  client
    .update(rinAttentionItems)
    .set({ status: "dismissed", until: null })
    .where(eq(rinAttentionItems.item, item))
    .run();
}

export function writeCorrection(
  client: DrizzleDb,
  data: { correction: CorrectionId; about: Topic; what: string; by: TurnAuthor; source?: string; note?: NoteChange },
  meta: { recordId: string; at: number; seq: number },
): void {
  client
    .insert(rinCorrections)
    .values({
      correction: data.correction,
      about: data.about,
      what: data.what,
      byJson: JSON.stringify(data.by),
      source: data.source ?? null,
      noteJson: data.note === undefined ? null : JSON.stringify(data.note),
      rule: null,
      asked: false,
      recordId: meta.recordId,
      at: meta.at,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinCorrections.correction })
    .run();
}

export function writeCharterProposed(
  client: DrizzleDb,
  data: { rule: RuleId; about: Topic; text: string; corrections: readonly CorrectionId[]; by: TurnAuthor },
  meta: { at: number; seq: number },
  status: "proposed" | "ruled" = "proposed",
): void {
  client
    .insert(rinCharterRules)
    .values({
      rule: data.rule,
      about: data.about,
      text: data.text,
      status,
      correctionsJson: JSON.stringify(data.corrections),
      byJson: JSON.stringify(data.by),
      learningJson: null,
      learningPreference: null,
      at: meta.at,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinCharterRules.rule })
    .run();
  if (data.corrections.length > 0) {
    client
      .update(rinCorrections)
      .set({ rule: data.rule })
      .where(and(inArray(rinCorrections.correction, [...data.corrections]), isNull(rinCorrections.rule)))
      .run();
  }
}

export function writeCharterLearned(
  client: DrizzleDb,
  data: {
    rule: RuleId;
    about: Topic;
    preference: keyof typeof COMMUNICATION_TEXT;
    basis: "explicit" | "pattern";
    evidence: ReadonlyArray<{ correction: CorrectionId; record: string; source: string }>;
    by: TurnAuthor;
  },
  meta: { at: number; seq: number },
): void {
  const corrections = data.evidence.map((one) => one.correction);
  client
    .insert(rinCharterRules)
    .values({
      rule: data.rule,
      about: data.about,
      text: COMMUNICATION_TEXT[data.preference],
      status: "learned",
      correctionsJson: JSON.stringify(corrections),
      byJson: JSON.stringify(data.by),
      learningJson: JSON.stringify({ preference: data.preference, basis: data.basis, evidence: data.evidence }),
      learningPreference: data.preference,
      at: meta.at,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinCharterRules.rule })
    .run();
  if (corrections.length > 0) {
    client
      .update(rinCorrections)
      .set({ rule: data.rule })
      .where(and(inArray(rinCorrections.correction, corrections), isNull(rinCorrections.rule)))
      .run();
  }
}

export function updateCharterRuleStatus(
  client: DrizzleDb,
  rule: RuleId,
  status: "ruled" | "declined" | "retired",
): void {
  const allowed = CHARTER_RULE_TRANSITIONS[status];
  client
    .update(rinCharterRules)
    .set({ status })
    .where(and(eq(rinCharterRules.rule, rule), inArray(rinCharterRules.status, [...allowed])))
    .run();
}

export function writeSelfEditProposed(
  client: DrizzleDb,
  data: { edit: string; plugin: string; module: string; hash: string; why: string; mode: "ask" | "free" },
  meta: { at: number; seq: number },
): void {
  client
    .insert(rinSelfEdits)
    .values({
      edit: data.edit,
      plugin: data.plugin,
      module: data.module,
      hash: data.hash,
      why: data.why,
      mode: data.mode,
      status: "pending",
      detail: null,
      at: meta.at,
      seq: meta.seq,
    })
    .onConflictDoNothing({ target: rinSelfEdits.edit })
    .run();
}

// ---- targeted handler & external commit handling ------------------------------------------------------------

const EXTERNAL_RECORD_TYPES = new Set<string>([
  AgentTurnQueued.name,
  ...PRESENCE_TYPES,
  MessageSent.name,
  AgentTurnDelivered.name,
  AgentTurnFailed.name,
  AgentTurnReplied.name,
  CORE_TYPES.pluginInstalled,
  CORE_TYPES.pluginUninstalled,
]);

const HANDLER_RIN_TYPES = new Set<string>([
  CaseClosed.name,
  OccasionOpened.name,
  OccasionRepeated.name,
  OccasionEnded.name,
  OccasionIgnored.name,
  OccasionClaimed.name,
  OccasionNotified.name,
  AttentionHeld.name,
  AttentionSending.name,
  AttentionUnsure.name,
  AttentionSaid.name,
  AttentionBrought.name,
  AttentionDropped.name,
  Corrected.name,
  CharterDue.name,
  CharterRuled.name,
  CharterDeclined.name,
  SelfEditClaimed.name,
  SelfEditSettled.name,
]);

/** Fast in-memory check so unrelated host commits never open a SQLite write transaction. */
export function needsCommitSync(record: StoredRecord): boolean {
  if (EXTERNAL_RECORD_TYPES.has(record.type)) return true;
  return record.actor.kind === "handler" && HANDLER_RIN_TYPES.has(record.type);
}

/** Apply a single external event or handler-emitted Rin record into Rin's tables idempotently. */
export function applyCommittedRecord(
  client: DrizzleDb,
  record: Pick<StoredRecord, "id" | "type" | "data" | "at" | "seq">,
): void {
  switch (record.type) {
    case CaseClosed.name:
      writeCaseClosed(client, CaseClosed.schema.parse(record.data), record.at);
      return;
    case OccasionOpened.name:
      writeOccasionOpened(client, OccasionOpened.schema.parse(record.data), record);
      return;
    case OccasionRepeated.name:
      writeOccasionRepeated(client, OccasionRepeated.schema.parse(record.data), record);
      return;
    case OccasionEnded.name:
      writeOccasionEnded(client, OccasionEnded.schema.parse(record.data), record);
      return;
    case OccasionIgnored.name:
      writeOccasionIgnored(client, OccasionIgnored.schema.parse(record.data), record);
      return;
    case OccasionClaimed.name: {
      const data = OccasionClaimed.schema.parse(record.data);
      client
        .update(rinOccasions)
        .set({ notificationState: "claimed", claimedText: data.text })
        .where(eq(rinOccasions.occasion, data.occasion))
        .run();
      return;
    }
    case OccasionNotified.name: {
      const data = OccasionNotified.schema.parse(record.data);
      client
        .update(rinOccasions)
        .set({ notificationState: "notified" })
        .where(eq(rinOccasions.occasion, data.occasion))
        .run();
      return;
    }
    case AttentionHeld.name:
      writeAttentionHeld(client, AttentionHeld.schema.parse(record.data), record);
      return;
    case AttentionSending.name:
      writeAttentionSending(client, AttentionSending.schema.parse(record.data), record);
      return;
    case AttentionUnsure.name: {
      const data = AttentionUnsure.schema.parse(record.data);
      const subject = subjectParts(data.subject);
      const before = client
        .select({ at: rinAttentionItems.at, seq: rinAttentionItems.seq, createdSeq: rinAttentionItems.createdSeq })
        .from(rinAttentionItems)
        .where(eq(rinAttentionItems.item, data.item))
        .get();
      upsertAttentionItem(client, {
        item: data.item,
        subjectKind: subject.kind,
        subjectId: subject.id,
        text: data.text,
        status: "unsure",
        presented: true,
        until: null,
        why: null,
        rule: data.rule ?? null,
        at: before?.at ?? record.at,
        seq: before?.seq ?? record.seq,
        createdSeq: before?.createdSeq ?? record.seq,
      });
      return;
    }
    case AttentionSaid.name: {
      const data = AttentionSaid.schema.parse(record.data);
      const subject = subjectParts(data.subject);
      const before = client
        .select({
          status: rinAttentionItems.status,
          at: rinAttentionItems.at,
          seq: rinAttentionItems.seq,
          createdSeq: rinAttentionItems.createdSeq,
        })
        .from(rinAttentionItems)
        .where(eq(rinAttentionItems.item, data.item))
        .get();
      if (before?.status !== "sending") {
        client
          .insert(rinAttentionSaid)
          .values({ seq: record.seq, item: data.item, at: record.at })
          .onConflictDoNothing({ target: rinAttentionSaid.seq })
          .run();
      }
      upsertAttentionItem(client, {
        item: data.item,
        subjectKind: subject.kind,
        subjectId: subject.id,
        text: data.text,
        status: "said",
        presented: true,
        until: null,
        why: null,
        rule: data.rule ?? null,
        at: before?.at ?? record.at,
        seq: before?.seq ?? record.seq,
        createdSeq: before?.createdSeq ?? record.seq,
      });
      return;
    }
    case AttentionBrought.name:
      writeAttentionBrought(client, AttentionBrought.schema.parse(record.data), record.seq);
      return;
    case AttentionDropped.name: {
      const data = AttentionDropped.schema.parse(record.data);
      client
        .update(rinAttentionItems)
        .set({ status: "dropped", until: null })
        .where(and(eq(rinAttentionItems.item, data.item), inArray(rinAttentionItems.status, ["held", "sending"])))
        .run();
      return;
    }
    case Corrected.name:
      writeCorrection(client, Corrected.schema.parse(record.data), { recordId: String(record.id), at: record.at, seq: record.seq });
      return;
    case CharterDue.name: {
      const data = CharterDue.schema.parse(record.data);
      client
        .update(rinCorrections)
        .set({ asked: true })
        .where(and(eq(rinCorrections.about, data.about), inArray(rinCorrections.correction, data.corrections)))
        .run();
      return;
    }
    case CharterRuled.name:
      updateCharterRuleStatus(client, CharterRuled.schema.parse(record.data).rule, "ruled");
      return;
    case CharterDeclined.name:
      updateCharterRuleStatus(client, CharterDeclined.schema.parse(record.data).rule, "declined");
      return;
    case SelfEditClaimed.name: {
      const data = SelfEditClaimed.schema.parse(record.data);
      client.update(rinSelfEdits).set({ status: "installing" }).where(eq(rinSelfEdits.edit, data.edit)).run();
      return;
    }
    case SelfEditSettled.name: {
      const data = SelfEditSettled.schema.parse(record.data);
      client
        .update(rinSelfEdits)
        .set({ status: data.outcome, ...(data.detail === undefined ? {} : { detail: data.detail }) })
        .where(eq(rinSelfEdits.edit, data.edit))
        .run();
      return;
    }
    case AgentTurnQueued.name: {
      const parsed = AgentTurnQueued.schema.safeParse(record.data);
      if (!parsed.success || parsed.data.agent !== RIN_AGENT) return;
      const data = parsed.data;
      const decided =
        client
          .select({ seq: rinAttentionDecisions.seq })
          .from(rinAttentionDecisions)
          .where(and(eq(rinAttentionDecisions.subjectKind, "turn"), eq(rinAttentionDecisions.subjectId, data.turn)))
          .limit(1)
          .get() !== undefined;
      client
        .insert(rinInbox)
        .values({
          turn: data.turn,
          kind: data.kind,
          authorJson: JSON.stringify(data.author),
          text: firstLine(data.text, 300),
          decided,
          at: record.at,
          seq: record.seq,
        })
        .onConflictDoNothing({ target: rinInbox.turn })
        .run();
      return;
    }
    case CORE_TYPES.pluginInstalled: {
      const parsed = pluginInstall.output.safeParse(record.data);
      if (!parsed.success) return;
      const data = parsed.data;
      const matchingProposal = client
        .select({ edit: rinSelfEdits.edit })
        .from(rinSelfEdits)
        .where(and(eq(rinSelfEdits.plugin, data.plugin), eq(rinSelfEdits.hash, data.hash)))
        .limit(1)
        .get();
      if (matchingProposal !== undefined) {
        client
          .insert(rinSelfInstalled)
          .values({ plugin: data.plugin, hash: data.hash, version: data.version, seq: record.seq })
          .onConflictDoUpdate({
            target: rinSelfInstalled.plugin,
            set: { hash: data.hash, version: data.version },
          })
          .run();
      } else {
        client.delete(rinSelfInstalled).where(eq(rinSelfInstalled.plugin, data.plugin)).run();
      }
      return;
    }
    case CORE_TYPES.pluginUninstalled: {
      const data = record.data as { plugin?: unknown };
      if (typeof data?.plugin === "string") {
        client.delete(rinSelfInstalled).where(eq(rinSelfInstalled.plugin, data.plugin)).run();
      }
      return;
    }
    case "agent.attached": {
      const data = record.data as { agent?: unknown; session?: unknown; cwd?: unknown };
      if (typeof data?.session === "string" && typeof data.cwd === "string" && typeof data.agent === "string") {
        client
          .insert(rinPresence)
          .values({ session: data.session, agent: data.agent, cwd: data.cwd, status: "active", attachedSeq: record.seq })
          .onConflictDoUpdate({
            target: rinPresence.session,
            set: { agent: data.agent, cwd: data.cwd, status: "active", attachedSeq: record.seq },
          })
          .run();
      }
      return;
    }
    case "agent.detached": {
      const data = record.data as { session?: unknown };
      if (typeof data?.session === "string") {
        client.update(rinPresence).set({ status: "closed" }).where(eq(rinPresence.session, data.session)).run();
      }
      return;
    }
    case "history.session.ended": {
      const name = sessionNameOf((record.data as { session?: unknown })?.session);
      if (name !== undefined) {
        client.update(rinPresence).set({ status: "closed" }).where(eq(rinPresence.session, name)).run();
      }
      return;
    }
    case "history.session.paused":
    case "history.session.seen":
    case "session.progress": {
      const name = sessionNameOf((record.data as { session?: unknown })?.session);
      if (name !== undefined) {
        client
          .update(rinPresence)
          .set({ status: record.type === "history.session.paused" ? "paused" : "active" })
          .where(and(eq(rinPresence.session, name), inArray(rinPresence.status, ["active", "paused"])))
          .run();
      }
      return;
    }
    case MessageSent.name: {
      const parsed = MessageEnvelope.safeParse(record.data);
      if (!parsed.success) return;
      const data = parsed.data;
      if (
        data.from.kind !== "owner" ||
        data.to.kind !== "agent" ||
        data.to.id !== RIN_AGENT ||
        data.replyTo?.channel !== "cockpit"
      ) {
        return;
      }
      client
        .insert(rinConversationMessages)
        .values({
          seq: record.seq,
          id: data.id,
          turn: data.id,
          conversation: data.replyTo.conversation,
          sender: "owner",
          text: contentText(data),
          at: record.at,
          delivery: "waiting",
        })
        .onConflictDoNothing({ target: rinConversationMessages.seq })
        .run();
      return;
    }
    case AgentTurnReplied.name: {
      const parsed = AgentTurnReplied.schema.safeParse(record.data);
      if (!parsed.success) return;
      const data = parsed.data;
      if (data.agent !== RIN_AGENT || data.replyTo.channel !== "cockpit") return;
      const hasIncoming = client
        .select({ seq: rinConversationMessages.seq })
        .from(rinConversationMessages)
        .where(
          and(
            eq(rinConversationMessages.sender, "owner"),
            eq(rinConversationMessages.conversation, data.replyTo.conversation),
            eq(rinConversationMessages.turn, data.turn),
          ),
        )
        .limit(1)
        .get();
      if (hasIncoming === undefined) return;
      client
        .insert(rinConversationMessages)
        .values({
          seq: record.seq,
          id: String(record.id),
          turn: data.turn,
          conversation: data.replyTo.conversation,
          sender: "rin",
          text: data.text,
          at: record.at,
          delivery: null,
        })
        .onConflictDoNothing({ target: rinConversationMessages.seq })
        .run();
      return;
    }
    case AgentTurnDelivered.name: {
      const parsed = AgentTurnDelivered.schema.safeParse(record.data);
      if (!parsed.success || parsed.data.agent !== RIN_AGENT) return;
      client
        .update(rinConversationMessages)
        .set({ delivery: "delivered" })
        .where(and(eq(rinConversationMessages.sender, "owner"), eq(rinConversationMessages.turn, parsed.data.turn)))
        .run();
      return;
    }
    case AgentTurnFailed.name: {
      const parsed = AgentTurnFailed.schema.safeParse(record.data);
      if (!parsed.success || parsed.data.agent !== RIN_AGENT) return;
      client
        .update(rinConversationMessages)
        .set({ delivery: parsed.data.status })
        .where(
          and(
            eq(rinConversationMessages.sender, "owner"),
            eq(rinConversationMessages.turn, parsed.data.turn),
            sql`${rinConversationMessages.delivery} IS NOT 'delivered'`,
          ),
        )
        .run();
      return;
    }
  }
}

// ---- indexed queries: cases ---------------------------------------------------------------------------------

export interface CaseRow {
  readonly case: CaseId;
  readonly subject: string;
  readonly expected: string;
  readonly due: number;
  readonly signal?: CaseSignal;
  readonly by: TurnAuthor;
  readonly status: "open" | "closed";
}

function decodeCaseRow(row: typeof rinCases.$inferSelect): CaseRow {
  return {
    case: row.caseId as CaseId,
    subject: row.subject,
    expected: row.expected,
    due: row.due,
    ...(row.signalJson === null ? {} : { signal: JSON.parse(row.signalJson) as CaseSignal }),
    by: JSON.parse(row.byJson) as TurnAuthor,
    status: row.status as "open" | "closed",
  };
}

export function getCase(client: DrizzleDb, id: CaseId): CaseRow | undefined {
  const row = client.select().from(rinCases).where(eq(rinCases.caseId, id)).get();
  return row === undefined ? undefined : decodeCaseRow(row);
}

export function listOpenCases(client: DrizzleDb): CaseRow[] {
  return client
    .select()
    .from(rinCases)
    .where(eq(rinCases.status, "open"))
    .orderBy(asc(rinCases.due), asc(rinCases.caseId))
    .all()
    .map(decodeCaseRow);
}

export function findOpenCasesByRequest(client: DrizzleDb, requestId: string): CaseRow[] {
  return client
    .select()
    .from(rinCases)
    .where(
      and(
        eq(rinCases.status, "open"),
        eq(rinCases.signalKind, "request-answered"),
        eq(rinCases.signalRequest, requestId),
      ),
    )
    .all()
    .map(decodeCaseRow);
}

export function findOpenCasesByTurn(client: DrizzleDb, turn: string, agent: string): CaseRow[] {
  return client
    .select()
    .from(rinCases)
    .where(
      and(
        eq(rinCases.status, "open"),
        eq(rinCases.signalKind, "agent-replied"),
        eq(rinCases.signalTurn, turn),
        eq(rinCases.signalAgent, agent),
      ),
    )
    .all()
    .map(decodeCaseRow);
}

// ---- indexed queries: notices & occasions -------------------------------------------------------------------

export function findNotice(
  client: DrizzleDb,
  noticeId: string,
): { readonly status: "opened" | "repeated" | "ended" | "none"; readonly occasion?: OccasionId } | undefined {
  const row = client.select().from(rinNotices).where(eq(rinNotices.noticeId, noticeId)).get();
  if (row === undefined) return undefined;
  return {
    status: row.status as "opened" | "repeated" | "ended" | "none",
    ...(row.occasion === null ? {} : { occasion: row.occasion as OccasionId }),
  };
}

export function findOpenOccasionByKey(
  client: DrizzleDb,
  key: string,
): { readonly occasion: OccasionId; readonly key: string } | undefined {
  const row = client
    .select({ occasion: rinOccasions.occasion, key: rinOccasions.key })
    .from(rinOccasions)
    .where(and(eq(rinOccasions.status, "open"), eq(rinOccasions.key, key)))
    .get();
  return row === undefined ? undefined : { occasion: row.occasion as OccasionId, key: row.key };
}

export function getOccasion(client: DrizzleDb, occasion: OccasionId) {
  return client.select().from(rinOccasions).where(eq(rinOccasions.occasion, occasion)).get();
}

export function listOpenOccasions(client: DrizzleDb): OccasionItem[] {
  return client
    .select()
    .from(rinOccasions)
    .where(eq(rinOccasions.status, "open"))
    .orderBy(asc(rinOccasions.seq))
    .all()
    .map((row) => ({
      occasion: row.occasion as OccasionId,
      key: row.key,
      kind: row.kind,
      text: row.text,
      count: row.count,
      ...(row.decision === null ? {} : { decision: row.decision as Decision }),
      at: row.at,
    }));
}

export function openOccasionCount(client: DrizzleDb): number {
  return client.select({ total: count() }).from(rinOccasions).where(eq(rinOccasions.status, "open")).get()?.total ?? 0;
}

// ---- indexed queries: attention & ceiling -------------------------------------------------------------------

export function countSaidInWindow(client: DrizzleDb, at: number, windowMs: number): number {
  return (
    client
      .select({ total: count() })
      .from(rinAttentionSaid)
      .where(and(gt(rinAttentionSaid.at, at - windowMs), lte(rinAttentionSaid.at, at)))
      .get()?.total ?? 0
  );
}

export function getSaidWindowTimestamps(client: DrizzleDb, at: number, windowMs: number): number[] {
  return client
    .select({ at: rinAttentionSaid.at })
    .from(rinAttentionSaid)
    .where(and(gt(rinAttentionSaid.at, at - windowMs), lte(rinAttentionSaid.at, at)))
    .orderBy(asc(rinAttentionSaid.seq))
    .all()
    .map((row) => row.at);
}

export function getAttentionItem(client: DrizzleDb, item: ItemId) {
  return client.select().from(rinAttentionItems).where(eq(rinAttentionItems.item, item)).get();
}

export function findPendingAbout(client: DrizzleDb, subject: Subject): ItemId | undefined {
  const { kind, id } = subjectParts(subject);
  const row = client
    .select({ item: rinAttentionItems.item })
    .from(rinAttentionItems)
    .where(
      and(
        eq(rinAttentionItems.subjectKind, kind),
        eq(rinAttentionItems.subjectId, id),
        eq(rinAttentionItems.status, "held"),
      ),
    )
    .limit(1)
    .get();
  return row?.item as ItemId | undefined;
}

export function hasPresentedAbout(client: DrizzleDb, subject: Subject): boolean {
  const { kind, id } = subjectParts(subject);
  return (
    client
      .select({ item: rinAttentionItems.item })
      .from(rinAttentionItems)
      .where(
        and(
          eq(rinAttentionItems.subjectKind, kind),
          eq(rinAttentionItems.subjectId, id),
          eq(rinAttentionItems.presented, true),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

export interface HeldItemRow {
  readonly item: ItemId;
  readonly subject: Subject;
  readonly text: string;
  readonly rule?: RuleId;
  readonly seq: number;
  readonly occasionKey?: string;
  readonly occasionCount?: number;
}

export function listHeldItems(
  client: DrizzleDb,
  opts: { readonly until?: "contact" | "quiet-end"; readonly beforeSeq?: number } = {},
): HeldItemRow[] {
  const conditions = [eq(rinAttentionItems.status, "held")];
  if (opts.until !== undefined) conditions.push(eq(rinAttentionItems.until, opts.until));
  if (opts.beforeSeq !== undefined) conditions.push(sql`${rinAttentionItems.seq} < ${opts.beforeSeq}`);

  return client
    .select({
      item: rinAttentionItems.item,
      subjectKind: rinAttentionItems.subjectKind,
      subjectId: rinAttentionItems.subjectId,
      text: rinAttentionItems.text,
      rule: rinAttentionItems.rule,
      seq: rinAttentionItems.seq,
      occasionKey: rinOccasions.key,
      occasionCount: rinOccasions.count,
    })
    .from(rinAttentionItems)
    .leftJoin(
      rinOccasions,
      and(eq(rinAttentionItems.subjectKind, "occasion"), eq(rinOccasions.occasion, rinAttentionItems.subjectId)),
    )
    .where(and(...conditions))
    .orderBy(asc(rinAttentionItems.createdSeq))
    .all()
    .map((row) => ({
      item: row.item as ItemId,
      subject: subjectFromParts(row.subjectKind, row.subjectId),
      text: row.text,
      ...(row.rule === null ? {} : { rule: row.rule as RuleId }),
      seq: row.seq,
      ...(row.occasionKey === null ? {} : { occasionKey: row.occasionKey }),
      ...(row.occasionCount === null ? {} : { occasionCount: row.occasionCount }),
    }));
}

export function heldItemCount(client: DrizzleDb): number {
  return (
    client.select({ total: count() }).from(rinAttentionItems).where(eq(rinAttentionItems.status, "held")).get()?.total ?? 0
  );
}

function toAttentionItem(row: {
  item: string;
  subjectKind: string;
  subjectId: string;
  text: string;
  status: string;
  until: string | null;
  why: string | null;
  rule: string | null;
  at: number;
  occasionKind: string | null;
  occasionCount: number | null;
}): AttentionItem {
  return {
    item: row.item as ItemId,
    subject: subjectFromParts(row.subjectKind, row.subjectId),
    text: row.text,
    status: row.status as ItemStatus,
    ...(row.until === null ? {} : { until: row.until as "contact" | "quiet-end" }),
    ...(row.why === null ? {} : { why: row.why as HoldReason }),
    ...(row.occasionKind === null ? {} : { kind: row.occasionKind }),
    ...(row.occasionCount === null ? {} : { count: row.occasionCount }),
    ...(row.rule === null ? {} : { rule: row.rule as RuleId }),
    at: row.at,
  };
}

function attentionItemsQuery(client: DrizzleDb) {
  return client
    .select({
      item: rinAttentionItems.item,
      subjectKind: rinAttentionItems.subjectKind,
      subjectId: rinAttentionItems.subjectId,
      text: rinAttentionItems.text,
      status: rinAttentionItems.status,
      until: rinAttentionItems.until,
      why: rinAttentionItems.why,
      rule: rinAttentionItems.rule,
      at: rinAttentionItems.at,
      occasionKind: rinOccasions.kind,
      occasionCount: rinOccasions.count,
    })
    .from(rinAttentionItems)
    .leftJoin(
      rinOccasions,
      and(eq(rinAttentionItems.subjectKind, "occasion"), eq(rinOccasions.occasion, rinAttentionItems.subjectId)),
    );
}

export function listAttentionItems(client: DrizzleDb, status?: ItemStatus): AttentionItem[] {
  const base = attentionItemsQuery(client);
  const filtered = status === undefined ? base : base.where(eq(rinAttentionItems.status, status));
  return filtered.orderBy(desc(rinAttentionItems.at), desc(rinAttentionItems.seq)).all().map(toAttentionItem);
}

export function listHeldItemsForContext(client: DrizzleDb): AttentionItem[] {
  return attentionItemsQuery(client)
    .where(eq(rinAttentionItems.status, "held"))
    .orderBy(asc(rinAttentionItems.createdSeq))
    .all()
    .map(toAttentionItem);
}

export function listBroughtItemsDetail(
  client: DrizzleDb,
  itemIds: readonly ItemId[],
): Array<{ readonly item: ItemId; readonly subject: Subject; readonly text: string; readonly count?: number; readonly occasionKey?: string }> {
  if (itemIds.length === 0) return [];
  const rows = client
    .select({
      item: rinAttentionItems.item,
      subjectKind: rinAttentionItems.subjectKind,
      subjectId: rinAttentionItems.subjectId,
      text: rinAttentionItems.text,
      count: rinOccasions.count,
      occasionKey: rinOccasions.key,
    })
    .from(rinAttentionItems)
    .leftJoin(
      rinOccasions,
      and(eq(rinAttentionItems.subjectKind, "occasion"), eq(rinOccasions.occasion, rinAttentionItems.subjectId)),
    )
    .where(inArray(rinAttentionItems.item, [...itemIds]))
    .all();

  const byId = new Map(rows.map((row) => [row.item, row]));
  return itemIds.flatMap((id) => {
    const row = byId.get(id);
    if (row === undefined) return [];
    return [
      {
        item: row.item as ItemId,
        subject: subjectFromParts(row.subjectKind, row.subjectId),
        text: row.text,
        ...(row.count === null ? {} : { count: row.count }),
        ...(row.occasionKey === null ? {} : { occasionKey: row.occasionKey }),
      },
    ];
  });
}

export function listBriefingText(client: DrizzleDb): string {
  const attach = client
    .select({ session: rinPresence.session, seq: rinPresence.attachedSeq })
    .from(rinPresence)
    .where(eq(rinPresence.agent, RIN_AGENT))
    .orderBy(desc(rinPresence.attachedSeq))
    .limit(1)
    .get();

  const condition =
    attach === undefined
      ? eq(rinAttentionItems.status, "held")
      : or(
          eq(rinAttentionItems.status, "held"),
          and(eq(rinAttentionItems.status, "brought"), gt(rinAttentionItems.broughtSeq, attach.seq)),
        );

  const rows = client
    .select({
      text: rinAttentionItems.text,
      status: rinAttentionItems.status,
      broughtContactJson: rinAttentionItems.broughtContactJson,
      count: rinOccasions.count,
    })
    .from(rinAttentionItems)
    .leftJoin(
      rinOccasions,
      and(eq(rinAttentionItems.subjectKind, "occasion"), eq(rinOccasions.occasion, rinAttentionItems.subjectId)),
    )
    .where(condition)
    .orderBy(asc(rinAttentionItems.createdSeq))
    .all();

  const lines: string[] = [];
  for (const row of rows) {
    if (row.status === "brought") {
      if (attach === undefined || row.broughtContactJson === null) continue;
      const contact = JSON.parse(row.broughtContactJson) as Contact;
      if (contact.kind !== "attach" || contact.session !== attach.session) continue;
    }
    const countSuffix = row.count !== null && row.count > 1 ? ` (came up ${row.count} times)` : "";
    lines.push(`- ${row.text}${countSuffix}`);
  }
  return lines.join("\n");
}

// ---- indexed queries: presence ------------------------------------------------------------------------------

export function listWorkingNow(client: DrizzleDb): Working[] {
  return client
    .select({ session: rinPresence.session, cwd: rinPresence.cwd, agent: rinPresence.agent })
    .from(rinPresence)
    .where(eq(rinPresence.status, "active"))
    .orderBy(asc(rinPresence.attachedSeq))
    .all();
}

// ---- indexed queries: charter & corrections -----------------------------------------------------------------

function decodeRuleRow(row: typeof rinCharterRules.$inferSelect): Rule {
  return {
    rule: row.rule as RuleId,
    about: row.about,
    text: row.text,
    status: row.status as Rule["status"],
    corrections: JSON.parse(row.correctionsJson) as CorrectionId[],
    ...(row.byJson === null ? {} : { by: JSON.parse(row.byJson) as TurnAuthor }),
    ...(row.learningJson === null ? {} : { learning: JSON.parse(row.learningJson) as Rule["learning"] }),
    at: row.at,
  };
}

function decodeCorrectionRow(row: typeof rinCorrections.$inferSelect): Correction & { readonly recordId: string } {
  return {
    correction: row.correction as CorrectionId,
    about: row.about,
    what: row.what,
    by: JSON.parse(row.byJson) as TurnAuthor,
    at: row.at,
    seq: row.seq,
    recordId: row.recordId,
    ...(row.source === null ? {} : { source: row.source }),
    ...(row.noteJson === null ? {} : { note: JSON.parse(row.noteJson) as NoteChange }),
    ...(row.rule === null ? {} : { rule: row.rule as RuleId }),
  };
}

export function listRules(client: DrizzleDb, statuses?: readonly Rule["status"][]): Rule[] {
  const base = client.select().from(rinCharterRules);
  const filtered = statuses === undefined ? base : base.where(inArray(rinCharterRules.status, [...statuses]));
  return filtered.orderBy(asc(rinCharterRules.seq)).all().map(decodeRuleRow);
}

export function getRule(client: DrizzleDb, rule: RuleId): Rule | undefined {
  const row = client.select().from(rinCharterRules).where(eq(rinCharterRules.rule, rule)).get();
  return row === undefined ? undefined : decodeRuleRow(row);
}

export function findLearnedRule(client: DrizzleDb, about: Topic, preference: string): Rule | undefined {
  const row = client
    .select()
    .from(rinCharterRules)
    .where(
      and(
        eq(rinCharterRules.about, about),
        eq(rinCharterRules.status, "learned"),
        eq(rinCharterRules.learningPreference, preference),
      ),
    )
    .limit(1)
    .get();
  return row === undefined ? undefined : decodeRuleRow(row);
}

export function ruledRuleCount(client: DrizzleDb): number {
  return (
    client.select({ total: count() }).from(rinCharterRules).where(eq(rinCharterRules.status, "ruled")).get()?.total ?? 0
  );
}

export function listCorrections(client: DrizzleDb): Array<Correction & { readonly recordId: string }> {
  return client.select().from(rinCorrections).orderBy(asc(rinCorrections.seq)).all().map(decodeCorrectionRow);
}

export function getCorrection(
  client: DrizzleDb,
  correction: CorrectionId,
): (Correction & { readonly recordId: string }) | undefined {
  const row = client.select().from(rinCorrections).where(eq(rinCorrections.correction, correction)).get();
  return row === undefined ? undefined : decodeCorrectionRow(row);
}

export function listCorrectionsByIds(
  client: DrizzleDb,
  ids: readonly CorrectionId[],
): Array<Correction & { readonly recordId: string }> {
  if (ids.length === 0) return [];
  return client
    .select()
    .from(rinCorrections)
    .where(inArray(rinCorrections.correction, [...ids]))
    .orderBy(asc(rinCorrections.seq))
    .all()
    .map(decodeCorrectionRow);
}

export function findDueCorrections(client: DrizzleDb, about: Topic, threshold: number): CorrectionId[] | undefined {
  const pendingProposal = client
    .select({ rule: rinCharterRules.rule })
    .from(rinCharterRules)
    .where(and(eq(rinCharterRules.about, about), eq(rinCharterRules.status, "proposed")))
    .limit(1)
    .get();
  if (pendingProposal !== undefined) return undefined;

  const open = client
    .select({ correction: rinCorrections.correction })
    .from(rinCorrections)
    .where(and(eq(rinCorrections.about, about), isNull(rinCorrections.rule), eq(rinCorrections.asked, false)))
    .orderBy(asc(rinCorrections.seq))
    .all();

  return open.length >= threshold ? open.map((row) => row.correction as CorrectionId) : undefined;
}

// ---- indexed queries: self-edits ----------------------------------------------------------------------------

export function getSelfEdit(client: DrizzleDb, edit: string) {
  return client.select().from(rinSelfEdits).where(eq(rinSelfEdits.edit, edit)).get();
}

export function listSelfHistory(client: DrizzleDb, mode: SelfEditMode): ReturnType<typeof rinSelfHistory.output.parse> {
  const edits = client
    .select()
    .from(rinSelfEdits)
    .orderBy(desc(rinSelfEdits.seq))
    .all()
    .map((row) => ({
      edit: row.edit,
      plugin: row.plugin,
      module: row.module,
      hash: row.hash,
      why: row.why,
      mode: row.mode as "ask" | "free",
      at: row.at,
      status: row.status as ReturnType<typeof rinSelfHistory.output.parse>["edits"][number]["status"],
      ...(row.detail === null ? {} : { detail: row.detail }),
    }));

  const installed = client
    .select({ plugin: rinSelfInstalled.plugin, hash: rinSelfInstalled.hash, version: rinSelfInstalled.version })
    .from(rinSelfInstalled)
    .orderBy(asc(rinSelfInstalled.seq))
    .all();

  return { mode, edits, installed };
}

// ---- indexed queries: inbox & conversation ------------------------------------------------------------------

export function hasQueuedTurnForRin(client: DrizzleDb, turn: string): boolean {
  return client.select({ turn: rinInbox.turn }).from(rinInbox).where(eq(rinInbox.turn, turn)).limit(1).get() !== undefined;
}

export function listInboxTurns(client: DrizzleDb, opts: { readonly decided?: boolean; readonly limit: number }) {
  const wantDecided = opts.decided === true;
  return client
    .select()
    .from(rinInbox)
    .where(eq(rinInbox.decided, wantDecided))
    .orderBy(desc(rinInbox.seq))
    .limit(opts.limit)
    .all()
    .map((row) => ({
      turn: row.turn,
      kind: row.kind as "message" | "fact",
      from: JSON.parse(row.authorJson) as TurnAuthor,
      text: row.text,
      decided: row.decided,
    }));
}

export function listConversationMessages(
  client: DrizzleDb,
  conversation: string,
  limit: number,
): Array<{
  readonly id: string;
  readonly turn?: string;
  readonly from: "owner" | "rin";
  readonly text: string;
  readonly at: number;
  readonly delivery?: Delivery;
}> {
  const rows = client
    .select()
    .from(rinConversationMessages)
    .where(eq(rinConversationMessages.conversation, conversation))
    .orderBy(desc(rinConversationMessages.seq))
    .limit(limit)
    .all()
    .reverse();

  return rows.map((row) => ({
    id: row.id,
    turn: row.turn,
    from: row.sender as "owner" | "rin",
    text: row.text,
    at: row.at,
    ...(row.delivery === null ? {} : { delivery: row.delivery as Delivery }),
  }));
}
