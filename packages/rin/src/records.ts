/**
 * What Rin writes and the actions she serves: her attention (occasions, her decisions on them, what she holds for
 * the owner and what she says to him), the corrections she learns from, and her charter.
 *
 * Nothing here runs; the plugin (`plugin.ts`) serves the actions and folds the records.
 */

import { z } from "zod";

import { Address, actionRef, record } from "@niwa-labs/niwa/core";
import { PromptSectionInput, PromptSectionOutput, TurnAuthor, TurnId } from "@niwa-labs/niwa/agent/records";

import {
  AttentionCounts,
  AttentionItem,
  CharterMode,
  CharterStatusCounts,
  CommunicationPreference,
  Contact,
  ContextSection,
  CorrectionEvidence,
  CorrectionId,
  CorrectionItem,
  Decision,
  Delivery,
  EditId,
  EditOutcome,
  EditProposal,
  Hash,
  HoldReason,
  InstalledRinPlugin,
  ItemId,
  ItemStatus,
  LearningBasis,
  NoteChange,
  OccasionId,
  OccasionItem,
  OccasionKey,
  OccasionKind,
  RinModule,
  RuleId,
  RuleItem,
  RuleLearning,
  SelfEditEntry,
  SelfEditMode,
  Subject,
  Text,
  Topic,
  pluginInstall,
  rinAttend,
  rinAttention,
  rinCharter,
  rinCharterLearn,
  rinCharterPropose,
  rinCharterRetire,
  rinContext,
  rinConversation,
  rinCorrect,
  rinDismiss,
  rinInbox,
  rinNotice,
  rinSelfHistory,
  rinSelfInstall,
} from "./actions.ts";
export {
  AttentionCounts,
  AttentionItem,
  CharterMode,
  CharterStatusCounts,
  CommunicationPreference,
  Contact,
  ContextSection,
  CorrectionId,
  CorrectionItem,
  Decision,
  Delivery,
  EditId,
  HoldReason,
  InstalledRinPlugin,
  ItemId,
  ItemStatus,
  NoteChange,
  OccasionId,
  OccasionItem,
  OccasionKey,
  OccasionKind,
  RuleId,
  RuleItem,
  RuleLearning,
  SelfEditEntry,
  SelfEditMode,
  Subject,
  Topic,
  pluginInstall,
  rinAttend,
  rinAttention,
  rinCharter,
  rinCharterLearn,
  rinCharterPropose,
  rinCharterRetire,
  rinContext,
  rinConversation,
  rinCorrect,
  rinDismiss,
  rinInbox,
  rinNotice,
  rinSelfHistory,
  rinSelfInstall,
};

import {
  ContinuityBoard,
  ContinuityChange,
  ContinuityDetector,
  ContinuityFault,
  ContinuityFaultCode,
  ContinuityHealth,
  ContinuityLine,
  ContinuityRun,
  ContinuityRunState,
  ContinuitySignal,
  ContinuitySignalChangedEnvelope,
  ContinuitySignalState,
  ContinuityViewChangedEnvelope,
  ContinuityViewSection,
  ContinuityWs,
  ContinuityWsState,
  CONTINUITY_KEY_PREFIX,
  Now,
  NowIn,
  Personal,
  PersonalItem,
  RinFaultError,
  continuityOccasionKey,
  isContinuityKey,
  parseContinuityOccasionKey,
  rinNow,
  rinOverview,
} from "./now-contracts.ts";
export {
  ContinuityBoard,
  ContinuityChange,
  ContinuityDetector,
  ContinuityFault,
  ContinuityFaultCode,
  ContinuityHealth,
  ContinuityLine,
  ContinuityRun,
  ContinuityRunState,
  ContinuitySignal,
  ContinuitySignalChangedEnvelope,
  ContinuitySignalState,
  ContinuityViewChangedEnvelope,
  ContinuityViewSection,
  ContinuityWs,
  ContinuityWsState,
  CONTINUITY_KEY_PREFIX,
  Now,
  NowIn,
  Personal,
  PersonalItem,
  RinFaultError,
  continuityOccasionKey,
  isContinuityKey,
  parseContinuityOccasionKey,
  rinNow,
  rinOverview,
};

import { charterGuard, correctionStatus, editGuard, hasProposal, occasionGuard, ruleStatus } from "./admission.ts";

// ---- attention ------------------------------------------------------------------------------------------------

