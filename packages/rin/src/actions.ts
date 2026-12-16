/**
 * Pure browser-safe Zod schemas and typed action references of Rin.
 */

import { z } from "zod";

import { Address, actionRef } from "@niwa-labs/niwa/core";
import { RequestId } from "@niwa-labs/niwa/requests/records";

const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "an agent's name is lowercase letters, digits, '.', '_' or '-', at most 64");

const TurnAuthor = z.union([Address, z.object({ kind: z.literal("niwa"), by: z.string().min(1) }).strict()]);

const TurnId = z.string().regex(/^(msg|fact)-[0-9a-f]{6,16}$/);

/** An occasion: something that happened and may matter to the owner, kept as one while it holds. */
export const OccasionId = z.string().regex(/^occ-[0-9a-f]{10}$/);
export type OccasionId = z.output<typeof OccasionId>;

/** One thing Rin means to tell the owner: held for later, said, or brought up at a contact. */
export const ItemId = z.string().regex(/^att-[0-9a-f]{10}$/);
export type ItemId = z.output<typeof ItemId>;

/** What the owner did to a note of hers: changed its words, took it back, or erased it. */
export const NoteChange = z.object({ memory: z.string().min(1), note: z.string().min(1), change: z.enum(["corrected", "retracted", "erased"]) });
export type NoteChange = z.output<typeof NoteChange>;

/** One correction of the owner's. */
export const CorrectionId = z.string().regex(/^cor-[0-9a-f]{10}$/);
export type CorrectionId = z.output<typeof CorrectionId>;

/** One change of herself she asked the owner to approve. */
export const EditId = z.string().regex(/^edit-[0-9a-f]{10}$/);
export type EditId = z.output<typeof EditId>;

/** One rule of her charter, from the moment it is proposed. */
export const RuleId = z.string().regex(/^rule-[0-9a-f]{10}$/);
export type RuleId = z.output<typeof RuleId>;

/** Whether Rin may apply communication preferences she learns from the owner's feedback. */
export const CharterMode = z.enum(["ask", "auto"]);
export type CharterMode = z.output<typeof CharterMode>;

/** Communication choices with fixed meaning. None carries authority to act or insist. */
export const CommunicationPreference = z.enum([
  "concise", "more-context", "bullet-list", "plain-language", "no-humor", "action-first", "next-contact",
]);
export type CommunicationPreference = z.output<typeof CommunicationPreference>;

export const LearningBasis = z.enum(["explicit", "pattern"]);
export const CorrectionEvidence = z.object({ correction: CorrectionId, record: z.string().min(1), source: z.string().min(1) });

/**
 * What an occasion is known by: the same key while it holds is the same occasion (`ci:pr-101`, `task:t-7`).
 * Lowercase words, digits and `:./_-`.
 */
export const OccasionKey = z.string().regex(/^[a-z0-9][a-z0-9:./_-]{0,127}$/, "an occasion key is lowercase letters, digits and ':./_-', at most 128");

/** The kind of an occasion, as a person reads it in a list: `ci`, `task`, `agent`, `question`. */
export const OccasionKind = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "an occasion kind is one lowercase word, at most 32");

/** What a correction or a rule is about: a word or a dotted path (`attention.ci`, `tone`, `memory`). */
export const Topic = z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/, "a topic is lowercase letters, digits, '.' and '-', at most 64");
export type Topic = z.output<typeof Topic>;

/**
 * What Rin may decide about something that happened:
 *
 * - `silent` — nothing, and that is a decision;
 * - `note` — keep it, for herself;
 * - `next-contact` — tell him the next time he is in touch;
 * - `now` — tell him now;
 * - `insist` — raise again what she already told him, by a rule of her charter.
 */
export const Decision = z.enum(["silent", "note", "next-contact", "now", "insist"]);
export type Decision = z.output<typeof Decision>;

/** What a decision is about: an occasion of her attention, or a turn of her inbox (a task's outcome, a digest). */
export const Subject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("occasion"), occasion: OccasionId }),
  z.object({ kind: z.literal("turn"), turn: TurnId }),
]);
export type Subject = z.output<typeof Subject>;

/** Why something waits instead of being said. */
export const HoldReason = z.enum(["next-contact", "quiet-hours", "ceiling", "undelivered"]);
export type HoldReason = z.output<typeof HoldReason>;

/** How the owner came in touch: he wrote to her, or attached a session of his. */
export const Contact = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), message: z.string().min(1) }),
  z.object({ kind: z.literal("attach"), session: z.string().min(1) }),
]);
export type Contact = z.output<typeof Contact>;

export const Text = z.string().min(1).max(2000);

/**
 * Rin asked to install a plugin of her own group (rin/*): the module, and the hash of the file as it was when she asked.
 * The install is pinned to that hash, so what the owner approves is the file that is installed.
 */
export const SelfEditMode = z.enum(["off", "ask", "free"]);
export type SelfEditMode = z.output<typeof SelfEditMode>;
export const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const RinModule = z.string().regex(/^rin(?:\/[a-z][a-z0-9-]*)+$/);
export const EditProposal = z.object({ edit: EditId, plugin: RinModule, module: z.string().min(1), hash: Hash, why: Text, mode: z.enum(["ask", "free"]) });
export const EditOutcome = z.enum(["installed", "declined", "cancelled", "expired", "not-his", "failed", "unknown"]);

/** One rule of the charter as it is read. */
export const RuleLearning = z.object({
  preference: CommunicationPreference,
  basis: LearningBasis,
  evidenceCount: z.number().int().nonnegative().optional(),
  evidence: z.array(CorrectionEvidence).optional(),
});
export type RuleLearning = z.output<typeof RuleLearning>;

export const RuleItem = z.object({
  rule: RuleId,
  about: Topic,
  text: Text,
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  status: z.enum(["proposed", "ruled", "learned", "declined", "retired"]),
  correctionsCount: z.number().int().nonnegative().optional(),
  corrections: z.array(CorrectionId).optional(),
  by: TurnAuthor.optional(),
  learning: RuleLearning.optional(),
});
export type RuleItem = z.output<typeof RuleItem>;

/** One correction as it is read. */
export const CorrectionItem = z.object({
  correction: CorrectionId,
  about: Topic,
  what: Text,
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  by: TurnAuthor,
  at: z.number(),
  /** The rule that covers it, once one was proposed for it. */
  rule: RuleId.optional(),
});
export type CorrectionItem = z.output<typeof CorrectionItem>;

/** Where one thing she meant to tell him stands. */
export const ItemStatus = z.enum(["held", "sending", "unsure", "said", "brought", "dropped", "dismissed"]);
export type ItemStatus = z.output<typeof ItemStatus>;

/** Per-status counts of Rin's attention items. */
export const AttentionCounts = z.object({
  held: z.number().int().nonnegative(),
  sending: z.number().int().nonnegative(),
  unsure: z.number().int().nonnegative(),
  said: z.number().int().nonnegative(),
  brought: z.number().int().nonnegative(),
  dropped: z.number().int().nonnegative(),
  dismissed: z.number().int().nonnegative(),
});
export type AttentionCounts = z.output<typeof AttentionCounts>;

/** Per-status counts of Rin's charter rules. */
export const CharterStatusCounts = z.object({
  proposed: z.number().int().nonnegative(),
  ruled: z.number().int().nonnegative(),
  learned: z.number().int().nonnegative(),
  declined: z.number().int().nonnegative(),
  retired: z.number().int().nonnegative(),
});
export type CharterStatusCounts = z.output<typeof CharterStatusCounts>;