const OccasionRevision = z.object({ occasion: OccasionId, key: OccasionKey });
const Notice = z.object({ key: OccasionKey, notice: z.string() });
const ActiveOccasion = OccasionRevision.extend({ notice: z.string(), text: Text, from: TurnAuthor });

const openChanged = { code: "occasion-changed", reason: "The open occasion changed" };
/** Something happened that may matter to the owner: a new occasion. */
export const OccasionOpened = record(
  "rin.occasion.opened",
  ActiveOccasion.extend({ kind: OccasionKind }),
  occasionGuard(
    (state) => state.open === null ? undefined : openChanged,
    (state, data) => ({ ...state, open: data.occasion }),
  ),
);

/** The same thing happened again while its occasion holds. */
export const OccasionRepeated = record(
  "rin.occasion.repeated",
  ActiveOccasion,
  occasionGuard(
    (state, data) => state.open === data.occasion ? undefined : openChanged,
    (state) => state,
  ),
);

/** An occasion no longer holds. What waits about it is dropped. */
export const OccasionEnded = record(
  "rin.occasion.ended",
  ActiveOccasion.partial({ text: true }),
  occasionGuard(
    (state, data) => state.open === data.occasion ? undefined : openChanged,
    (state) => ({ ...state, open: null }),
  ),
);

/** An end notice reached an occasion key with no open occasion. */
export const OccasionIgnored = record(
  "rin.occasion.ignored",
  Notice,
  occasionGuard(
    (state) => state.open === null ? undefined : openChanged,
    (state) => state,
  ),
);

/** Claim delivery of the fact for this occasion before calling the agent. */
export const OccasionClaimed = record(
  "rin.occasion.claimed",
  OccasionRevision.extend({ text: z.string() }),
  occasionGuard(
    (state, data) => state.open !== data.occasion ? openChanged : state.notifications.has(data.occasion)
      ? { code: "occasion-already-claimed", reason: "Delivery of this occasion was already claimed" } : undefined,
    (state, data) => ({ ...state, notifications: new Map(state.notifications).set(data.occasion, "claimed") }),
  ),
);

export const OccasionNotified = record(
  "rin.occasion.notified",
  OccasionRevision,
  occasionGuard(
    (state, data) => state.notifications.get(data.occasion) === "claimed"
      ? undefined : { code: "occasion-unclaimed", reason: "There is no outstanding delivery claim for this occasion" },
    (state, data) => ({ ...state, notifications: new Map(state.notifications).set(data.occasion, "notified") }),
  ),
);

/** Rin decided what to do about something, with what she would tell him and the rule she insists by. */
export const AttentionDecided = record(
  "rin.attention.decided",
  z.object({ subject: Subject, decision: Decision, text: Text.optional(), rule: RuleId.optional() }),
);

/** Something she means to tell him waits: for the next contact, or for the end of his quiet hours. */
export const AttentionHeld = record(
  "rin.attention.held",
  z.object({
    item: ItemId,
    subject: Subject,
    text: Text,
    until: z.enum(["contact", "quiet-end"]),
    why: HoldReason,
    rule: RuleId.optional(),
  }),
);

/** She is telling him now: what counts against the safety ceiling, from the moment it was decided. */
export const AttentionSending = record(
  "rin.attention.sending",
  z.object({ item: ItemId, subject: Subject, text: Text, rule: RuleId.optional() }),
);

/** She tried to tell him now and cannot tell whether it reached him: it is not said again, and it does not wait. */
export const AttentionUnsure = record(
  "rin.attention.unsure",
  z.object({ item: ItemId, subject: Subject, text: Text, why: z.string().min(1), rule: RuleId.optional() }),
);

/** She told him, now, on a channel. */
export const AttentionSaid = record(
  "rin.attention.said",
  z.object({ item: ItemId, subject: Subject, text: Text, channel: z.string().min(1), rule: RuleId.optional() }),
);

/** What waited was brought to him when he came in touch. */
export const AttentionBrought = record("rin.attention.brought", z.object({ items: z.array(ItemId).min(1), contact: Contact }));

/** What waited was dropped: the occasion it was about no longer holds. */
export const AttentionDropped = record("rin.attention.dropped", z.object({ item: ItemId, occasion: OccasionId }));

/** The owner waved away something she told him or held for him. */
export const AttentionDismissed = record("rin.attention.dismissed", z.object({ item: ItemId, reason: z.string().min(1).optional() }));