/** One thing she meant to tell him, as it is read. */
export const AttentionItem = z.object({
  item: ItemId,
  subject: Subject.optional(),
  text: Text,
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  status: ItemStatus,
  /** What it waits for, while it is held. */
  until: z.enum(["contact", "quiet-end"]).optional(),
  why: HoldReason.optional(),
  /** The kind of the occasion it is about, and how many times the occasion came up. */
  kind: OccasionKind.optional(),
  count: z.number().int().positive().optional(),
  rule: RuleId.optional(),
  at: z.number(),
});
export type AttentionItem = z.output<typeof AttentionItem>;

/** An occasion that holds, as it is read. */
export const OccasionItem = z.object({
  occasion: OccasionId,
  key: OccasionKey,
  kind: OccasionKind,
  text: Text,
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  count: z.number().int().positive(),
  decision: Decision.optional(),
  at: z.number(),
});
export type OccasionItem = z.output<typeof OccasionItem>;

const DetailLevel = z.enum(["summary", "full"]);
const CursorParam = z.string().min(1).max(2048);

export const rinNotice = actionRef("rin.notice", {
  description:
    "Report an event occasion by deduplication key to Rin's inbox, or pass ends=true to clear an active occasion.",
  input: z.object({
    key: OccasionKey.describe("Deduplication key for the ongoing occasion"),
    kind: OccasionKind.describe("Occasion category slug"),
    text: Text.describe("What happened and why it may matter to the owner"),
    ends: z.boolean().optional().describe("Pass true when the condition clears (drops held items)"),
  }),
  output: z.object({ occasion: OccasionId.optional(), status: z.enum(["opened", "repeated", "ended", "none"]) }),
});

export const rinAttend = actionRef("rin.attend", {
  description:
    "Record Rin's attention decision (silent, note, next-contact, now, insist) on an occasion or inbox turn, respecting quiet hours and rate ceiling.",
  input: z.object({
    subject: Subject.describe("Target ({kind:\"occasion\", occasion} or {kind:\"turn\", turn})"),
    decision: Decision.describe("Action (\"silent\", \"note\", \"next-contact\", \"now\", or \"insist\")"),
    text: Text.optional().describe("Message for the owner (required for next-contact, now, insist)"),
    rule: RuleId.optional().describe("Confirmed charter rule id (required for insist)"),
  }),
  output: z.object({
    decision: Decision,
    /** `sending`: it is on its way to him; if it cannot reach him, it is held for his next contact and she is told. */
    outcome: z.enum(["kept", "held", "sending"]),
    item: ItemId.optional(),
    why: HoldReason.optional(),
    /** When it is held until the end of his quiet hours: that moment. */
    until: z.number().optional(),
  }),
});

export const ContextSection = z.enum(["working", "charter", "occasions", "held"]);
export type ContextSection = z.output<typeof ContextSection>;