// ---- corrections and the charter ------------------------------------------------------------------------------

/**
 * The owner corrected her: he said "not like that", changed or took back a note of hers, cancelled what she
 * decided or promised, turned down or left unanswered what she asked, or waved away what she told him.
 */
export const Corrected = record(
  "rin.corrected",
  z.object({
    correction: CorrectionId,
    about: Topic,
    what: Text,
    /** Who wrote the correction down: the owner himself, Rin from his words, or niwa from what he did. */
    by: TurnAuthor,
    /** The record of his that it rests on: his message, or the record of what he did. */
    source: z.string().min(1).optional(),
    /**
     * The note of her memory it is about, and what he did to it. The note's words are not copied here: they are
     * read from memory's records when the correction is shown, and not shown for a note erased since.
     */
    note: NoteChange.optional(),
  }),
  charterGuard(
    (state, data) => state.corrections.has(data.correction) ? { code: "correction-known", reason: "This correction already exists" } : undefined,
    (state, data) => ({ ...state, corrections: new Map(state.corrections).set(data.correction, "new") }),
  ),
);

/** Corrections about one thing repeat: Rin is asked whether a rule of her charter should cover them. */
export const CharterDue = record(
  "rin.charter.due",
  z.object({ about: Topic, corrections: z.array(CorrectionId).min(1), mode: CharterMode.optional() }),
  charterGuard(
    (state, data) => hasProposal(state) || data.corrections.some((id) => state.corrections.get(id) !== "new")
      ? { code: "corrections-changed", reason: "These corrections can no longer make a rule due" } : undefined,
    (state, data) => correctionStatus(state, data.corrections, "asked"),
  ),
);

/** A rule of the charter was proposed to the owner, with the corrections it covers. */
export const CharterProposed = record(
  "rin.charter.proposed",
  z.object({ rule: RuleId, about: Topic, text: Text, corrections: z.array(CorrectionId), by: TurnAuthor }),
  charterGuard(
    (state, data) => {
      if (state.rules.has(data.rule)) return { code: "rule-known", reason: "This rule already exists" };
      if (data.by.kind === "agent" && hasProposal(state)) return { code: "open-proposal", reason: `A rule about ${data.about} already waits for the owner's word` };
      if (data.corrections.some((id) => !state.corrections.has(id) || state.corrections.get(id) === "covered")) {
        return { code: "corrections-changed", reason: "Only uncovered corrections about this topic can be attached" };
      }
    },
    (state, data) => ({
      ...correctionStatus(state, data.corrections, "covered"),
      rules: new Map(state.rules).set(data.rule, "proposed"),
    }),
  ),
);

/** The owner confirmed a rule: it is part of the charter from now on. */
export const CharterRuled = record("rin.charter.ruled", z.object({ rule: RuleId, about: Topic, by: Address }), ruleStatus("ruled"));

/** Rin applied a communication preference supported by the owner's feedback. */
export const CharterLearned = record(
  "rin.charter.learned",
  z.object({
    rule: RuleId,
    about: Topic,
    preference: CommunicationPreference,
    basis: LearningBasis,
    evidence: z.array(CorrectionEvidence).min(1),
    by: z.object({ kind: z.literal("agent"), id: z.literal("rin") }),
  }),
  {
    providerOnly: "rin",
    ...charterGuard(
      (state, data) => {
        if (state.rules.has(data.rule)) return { code: "rule-known", reason: "This rule already exists" };
        if ([...state.rules.values()].includes("learned")) {
          return { code: "learned-exists", reason: `A learned preference about ${data.about} is already active` };
        }
        if (hasProposal(state)) return { code: "open-proposal", reason: `A rule about ${data.about} already waits for the owner's word` };
        if (data.evidence.some(({ source }) => state.learnedSources.has(source))) {
          return { code: "feedback-used", reason: "This owner feedback already supported a learned preference" };
        }
        if (data.evidence.some(({ correction }) => !state.corrections.has(correction) || state.corrections.get(correction) === "covered")) {
          return { code: "corrections-changed", reason: "Only uncovered corrections about this topic can support a preference" };
        }
      },
      (state, data) => ({
        ...correctionStatus(state, data.evidence.map(({ correction }) => correction), "covered"),
        learnedSources: new Set([...state.learnedSources, ...data.evidence.map(({ source }) => source)]),
        rules: new Map(state.rules).set(data.rule, "learned"),
      }),
    ),
  },
);

/** A proposed rule did not become part of the charter: the owner said no, the question was dropped, or something else than he answered it. */
export const CharterDeclined = record(
  "rin.charter.declined",
  z.object({ rule: RuleId, about: Topic, why: z.enum(["declined", "cancelled", "expired", "not-his"]) }),
  ruleStatus("declined"),
);

/** The owner took a rule out of the charter. */
export const CharterRetired = record("rin.charter.retired", z.object({ rule: RuleId, about: Topic, reason: z.string().min(1).optional() }), ruleStatus("retired"));

// ---- changing herself -----------------------------------------------------------------------------------------

/**
 * Rin asked to install a plugin of her own group: the module, and the hash of the file as it was when she asked.
 * The install is pinned to that hash, so what the owner approves is the file that is installed.
 */
export const SelfEditProposed = record(
  "rin.self-edit.proposed",
  EditProposal,
);

/** The approved installation now owns the right to try the effect for this plugin. */
export const SelfEditClaimed = record(
  "rin.self-edit.claimed",
  z.object({ plugin: z.string(), edit: EditId, hash: Hash }),
  editGuard(
    (current) => current === null ? undefined : { code: "edit-in-progress", reason: "An installation is already in progress" },
    (_current, data) => data.edit,
  ),
);

/** How a change of herself ended: installed, or why it was not. */
export const SelfEditSettled = record(
  "rin.self-edit.settled",
  z.object({ edit: EditId, plugin: z.string(), outcome: EditOutcome, detail: z.string().optional() }),
  editGuard(
    (current, data) => current === data.edit || (current === null && data.outcome !== "installed" && data.outcome !== "unknown")
      ? undefined : { code: "edit-unclaimed", reason: "This installation holds no claim" },
    (current, data) => current === data.edit ? null : current,
  ),
);

/** Metadata-only invalidation signal emitted whenever Rin's personal `rin.now` projection changes. */
export const RinNowChanged = record(
  "rin.now.changed",
  z.strictObject({ rev: z.int().positive() }),
  { providerOnly: "rin" },
);

/** The record types Rin declares. */
export const RIN_TYPES = [
  OccasionOpened,
  OccasionRepeated,
  OccasionEnded,
  OccasionIgnored,
  OccasionClaimed,
  OccasionNotified,
  AttentionDecided,
  AttentionHeld,
  AttentionSending,
  AttentionUnsure,
  AttentionSaid,
  AttentionBrought,
  AttentionDropped,
  AttentionDismissed,
  Corrected,
  CharterDue,
  CharterProposed,
  CharterRuled,
  CharterLearned,
  CharterDeclined,
  CharterRetired,
  SelfEditProposed,
  SelfEditClaimed,
  SelfEditSettled,
  RinNowChanged,
] as const;

// ---- actions --------------------------------------------------------------------------------------------------

const BriefingBudget = z.number().int().min(256).max(8_000).optional();
const ContinuationCursor = z.string().min(1).max(2048).optional();

export const rinBriefing = actionRef("rin.briefing", {
  description: "Build Rin's briefing section of held next-contact items and pending charter proposals.",
  input: z.object({
    agent: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/).describe("Agent name"),
    budget: BriefingBudget.describe("Max briefing budget in tokens (default 2000, max 8000)"),
    cursor: ContinuationCursor.describe("Continuation cursor when briefing exceeds budget"),
  }),
  output: z.object({
    text: z.string(),
    truncated: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const rinPromptCharter = actionRef("rin.prompt.charter", {
  description: "Render confirmed Rin charter rules for injection into her session system prompt.",
  input: PromptSectionInput.extend({
    agent: PromptSectionInput.shape.agent.describe("Agent name"),
    budget: BriefingBudget.describe("Max charter prompt budget in tokens (default 2000, max 8000)"),
    cursor: ContinuationCursor.describe("Continuation cursor when charter exceeds budget"),
  }),
  output: PromptSectionOutput.extend({
    truncated: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** The actions of Rin's attention and charter, for her hands. */
export const RIN_ACTIONS = [rinNotice, rinAttend, rinInbox, rinConversation, rinContext, rinAttention, rinCorrect, rinCharterPropose, rinCharterLearn, rinCharter, rinSelfInstall] as const;