export const rinContext = actionRef("rin.context", {
  description:
    "Read Rin's pre-contact context: owner working sessions, quiet hours, rate ceiling, and top charter/occasion/held counts. Pass section for full pages.",
  input: z.object({
    section: ContextSection.optional().describe("Paginate \"working\", \"charter\", \"occasions\", or \"held\""),
    detail: DetailLevel.optional().describe("Include full rule evidence and item texts in section"),
    limit: z.number().int().min(1).max(100).optional().describe("Max items in selected section (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    at: z.number(),
    quiet: z.object({ now: z.boolean(), from: z.string(), to: z.string(), ends: z.number().optional() }),
    ceiling: z.object({ count: z.number().int(), windowMs: z.number().int(), left: z.number().int() }),
    counts: z.object({
      working: z.number().int().nonnegative(),
      charter: z.number().int().nonnegative(),
      occasions: z.number().int().nonnegative(),
      held: z.number().int().nonnegative(),
    }),
    section: ContextSection.optional(),
    working: z.array(z.object({ session: z.string(), cwd: z.string(), agent: AgentName })).optional(),
    charter: z.array(RuleItem).optional(),
    occasions: z.array(OccasionItem).optional(),
    held: z.array(AttentionItem).optional(),
    cursors: z
      .object({
        working: z.string().min(1).optional(),
        charter: z.string().min(1).optional(),
        occasions: z.string().min(1).optional(),
        held: z.string().min(1).optional(),
      })
      .optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const rinAttention = actionRef("rin.attention.list", {
  description:
    "List Rin's attention items toward the owner. Defaults to active held/sending items (limit 10); pass status, allStatuses, countsOnly, or section=\"occasions\".",
  input: z.object({
    status: ItemStatus.optional().describe("Filter by status (\"held\", \"sending\", \"unsure\", \"said\", \"brought\", \"dropped\", \"dismissed\")"),
    allStatuses: z.boolean().optional().describe("Include all historical statuses (conflicts with status)"),
    countsOnly: z.boolean().optional().describe("Return per-status counts without item payloads"),
    section: z.enum(["items", "occasions"]).optional().describe("Pass \"occasions\" to paginate active occasions separately"),
    detail: DetailLevel.optional().describe("Include full text, subject, rule, and until fields"),
    limit: z.number().int().min(1).max(100).optional().describe("Max items per page (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    counts: AttentionCounts.optional(),
    items: z.array(AttentionItem).optional(),
    occasions: z.array(OccasionItem).optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const rinDismiss = actionRef("rin.attention.dismiss", {
  description:
    "Dismiss an attention item held or sent by Rin and record a behavioral correction from it (owner only).",
  input: z.object({
    item: ItemId.describe("Attention item id (att-...) from rin.attention.list"),
    reason: z.string().min(1).optional().describe("Optional explanation of why it was unwanted"),
  }),
  output: z.object({ item: ItemId, correction: CorrectionId }),
});

export const rinCorrect = actionRef("rin.correct", {
  description:
    "Record a durable owner behavioral correction on a topic (citing source record id when written by Rin).",
  input: z.object({
    about: Topic.describe("Topic slug (e.g. \"attention.ci\", \"tone\", \"memory\")"),
    what: Text.describe("Self-contained one-sentence preference statement"),
    source: z.string().min(1).optional().describe("Journal record id holding the owner's words (required for Rin)"),
  }),
  output: z.object({ correction: CorrectionId }),
});

export const rinCharterPropose = actionRef("rin.charter.propose", {
  description:
    "Propose a charter rule on a topic (active immediately when proposed by owner, else awaiting owner confirmation).",
  input: z.object({
    about: Topic.describe("Topic slug the rule governs"),
    text: Text.describe("One-sentence behavioral rule"),
    corrections: z.array(CorrectionId).default([]).describe("Correction ids covered by this rule (default [])"),
  }),
  output: z.object({ rule: RuleId, status: z.enum(["proposed", "ruled"]) }),
});

export const rinCharterLearn = actionRef("rin.charter.learn", {
  description:
    "Apply a learned communication preference on a topic in auto charter mode from explicit owner words or recurring corrections.",
  input: z.object({
    about: Topic.describe("Topic slug (one active learned preference per topic)"),
    preference: CommunicationPreference.describe("Style (\"concise\", \"more-context\", \"bullet-list\", \"plain-language\", \"no-humor\", \"action-first\", \"next-contact\")"),
    basis: LearningBasis.describe("Evidence kind (\"explicit\" or \"pattern\")"),
    corrections: z.array(CorrectionId).min(1).describe("Supporting correction ids"),
  }),
  output: z.object({ rule: RuleId, status: z.literal("learned") }),
});

export const rinCharterRetire = actionRef("rin.charter.retire", {
  description: "Retire an active rule from Rin's charter (owner only).",
  input: z.object({
    rule: RuleId.describe("Charter rule id to retire"),
    reason: z.string().min(1).optional().describe("Optional retirement reason"),
  }),
  output: z.object({ rule: RuleId }),
});

export const rinCharter = actionRef("rin.charter", {
  description:
    "Read active confirmed and learned rules in Rin's charter with status counts. Pass status, section=\"corrections\", or detail for history and evidence.",
  input: z.object({
    status: z.enum(["proposed", "ruled", "learned", "declined", "retired"]).optional().describe("Filter rules (\"proposed\", \"ruled\", \"learned\", \"declined\", \"retired\")"),
    about: Topic.optional().describe("Filter rules or corrections by topic prefix"),
    section: z.enum(["rules", "corrections"]).optional().describe("Select \"rules\" (default) or \"corrections\""),
    rule: RuleId.optional().describe("Read one specific charter rule by id"),
    correction: CorrectionId.optional().describe("Read one specific correction by id"),
    detail: DetailLevel.optional().describe("Include full correction bodies and learning evidence"),
    limit: z.number().int().min(1).max(100).optional().describe("Max rows per page (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    rules: z.array(RuleItem).optional(),
    corrections: z.array(CorrectionItem).optional(),
    countsByStatus: CharterStatusCounts,
    correctionsCount: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const rinSelfInstall = actionRef("rin.self.install", {
  description:
    "Propose or install a dynamic rin/* plugin module according to the host's selfEdit approval policy.",
  input: z.object({
    plugin: z.string().min(1).describe("Target plugin name under rin/*"),
    module: z.string().min(1).describe("Absolute path to plugin module file"),
    why: Text.describe("Explanation of what the plugin changes and why"),
  }),
  output: z.object({ edit: EditId, hash: z.string() }),
});

/** The core action that installs a plugin from a file, as the handler that carries out an approved change calls it. */
export const pluginInstall = actionRef("plugin.install", {
  description: "Installs a plugin from a module file, or replaces the installed plugin of that name; the hash pins the file.",
  input: z.object({ plugin: z.string().min(1), module: z.string().min(1), hash: z.string().min(1).optional() }),
  output: z.object({ plugin: z.string(), version: z.string(), hash: z.string() }),
  target: (input) => input.plugin,
});

export const SelfEditEntry = EditProposal.extend({
  whyTruncated: z.literal(true).optional(),
  at: z.number(),
  status: z.union([EditOutcome, z.enum(["pending", "installing"])]),
  detail: z.string().optional(),
  detailTruncated: z.literal(true).optional(),
});
export type SelfEditEntry = z.output<typeof SelfEditEntry>;

export const InstalledRinPlugin = z.object({
  plugin: z.string(),
  hash: Hash,
  version: z.string(),
});
export type InstalledRinPlugin = z.output<typeof InstalledRinPlugin>;

export const rinSelfHistory = actionRef("rin.self.history", {
  description:
    "Read Rin's selfEdit mode, recent rin/* module edit proposals (default limit 10), and active installed hashes.",
  input: z.object({
    plugin: z.string().min(1).optional().describe("Filter edits and installed state by rin/* plugin name"),
    edit: EditId.optional().describe("Read one specific module edit proposal by id"),
    section: z.enum(["edits", "installed"]).optional().describe("Select \"edits\" (default) or \"installed\""),
    detail: DetailLevel.optional().describe("Include full why rationale, error detail, and 64-hex hashes"),
    limit: z.number().int().min(1).max(100).optional().describe("Max items per page (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    mode: SelfEditMode,
    edits: z.array(SelfEditEntry).optional(),
    installed: z.array(InstalledRinPlugin).optional(),
    installedCount: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const rinInbox = actionRef("rin.inbox", {
  description:
    "List turns in Rin's inbox, newest first. Defaults to undecided turns (limit 10); pass decided or cursor for history.",
  input: z.object({
    decided: z.boolean().optional().describe("False for pending turns (default), true for decided turns"),
    turn: TurnId.optional().describe("Read one specific inbox turn by id"),
    detail: DetailLevel.optional().describe("Include full turn text beyond 300-char preview"),
    limit: z.number().int().min(1).max(100).optional().describe("Max turns per page (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    decided: z.boolean().optional(),
    turns: z.array(
      z.object({
        turn: TurnId,
        kind: z.enum(["message", "fact"]),
        from: TurnAuthor,
        /** Preview up to 300 chars in summary mode; full text with detail="full" or exact turn. */
        text: z.string(),
        truncated: z.literal(true).optional(),
        totalChars: z.number().int().positive().optional(),
        decided: z.boolean().optional(),
      }),
    ),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** Where a message of the owner's to Rin stands: waiting in her inbox, in her session, or not delivered. */
export const Delivery = z.enum(["waiting", "delivered", "unsent", "possibly-sent"]);
export type Delivery = z.output<typeof Delivery>;

export const rinConversation = actionRef("rin.conversation", {
  description:
    "Read recent messages between the owner and Rin with delivery status. Defaults to last 10 previews; pass cursor or detail for full text.",
  input: z.object({
    conversation: z.string().min(1).optional().describe("Conversation key (default \"rin\")"),
    id: z.string().min(1).optional().describe("Read one specific message by id"),
    detail: DetailLevel.optional().describe("Include untruncated message text (or pass with id)"),
    limit: z.number().int().min(1).max(200).optional().describe("Max messages per page (default 10, max 200)"),
    cursor: CursorParam.optional().describe("Pagination cursor for older messages"),
  }),
  output: z.object({
    messages: z.array(
      z.object({
        id: z.string(),
        turn: TurnId.optional(),
        from: z.enum(["owner", "rin"]),
        text: z.string(),
        truncated: z.literal(true).optional(),
        totalChars: z.number().int().positive().optional(),
        at: z.number(),
        /** For what he wrote: where it stands. */
        delivery: Delivery.optional(),
      }),
    ),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export type ConversationMessage = z.output<typeof rinConversation.output>["messages"][number];

export const CaseId = z.string().regex(/^case-[0-9a-f]{10}$/);
export type CaseId = z.output<typeof CaseId>;

export const CaseSignal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("request-answered"), request: RequestId }),
  z.strictObject({ kind: z.literal("agent-replied"), agent: z.string().min(1), turn: TurnId }),
]);
export type CaseSignal = z.output<typeof CaseSignal>;

export const CaseTrack = z.strictObject({
  subject: z.string().trim().min(1).max(240).describe("Short matter identifier or title"),
  expected: z.string().trim().min(1).max(500).describe("What reply or outcome resolves the case"),
  due: z.number().int().nonnegative().max(8_640_000_000_000_000).describe("Follow-up deadline in epoch ms"),
  signal: CaseSignal.optional().describe("Auto-close trigger ({kind:\"request\", request} or {kind:\"turn\", agent, turn})"),
});
export const CaseKey = z.strictObject({ case: CaseId.describe("Case id from rin.case.list") });
export const CaseReason = z.string().trim().min(1).max(400);
export const CaseView = CaseTrack.extend({
  case: CaseId,
  hasSignal: z.literal(true).optional(),
});
export type CaseView = z.output<typeof CaseView>;

export const rinCaseTrack = actionRef("rin.case.track", {
  description:
    "Track an open matter until an epoch-ms deadline, closing automatically on an optional request/turn signal or alerting Rin when due.",
  input: CaseTrack,
  output: CaseKey,
});
export const rinCaseClose = actionRef("rin.case.close", {
  description: "Close a tracked Rin case quietly and drop any pending reminder.",
  input: CaseKey.extend({ reason: CaseReason.optional().describe("Optional closure reason") }),
  output: CaseKey,
});
export const rinCaseList = actionRef("rin.case.list", {
  description: "List open tracked Rin cases ordered by due deadline (default limit 10).",
  input: z.strictObject({
    dueBefore: z.number().int().nonnegative().max(8_640_000_000_000_000).optional().describe("Only cases due at or before epoch ms"),
    case: CaseId.optional().describe("Read one specific case by id"),
    detail: DetailLevel.optional().describe("Include full auto-close signal metadata"),
    limit: z.number().int().min(1).max(100).optional().describe("Max cases per page (default 10, max 100)"),
    cursor: CursorParam.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    cases: z.array(CaseView),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});
