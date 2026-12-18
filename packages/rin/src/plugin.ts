import { Attention as InitiativeAttention } from "@niwa-labs/niwa-initiative/records";
import type { PersonalInitiative } from "./initiative.ts";
import { authorizedDevelopment, isDevelopmentKey } from "./development.ts";
import { installGenerationConsent } from "./generation-consent.ts";
/**
 * The Rin plugin: her definition, her attention, the corrections she learns from and her charter, on a host.
 *
 * Rin is an agent of the agents module (`agent:rin`); this plugin offers her definition and adds what makes her
 * Rin. Something that happened reaches her as an occasion (`rin.notice`, and the occasions she follows herself:
 * a stuck agent, a run she started that finished); she decides in her main session what to do about it
 * (`rin.attend`), and the plugin carries the decision out: it holds what waits for the owner's next contact or
 * for the end of his quiet hours, tells him now through the configured delivery action, and brings up
 * what waits when he writes to her or attaches a session.
 *
 * His corrections are written down (`rin.corrected`), whether he says them, she writes them from his words, or he
 * acts them out: changes a note of hers, cancels what she promised or decided, turns down or leaves unanswered
 * what she asked, waves away what she told him. Corrections about one thing that repeat ask her for a rule; the
 * rules she proposes require his yes. In auto mode she can also learn communication preferences from his feedback.
 *
 * What she does reaches nobody with the rights of whoever told her something: the plugin's handlers carry her
 * decisions out, and her own actions check that it is she, or the owner, who calls them.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CORE_TYPES,
  OptionIdSchema,
  RecordRefused,
  SUMMARY_DEFAULT_MAX_BYTES,
  SUMMARY_HARD_MAX_BYTES,
  ValidationError,
  action,
  actionName,
  actionRef,
  agent as agentAddress,
  callerOf,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  owner,
  packPageWithinBytes,
  previewText,
  record,
  recordId,
  sliceFieldUtf8,
} from "@niwa-labs/niwa/core";
import type { Address, Caller, HandlerContext, JournalReader, OperationId, Principal, RecordType, StoredRecord } from "@niwa-labs/niwa/core";
import { AGENT, plugin, trigger } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, DrizzleDb, Plugin, PluginApi } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { z } from "zod";
import { AGENT_BRIEFING, AGENT_PROMPT_SECTION, AgentAttached, AgentDetached, AgentTurnDelivered, AgentTurnFailed, AgentTurnQueued, AgentTurnReplied, TurnAuthor, agentNotify, agentReply, agentTell } from "@niwa-labs/niwa/agent/records";
import { CommitmentCancelled, CommitmentMade } from "@niwa-labs/niwa-commitments/records";
import { DecisionMade, DecisionRevoked } from "@niwa-labs/niwa-delegate/records";
import { NoteCorrected, NoteErased, NoteRetracted, NoteWritten, memoryConsolidate } from "@niwa-labs/niwa-memory/records";
import { Message as MessageEnvelope, MessageReceived, MessageSent } from "@niwa-labs/niwa/messages/records";
import type { Message } from "@niwa-labs/niwa/messages/records";
import { RequestAnswered, RequestCancelledRecord, RequestCreated, RequestExpiredRecord, question, requestAsk } from "@niwa-labs/niwa/requests/records";
import { TimerCreated, TimerFired, TimerRemoved, timer } from "@niwa-labs/niwa/timer";
import type { TimerFiredData } from "@niwa-labs/niwa/timer";
import { RunFinished, RunRequested } from "@niwa-labs/niwa/workflow/records";

import {
  DEFAULT_CEILING,
  DEFAULT_QUIET,
  inQuietHours,
  insistRefusal,
  quietEnds,
  repeatRefusal,
  routeOf,
  sayNow,
} from "./attention.ts";
import type { Ceiling, QuietHours } from "./attention.ts";
import { caseKey, installCases, isCaseKey } from "./cases.ts";
import { installContinuityAdapter, writeContinuityNoteIfUndecided } from "./continuity.ts";
import type { RinContinuityOptions } from "./continuity.ts";
import { installOptionalEventBridge, isOptionalEventKey } from "./events.ts";
import { DEFAULT_RULE_AFTER, charterText, correctionView, formatRule } from "./charter.ts";
import type { Correction } from "./charter.ts";
import { RIN_AGENT, rinDefinition } from "./character.ts";
import type { Core } from "./character.ts";
import { sessionNameOf } from "./presence.ts";
import { createRinSurface } from "./surface.ts";
import {
  RIN_MIGRATIONS,
  activeCharterRuleCount,
  claimSayAttempt,
  correctionsTotalCount,
  countAttentionItemsByStatus,
  countCharterRulesByStatus,
  countSaidInWindow,
  findCharterRuleByRequest,
  findDueCorrections,
  findLearnedRule,
  findNotice,
  findOpenOccasionByKey,
  findPendingAbout,
  findSelfEditByRequest,
  getAttentionItem,
  getConversationMessage,
  getCorrection,
  getInboxTurn,
  getOccasion,
  getRule,
  getSaidWindowTimestamps,
  getSelfEdit,
  hasPresentedAbout,
  hasQueuedTurnForRin,
  heldItemCount,
  insertOwnerConversationMessage,
  insertRinConversationReply,
  listAttentionItemsPage,
  listBriefingLines,
  listBroughtItemsDetail,
  listConversationMessagesPage,
  listCorrectionsByIds,
  listCorrectionsPage,
  listHeldItems,
  listInboxTurnsPage,
  listInstalledRinPlugins,
  listOpenOccasionsPage,
  listRules,
  listRulesPage,
  listSelfEditsPage,
  listWorkingNow,
  listWorkingNowPage,
  markCorrectionsAsked,
  markPresenceActivity,
  markPresenceClosed,
  openOccasionCount,
  ruledRuleCount,
  setCharterRuleRequest,
  setSelfEditRequest,
  updateCharterRuleStatus,
  updateConversationDelivery,
  upsertInboxTurn,
  upsertPresenceAttached,
  workingNowCount,
  writeAttentionBrought,
  writeAttentionDecision,
  writeAttentionDismissed,
  writeAttentionDropped,
  writeAttentionHeld,
  writeAttentionSaid,
  writeAttentionSending,
  writeAttentionUnsure,
  writeCharterLearned,
  writeCharterProposed,
  writeCorrection,
  writeOccasionClaimed,
  writeOccasionEnded,
  writeOccasionIgnored,
  writeOccasionNotified,
  writeOccasionOpened,
  writeOccasionRepeated,
  writeSelfEditClaimed,
  writeSelfEditProposed,
  writeSelfEditSettled,
} from "./db.ts";
import type { AttentionItemRow, ConversationMessageRow, InboxTurnRow, OccasionRow } from "./db.ts";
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
  CharterMode,
  CharterProposed,
  CharterRetired,
  CharterRuled,
  Corrected,
  OccasionClaimed,
  OccasionEnded,
  OccasionIgnored,
  OccasionNotified,
  OccasionId,
  OccasionOpened,
  OccasionRepeated,
  RIN_TYPES,
  SelfEditClaimed,
  SelfEditMode,
  SelfEditProposed,
  SelfEditSettled,
  isContinuityKey,
  pluginInstall,
  rinAttend,
  rinAttention,
  rinBriefing,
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
  rinPromptCharter,
  rinSelfHistory,
  rinSelfInstall,
} from "./records.ts";
import type { AttentionItem, Contact, ItemId, NoteChange, OccasionItem, RuleId, SelfEditEntry, Subject, Topic } from "./records.ts";

/** What the Rin plugin is made with. */
export interface RinOptions {
  readonly initiative?: PersonalInitiative;
  /**
   * The address a caller speaks as: the binding the composition gives the messages module, so a session of Rin
   * speaks as `agent:rin` and the owner's client as the owner.
   */
  readonly bind: CallerBinding;
  /** The harness installation her sessions run on, or the role the composition maps to one: exactly one. */
  readonly harness?: string;
  readonly role?: string;
  /** Whether Rin can apply communication preferences from feedback. Default: ask. */
  readonly charterMode?: CharterMode;
  /** Policy for module installs proposed by Rin. Default: off. */
  readonly selfEdit?: SelfEditMode;
  /** The core of her character; the one of this package unless the owner gives his own. */
  readonly core?: Core;
  /** The owner's quiet hours, local time. Default 23:00 to 08:00. */
  readonly quietHours?: QuietHours;
  /** The safety ceiling on what she says now. Default: twelve in any 24 hours. */
  readonly ceiling?: Ceiling;
  /** Enable Telegram delivery and require telegram.send at host startup. */
  readonly telegram?: boolean;
  /** Action for proactive messages, given `{ text }`. Uses Telegram when enabled. */
  readonly say?: string;
  /** How many corrections about one thing, not covered by a rule, ask her for one. Default: two. */
  readonly ruleAfter?: number;
  /** Optional Continuity consumer adapter settings (proactiveDelivery defaults to "next-contact"; overviewTimeoutMs defaults to 200). */
  readonly continuity?: RinContinuityOptions;
}

/** A refusal of Rin's: a caller that is neither she nor the owner, or a decision that does not hold. */
export class RinRefusal extends Error {
  override name = "RinRefusal";
  constructor(
    readonly code: "not-rin" | "not-owner" | "unknown" | "no-text" | "already-said" | "insist" | "open-proposal" | "not-his-words" | "charter-ask" | "charter-evidence" | "self-edit-off" | "not-her-group" | "unreachable",
    message: string,
  ) {
    super(message);
  }
}

/** An id of a kind, cut from what makes it unique, so a repeat makes the same id. */
function idOf<P extends string>(prefix: P, seed: string): `${P}-${string}` {
  return `${prefix}-${createHash("sha256").update(seed).digest("hex").slice(0, 10)}`;
}

/** The first line of a text, cut to fit a line of a list. */
function firstLine(text: string, max = 160): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

const REMINDER_TEXT_MAX = 2000;

const ReminderPayload = z.object({
  kind: z.literal("rin.reminder"),
  text: z.string().trim().min(1),
});

/** Recurring-safe, sanitized occasion key for a fired reminder timer. */
function reminderOccasionKey(timerName: string, due: number): string {
  const safe = timerName.toLowerCase().replace(/[^a-z0-9:./_-]+/g, "-").replace(/^-+|-+$/g, "") || "timer";
  const suffix = `:${String(Math.trunc(due))}`;
  const maxLen = 128 - "timer:".length - suffix.length;
  return `timer:${safe.slice(0, Math.max(1, maxLen))}${suffix}`;
}

/** Slice a UTF-16 string without splitting a surrogate pair. */
function sliceCodeUnits(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Format a reminder occasion text within the 2000-char Text limit, with an honest truncation note if clipped. */
function formatReminderText(timerName: string, body: string): string {
  const prefix = `Scheduled reminder (timer ${timerName}): `;
  const full = `${prefix}${body}`;
  if (full.length <= REMINDER_TEXT_MAX) return full;
  const note = `… [truncated; full payload in timer.get("${timerName}")]`;
  const budget = REMINDER_TEXT_MAX - prefix.length - note.length;
  if (budget > 0) {
    return `${prefix}${sliceCodeUnits(body, budget).trimEnd()}${note}`;
  }
  const shortNote = "… [truncated; full payload in timer.get]";
  return `${sliceCodeUnits(full, REMINDER_TEXT_MAX - shortNote.length).trimEnd()}${shortNote}`;
}

/** The choices of a question to the owner that only his yes settles. */
const CONFIRM = OptionIdSchema.parse("confirm");
const DECLINE = OptionIdSchema.parse("decline");
function confirmQuestion(name: string, title: string) {
  return question(name, {
    kind: "choice",
    title,
    options: [
      { id: CONFIRM, label: "confirm", flavor: "plain" },
      { id: DECLINE, label: "decline", flavor: "plain" },
    ],
  });
}
/** The question that puts a rule of the charter to the owner. */
const ruleQuestion = (text: string, about: string) => confirmQuestion("rin.charter.confirm", `Rin proposes a rule for her charter (${about}): ${text}`);

/** How a question that only the owner's yes settles ended. */
type Verdict = "confirmed" | "declined" | "cancelled" | "expired";

/** Derive a confirmation verdict from a terminal request event. */
function verdictOf(event: { readonly type: string; readonly data: unknown }): Verdict {
  if (event.type === RequestCancelledRecord.name) return "cancelled";
  if (event.type === RequestExpiredRecord.name) return "expired";
  const answered = RequestAnswered.schema.parse(event.data);
  return "ids" in answered.answer && answered.answer.ids[0] === CONFIRM ? "confirmed" : "declined";
}

/** A message the owner wrote to Rin: a contact, and his own words. */
const ToRin = { "to.kind": "agent", "to.id": RIN_AGENT, "from.kind": "owner" } as const;
const OwnerWroteToRin = trigger(MessageSent, { name: "message.sent:owner-to-rin", filter: ToRin });
const OwnerWroteInToRin = trigger(MessageReceived, { name: "message.received:owner-to-rin", filter: ToRin });

/** The Rin plugin. Install it after the agents module, which serves her, and with the plugins whose records she follows. */
export function rinPlugin(options: RinOptions): Plugin {
  const selfEdit = SelfEditMode.parse(options.selfEdit ?? "off");
  const charterMode = CharterMode.parse(options.charterMode ?? "ask");
  const definition = rinDefinition({
    initiative: options.initiative,
    ...(options.harness === undefined ? {} : { harness: options.harness }),
    ...(options.role === undefined ? {} : { role: options.role }),
    selfEdit,
    charterMode,
    ...(options.core === undefined ? {} : { core: options.core }),
  });
  const quiet = options.quietHours ?? DEFAULT_QUIET;
  const ceiling = options.ceiling ?? DEFAULT_CEILING;
  const sendAction = options.say ?? (options.telegram ? "telegram.send" : undefined);
  const say = sendAction === undefined ? undefined : actionName(sendAction);
  const ruleAfter = options.ruleAfter ?? DEFAULT_RULE_AFTER;
  const bind = options.bind;
  const quietEnd = timer.daily(quiet.to, { id: "rin-quiet-end", description: "The end of the owner's quiet hours" });

  return plugin("rin", (api: PluginApi) => {
    api.db.migrate(RIN_MIGRATIONS);
    api.declare(...RIN_TYPES);
    api.needs({
      actions: [
        agentNotify, agentTell, agentReply, requestAsk, memoryConsolidate,
        ...(say === undefined ? [] : [say]),
        ...(options.telegram ? ["telegram.send"] : []),
        ...(selfEdit === "off" ? [] : [pluginInstall]),
      ],
      types: [AgentTurnReplied],
    });
    api.offer(AGENT, definition);
    api.offer(AGENT_BRIEFING, { title: "What Rin holds for you", action: rinBriefing.name });
    // Her charter is read when each session starts.
    api.offer(AGENT_PROMPT_SECTION, { id: "charter", agent: RIN_AGENT, action: rinPromptCharter.name });
    const journal = (): JournalReader | undefined => api.journal?.();

    const surface = createRinSurface({
      getDb: () => (api.db.open ? api.db.client : undefined),
      getJournal: journal,
      quiet,
      ceiling,
      uiEntry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    });
    for (const source of surface.allSources) api.offer(SURFACE_SOURCE, source);
    for (const slice of surface.allSlices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);

    const requireHandler = (caller: Caller): void => {
      if (caller.kind !== "handler" || !String(caller.handler).startsWith("rin/")) {
        throw new RinRefusal("not-rin", "only Rin handlers perform internal transitions");
      }
    };

    const rinInternalNotice = actionRef("rin.internal.notice", {
      description: "Internal handler action to write a notice atomically.",
      internal: true,
      input: z.object({
        key: z.string(),
        kind: z.string(),
        text: z.string(),
        ends: z.boolean().optional(),
        from: TurnAuthor,
        seed: z.string(),
      }),
      output: z.object({
        occasion: OccasionId.optional(),
        status: z.enum(["opened", "repeated", "ended", "none"]),
        duplicate: z.boolean().optional(),
      }),
    });

    const rinInternalOccasion = actionRef("rin.internal.occasion", {
      description: "Internal handler action to claim or finalize an occasion notification.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("claimed"), data: OccasionClaimed.schema }),
        z.object({ kind: z.literal("notified"), data: OccasionNotified.schema }),
      ]),
      output: z.object({ refused: z.object({ code: z.string(), reason: z.string() }).optional() }),
    });

    const rinInternalAttention = actionRef("rin.internal.attention", {
      description: "Internal handler action to update attention delivery state atomically.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("sending"), data: AttentionSending.schema }),
        z.object({ kind: z.literal("held"), data: AttentionHeld.schema }),
        z.object({ kind: z.literal("said"), data: AttentionSaid.schema }),
        z.object({ kind: z.literal("unsure"), data: AttentionUnsure.schema }),
        z.object({ kind: z.literal("dropped"), data: AttentionDropped.schema }),
        z.object({ kind: z.literal("brought"), data: AttentionBrought.schema }),
        z.object({ kind: z.literal("note"), occasion: OccasionId }),
      ]),
      output: z.void(),
    });

    const rinInternalCorrect = actionRef("rin.internal.correct", {
      description: "Internal handler action to record a correction atomically.",
      internal: true,
      input: Corrected.schema,
      output: z.void(),
    });

    const rinInternalCharter = actionRef("rin.internal.charter", {
      description: "Internal handler action to update charter state atomically.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("due"), data: CharterDue.schema }),
        z.object({ kind: z.literal("ruled"), data: CharterRuled.schema }),
        z.object({ kind: z.literal("declined"), data: CharterDeclined.schema }),
      ]),
      output: z.object({ refused: z.object({ code: z.string(), reason: z.string() }).optional() }),
    });

    const rinInternalSelf = actionRef("rin.internal.self", {
      description: "Internal handler action to update self-edit state atomically.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("claimed"), data: SelfEditClaimed.schema }),
        z.object({ kind: z.literal("settled"), data: SelfEditSettled.schema }),
      ]),
      output: z.object({ applied: z.boolean() }),
    });

    api.action(
      action(rinInternalOccasion, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          return ctx.db.transaction((tx) => {
            try {
              if (input.kind === "claimed") {
                tx.emit(OccasionClaimed, input.data);
                writeOccasionClaimed(tx.client, input.data.occasion, input.data.text);
              } else {
                tx.emit(OccasionNotified, input.data);
                writeOccasionNotified(tx.client, input.data.occasion);
              }
              return {};
            } catch (error) {
              if (error instanceof RecordRefused) return { refused: { code: error.code, reason: error.reason } };
              throw error;
            }
          });
        },
      }),
    );

    api.action(
      action(rinInternalAttention, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          ctx.db.transaction((tx) => {
            switch (input.kind) {
              case "sending":
                writeAttentionSending(tx.client, input.data, tx.emit(AttentionSending, input.data));
                break;
              case "held":
                writeAttentionHeld(tx.client, input.data, tx.emit(AttentionHeld, input.data));
                break;
              case "said":
                writeAttentionSaid(tx.client, input.data, tx.emit(AttentionSaid, input.data));
                break;
              case "unsure":
                writeAttentionUnsure(tx.client, input.data, tx.emit(AttentionUnsure, input.data));
                break;
              case "dropped":
                tx.emit(AttentionDropped, input.data);
                writeAttentionDropped(tx.client, input.data.item);
                break;
              case "brought":
                writeAttentionBrought(tx.client, input.data, tx.emit(AttentionBrought, input.data).seq);
                break;
              case "note":
                writeContinuityNoteIfUndecided(tx, input.occasion);
                break;
            }
          });
        },
      }),
    );

    api.action(
      action(rinInternalCorrect, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          ctx.db.transaction((tx) => {
            const rec = tx.emit(Corrected, input);
            writeCorrection(tx.client, input, { recordId: String(rec.id), at: rec.at, seq: rec.seq });
          });
        },
      }),
    );

    api.action(
      action(rinInternalCharter, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          return ctx.db.transaction((tx) => {
            try {
              if (input.kind === "due") {
                tx.emit(CharterDue, input.data);
                markCorrectionsAsked(tx.client, input.data.about, input.data.corrections);
              } else if (input.kind === "ruled") {
                tx.emit(CharterRuled, input.data);
                updateCharterRuleStatus(tx.client, input.data.rule, "ruled");
              } else {
                tx.emit(CharterDeclined, input.data);
                updateCharterRuleStatus(tx.client, input.data.rule, "declined");
              }
              return {};
            } catch (error) {
              if (error instanceof RecordRefused) return { refused: { code: error.code, reason: error.reason } };
              throw error;
            }
          });
        },
      }),
    );

    api.action(
      action(rinInternalSelf, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          return ctx.db.transaction((tx) => {
            if (input.kind === "claimed") {
              const applied = writeSelfEditClaimed(tx.client, input.data.edit);
              if (!applied) return { applied: false };
              tx.emit(SelfEditClaimed, input.data);
              return { applied: true };
            }
            const applied = writeSelfEditSettled(tx.client, input.data.edit, input.data.outcome, input.data.detail);
            if (!applied) return { applied: false };
            tx.emit(SelfEditSettled, input.data);
            return { applied: true };
          });
        },
      }),
    );

    // Durable external event projections.
    api.on(AgentTurnQueued, { id: "inbox-turn", filter: { agent: RIN_AGENT } }, async (data, _step, stored) => {
      api.db.transaction((tx) => {
        upsertInboxTurn(tx.client, data, stored);
      });
    });

    api.on(AgentDetached, { id: "presence-detached" }, async (data) => {
      api.db.transaction((tx) => {
        markPresenceClosed(tx.client, data.session);
      });
    });

    for (const [typeName, apply] of [
      ["history.session.paused", (client: DrizzleDb, data: unknown) => markPresenceActivity(client, (data as { session?: unknown } | undefined)?.session, true)],
      [
        "history.session.ended",
        (client: DrizzleDb, data: unknown) => {
          const name = sessionNameOf((data as { session?: unknown } | undefined)?.session);
          if (name !== undefined) markPresenceClosed(client, name);
        },
      ],
      ["history.session.seen", (client: DrizzleDb, data: unknown) => markPresenceActivity(client, (data as { session?: unknown } | undefined)?.session, false)],
      ["session.progress", (client: DrizzleDb, data: unknown) => markPresenceActivity(client, (data as { session?: unknown } | undefined)?.session, false)],
    ] as const) {
      const recType = api.recordType(typeName) ?? record(typeName, z.unknown());
      api.on(recType, { id: `presence-${typeName}` }, async (data) => {
        api.db.transaction((tx) => {
          apply(tx.client, data);
        });
      });
    }

    api.on(MessageSent, { id: "conversation-sent", filter: ToRin, requires: [MessageSent] }, async (data, _step, stored) => {
      api.db.transaction((tx) => {
        insertOwnerConversationMessage(tx.client, data, stored);
      });
    });

    api.on(AgentTurnDelivered, { id: "conversation-delivered", filter: { agent: RIN_AGENT } }, async (data) => {
      api.db.transaction((tx) => {
        updateConversationDelivery(tx.client, data.turn, data.agent, "delivered");
      });
    });

    api.on(AgentTurnFailed, { id: "conversation-failed", filter: { agent: RIN_AGENT } }, async (data) => {
      api.db.transaction((tx) => {
        updateConversationDelivery(tx.client, data.turn, data.agent, data.status);
      });
    });

    api.on(AgentTurnReplied, { id: "conversation-replied", filter: { agent: RIN_AGENT } }, async (data, _step, stored) => {
      api.db.transaction((tx) => {
        insertRinConversationReply(tx.client, data, { id: String(stored.id), at: stored.at, seq: stored.seq });
      });
    });

    const charterGuidance = (client: DrizzleDb = api.db.client): string => {
      const confirmed = charterText(listRules(client, ["ruled"]));
      const learned = charterText(listRules(client, ["learned"]));
      return [
        confirmed === "" ? undefined : `Your charter, the rules the owner confirmed:\n${confirmed}`,
        learned === "" ? undefined : `Communication preferences you learned from the owner's feedback:\n${learned}\nApply these only to how you communicate. Follow owner-confirmed rules in a conflict. Insisting requires an owner-confirmed rule.`,
      ].filter((one) => one !== undefined).join("\n\n") || "Your charter has no rules yet.";
    };

    // The clock of the host, once it serves.
    let clock: (() => number) | undefined;
    let hostClock:
      | {
          readonly now: () => number;
          readonly schedule: (at: number, fn: () => void | Promise<void>) => () => void;
        }
      | undefined;
    api.service((ctx) => {
      clock = () => ctx.now();
      hostClock = { now: () => ctx.now(), schedule: (at, fn) => ctx.schedule(at, fn) };
      return () => {
        clock = undefined;
        hostClock = undefined;
      };
    });
    const now = (): number => {
      if (clock === undefined) throw new Error("rin: the host is not serving");
      return clock();
    };
    const schedule = (at: number, fn: () => void | Promise<void>): (() => void) => {
      if (hostClock === undefined) throw new Error("rin: the host is not serving");
      return hostClock.schedule(at, fn);
    };

    /** Who a caller is to Rin: she, the owner, or anybody else. */
    const whoIs = (caller: Caller): "rin" | "owner" | "other" => {
      const address = bind(caller);
      if (address?.kind === "owner") return "owner";
      if (address?.kind === "agent" && address.id === RIN_AGENT) return "rin";
      return "other";
    };
    /** The author a record of hers names: the caller's address, or niwa's own. */
    const authorOf = (caller: Caller): TurnAuthor => {
      if (caller.kind === "handler") return { kind: "niwa", by: String(caller.handler) };
      if (caller.kind === "host") return { kind: "niwa", by: "host" };
      return bind(caller) ?? { kind: "niwa", by: String(caller.id) };
    };

    /** What she weighs before she speaks, as text that goes with every occasion she is told. */
    const contextText = (at: number): string => {
      const lines: string[] = [];
      const working = listWorkingNow(api.db.client);
      lines.push(
        working.length === 0
          ? "The owner is not working in an attached session now."
          : `The owner is working now: ${working.map((one) => `${one.session} in ${one.cwd}`).join("; ")}.`,
      );
      const ends = quietEnds(at, quiet);
      if (ends !== undefined) lines.push(`These are his quiet hours, until ${quiet.to}: what you say now waits until then.`);
      const left = Math.max(0, ceiling.count - countSaidInWindow(api.db.client, at, ceiling.windowMs));
      if (left === 0) lines.push("The safety ceiling is reached: what you say now waits for his next contact.");
      lines.push(charterGuidance());
      return lines.join("\n");
    };

    // Serialize attention routing for the shared ceiling and for items brought at owner contact.
    // Occasion and charter transitions are admitted by the journal.
    let tail: Promise<unknown> = Promise.resolve();
    const serially = <T>(work: () => Promise<T>): Promise<T> => {
      const run = tail.then(work, work);
      tail = run.catch(() => undefined);
      return run;
    };

    if (options.initiative?.generation)
      installGenerationConsent(api, options.initiative.owner, !!options.initiative.generation.approve, whoIs, serially);

    // ---- occasions -----------------------------------------------------------------------------------------

    /** Decide the occasion transition for a notice without duplicating action vs handler logic. */
    const planNotice = (
      client: DrizzleDb,
      input: { key: string; kind: string; text: string; ends?: boolean },
      from: TurnAuthor,
      seed: string,
    ): {
      result: { occasion?: OccasionId; status: "opened" | "repeated" | "ended" | "none"; duplicate?: boolean };
      write?: (emit: <R>(type: RecordType<R>, data: R, key: string) => StoredRecord, target: DrizzleDb) => void;
    } => {
      const existing = findNotice(client, seed);
      if (existing !== undefined) {
        return {
          result: {
            status: existing.status,
            ...(existing.occasion === undefined ? {} : { occasion: existing.occasion }),
            duplicate: true,
          },
        };
      }
      const openOccasion = findOpenOccasionByKey(client, input.key);
      const data = { key: input.key, notice: seed, text: input.text, from };
      if (input.ends === true) {
        if (openOccasion === undefined) {
          const ignored = { key: input.key, notice: seed };
          return {
            result: { status: "none" },
            write: (emit, target) => writeOccasionIgnored(target, ignored, emit(OccasionIgnored, ignored, "ignore")),
          };
        }
        const ended = { ...data, occasion: openOccasion.occasion };
        const key = `end-${openOccasion.occasion}`;
        return {
          result: { occasion: openOccasion.occasion, status: "ended" },
          write: (emit, target) => writeOccasionEnded(target, ended, emit(OccasionEnded, ended, key)),
        };
      }
      if (openOccasion !== undefined) {
        const repeated = { ...data, occasion: openOccasion.occasion };
        const key = `repeat-${openOccasion.occasion}`;
        return {
          result: { occasion: openOccasion.occasion, status: "repeated" },
          write: (emit, target) => writeOccasionRepeated(target, repeated, emit(OccasionRepeated, repeated, key)),
        };
      }
      const occasion = idOf("occ", seed);
      const opened = { ...data, occasion, kind: input.kind };
      const key = `open-${occasion}`;
      return {
        result: { occasion, status: "opened" },
        write: (emit, target) => writeOccasionOpened(target, opened, emit(OccasionOpened, opened, key)),
      };
    };

    api.action(
      action(rinInternalNotice, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          requireHandler(ctx.caller);
          return ctx.db.transaction((tx) => {
            const planned = planNotice(tx.client, input, input.from, input.seed);
            planned.write?.((type, data) => tx.emit(type, data), tx.client);
            return planned.result;
          });
        },
      }),
    );

    const notice = (
      ctx: HandlerContext,
      input: { key: string; kind: string; text: string; ends?: boolean },
      from: TurnAuthor,
      seed: string,
    ): Promise<{ occasion?: OccasionId; status: "opened" | "repeated" | "ended" | "none"; duplicate?: boolean }> =>
      ctx.call(rinInternalNotice, { ...input, from, seed });

    api.action(
      action(rinNotice, {
        // The occasion's id is cut from the operation, and each record it writes follows the operation.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (isCaseKey(input.key)) throw new RinRefusal("unknown", "tracked cases use rin.case actions");
          const from = authorOf(ctx.caller);
          const seed = String(ctx.operationId);
          return ctx.db.transaction((tx) => {
            const planned = planNotice(tx.client, input, from, seed);
            planned.write?.((type, data) => tx.emit(type, data), tx.client);
            const { duplicate: _duplicate, ...publicResult } = planned.result;
            return publicResult;
          });
        },
      }),
    );

    const cases = installCases(api, {
      journal,
      serially,
      requireHandler,
      checkCaller: (caller) => {
        if (whoIs(caller) === "other") throw new RinRefusal("not-rin", "only Rin and the owner can manage her tracked cases");
        return authorOf(caller);
      },
      makeId: (seed) => idOf("case", seed),
      unknownCase: (id) => new RinRefusal("unknown", `there is no tracked case ${id}`),
      openOccasion: async (step, item) => {
        await notice(step, {
          key: caseKey(item.case),
          kind: "case",
          text: `Tracked case ${item.case} reached its deadline: ${item.subject}\nExpected: ${item.expected}`,
        }, { kind: "niwa", by: "rin.case" }, `due-${item.case}`);
      },
      endingOccasion: (id, client) => {
        const key = caseKey(id);
        const found = findOpenOccasionByKey(client ?? api.db.client, key);
        return found === undefined ? undefined : { key, occasion: found.occasion, notice: `closed-${id}`, from: { kind: "niwa", by: "rin.case" } };
      },
    });

    const noticeFromService = (
      input: { key: string; kind: string; text: string; ends?: boolean },
      from: TurnAuthor,
      seed: string,
    ) =>
      api.db.transaction((tx) => {
        const planned = planNotice(tx.client, input, from, seed);
        planned.write?.((type, data) => tx.emit(type, data), tx.client);
        return planned.result;
      });

    const recordNoteFromHandler = async (ctx: HandlerContext, occasion: OccasionId): Promise<void> => {
      await ctx.call(rinInternalAttention, { kind: "note", occasion });
    };
    const recordNoteFromService = (occasion: OccasionId): void => {
      api.db.transaction((tx) => {
        writeContinuityNoteIfUndecided(tx, occasion);
      });
    };
    const queueHeldFromHandler = async (ctx: HandlerContext, occasion: OccasionId, text: string): Promise<void> => {
      const item = idOf("att", `hold:${occasion}`) as ItemId;
      const existing = getAttentionItem(api.db.client, item);
      if (existing !== undefined && existing.status !== "held") return;
      await ctx.call(rinInternalAttention, {
        kind: "held",
        data: {
          item,
          subject: { kind: "occasion", occasion },
          text,
          until: "contact",
          why: "next-contact",
        },
      });
    };
    const queueHeldFromService = (occasion: OccasionId, text: string): void => {
      api.db.transaction((tx) => {
        const item = idOf("att", `hold:${occasion}`) as ItemId;
        const existing = getAttentionItem(tx.client, item);
        if (existing !== undefined && existing.status !== "held") return;
        const data = {
          item,
          subject: { kind: "occasion" as const, occasion },
          text,
          until: "contact" as const,
          why: "next-contact" as const,
        };
        const rec = tx.emit(AttentionHeld, data);
        writeAttentionHeld(tx.client, data, rec);
      });
    };

    const continuity = installContinuityAdapter(api, {
      ...(options.continuity === undefined ? {} : { options: options.continuity }),
      quiet,
      now,
      schedule,
      whoIs,
      journal,
      cases,
      noticeFromHandler: notice,
      noticeFromService,
      recordNoteFromHandler,
      recordNoteFromService,
      queueHeldFromHandler,
      queueHeldFromService,
    });

    installOptionalEventBridge(api, {
      noticeFromHandler: notice,
      recordNoteFromHandler,
      queueHeldFromHandler,
      deliveryMode: () => continuity.deliveryMode,
    });

    const caseStillOpen = (subject: Subject): boolean => {
      if (subject.kind !== "occasion") return true;
      const occasion = getOccasion(api.db.client, subject.occasion);
      return occasion === undefined || cases.hasOpenOccasion(occasion.key);
    };

    // A new occasion reaches her inbox as a fact, with what she weighs before she decides. The plugin tells her,
    // not whoever noticed it: telling an agent is no right of theirs.
    api.on(OccasionOpened, { concurrency: { by: (data) => data.key } }, async (data, ctx, stored) => {
      if (!cases.hasOpenOccasion(data.key)) return;
      if (isOptionalEventKey(data.key) && continuity.deliveryMode !== "now") return;
      if (isContinuityKey(data.key) && !continuity.isDeliveryAllowed(data.key)) return;
      const occurrence = { key: data.key, occasion: data.occasion };
      const existing = getOccasion(api.db.client, data.occasion);
      const text = existing?.claimedText ?? [
        `Something happened (occasion ${data.occasion}, ${data.kind}): ${data.text}`,
        "",
        contextText(stored.at),
        "",
        `Decide with rin.attend on { kind: "occasion", occasion: "${data.occasion}" }.`,
      ].join("\n");
      const claimed = await ctx.call(rinInternalOccasion, { kind: "claimed", data: { ...occurrence, text } });
      if (claimed.refused !== undefined) {
        if (claimed.refused.code === "occasion-changed" || claimed.refused.code === "occasion-already-claimed") return;
        throw new Error(claimed.refused.reason);
      }
      await ctx.call(agentNotify, { agent: RIN_AGENT, text });
      await ctx.call(rinInternalOccasion, { kind: "notified", data: occurrence });
    });

    if (options.initiative?.modules?.attention !== false && options.initiative) {
      const owner = options.initiative.owner;
      api.on(InitiativeAttention, { id: "initiative-attention" }, async (event, ctx, stored) => {
        if (event.namespace !== "rin" || event.user !== owner) return;
        if (event.open && isDevelopmentKey(event.key) &&
          !authorizedDevelopment(journal(), options.initiative?.development, event.key)) return;
        const key = "initiative:" + new Bun.CryptoHasher("sha256").update(JSON.stringify([owner, event.key])).digest("hex");
        const detail = event.subject + "\n" + event.reason;
        const text = detail.length <= 2000 ? detail :
          event.subject + "\n" + detail.length + " chars. Read initiative.get with key " + event.key;
        await notice(ctx, { key, kind: "initiative", text, ends: !event.open }, { kind: "niwa", by: "initiative" }, String(stored.id));
      });
    }

    // An agent she leads that cannot be reached is an occasion; it ends when a turn reaches it again.
    api.on(AgentTurnFailed, { id: "stuck-agent" }, async (data, ctx, stored) => {
      if (data.agent === RIN_AGENT) return;
      const text = `A turn did not reach agent ${data.agent} (${data.status}): ${firstLine(data.reason)}`;
      await notice(ctx, { key: `agent:${data.agent}:unreachable`, kind: "agent", text }, { kind: "niwa", by: "agents" }, String(stored.id));
    });
    api.on(AgentTurnDelivered, { id: "agent-reachable" }, async (data, ctx, stored) => {
      if (data.agent === RIN_AGENT) return;
      const text = `A turn reached agent ${data.agent} again.`;
      await notice(ctx, { key: `agent:${data.agent}:unreachable`, kind: "agent", text, ends: true }, { kind: "niwa", by: "agents" }, String(stored.id));
    });

    // A workflow run she started that finished is an occasion: she learns its outcome without asking. Who started it
    // is who asked for it (the record of the request); the run's own start is written by the workflow module.
    api.on(RunFinished, { id: "run-finished", requires: [RunFinished] }, async (data, ctx, stored) => {
      const requested = journal()?.find({ type: RunRequested.name, field: "run", equals: data.run })[0];
      if (requested === undefined || whoIs(requested.actor) !== "rin") return;
      // The shared duty already reconciles this run, quietly on success and once on failure.
      if (options.initiative?.modules?.duty !== false &&
        authorizedDevelopment(journal(), options.initiative?.development, "dev:" + data.run)) return;
      const asked = RunRequested.schema.safeParse(requested.data);
      if (!asked.success) return;
      const label = asked.data.label ?? asked.data.file;
      const how = data.outcome.status === "failed" ? `failed: ${firstLine(data.outcome.error.message)}` : data.outcome.status;
      const text = `The workflow run ${data.run}${label === "" ? "" : ` (${label})`} you started ended: ${how}.`;
      await notice(ctx, { key: `run:${data.run}`, kind: "workflow", text }, { kind: "niwa", by: "workflow" }, String(stored.id));
    });

    const isTrustedPrincipal = (principal: Principal): boolean => {
      if (principal.kind === "owner") return true;
      return whoIs(callerOf(principal)) !== "other";
    };

    const isTrustedCreatorActor = (actor: Caller): boolean => {
      if (actor.kind === "host") return true;
      if (actor.kind === "handler") return String(actor.handler).startsWith("rin/");
      if (actor.principal?.kind === "owner") return true;
      return whoIs(actor) !== "other";
    };

    const latestActiveTimerCreated = (name: string, beforeSeq: number): StoredRecord | undefined => {
      const reader = journal();
      if (reader === undefined) return undefined;
      const created = reader
        .find({ type: TimerCreated.name, field: "name", equals: name })
        .filter((row) => row.seq < beforeSeq)
        .sort((a, b) => a.seq - b.seq)
        .at(-1);
      if (created === undefined) return undefined;
      const removedAfter = reader
        .find({ type: TimerRemoved.name, field: "name", equals: name })
        .some((row) => row.seq > created.seq && row.seq < beforeSeq);
      return removedAfter ? undefined : created;
    };

    const isTrustedReminderTimer = (data: TimerFiredData, stored: StoredRecord): boolean => {
      if (data.owner !== undefined) {
        if (data.owner.kind === "owner") {
          const created = latestActiveTimerCreated(data.timer, stored.seq);
          return created === undefined ? true : isTrustedCreatorActor(created.actor);
        }
        return isTrustedPrincipal(data.owner);
      }
      const created = latestActiveTimerCreated(data.timer, stored.seq);
      if (created === undefined) return false;
      const parsed = TimerCreated.schema.safeParse(created.data);
      if (!parsed.success) return false;
      if (parsed.data.owner !== undefined) return isTrustedPrincipal(parsed.data.owner);
      return isTrustedCreatorActor(created.actor);
    };

    // A dynamic reminder timer created by Rin, the owner, or the host opens a reminder occasion for rin.attend.
    api.on(TimerFired, { id: "reminder-fired" }, async (data, ctx, stored) => {
      if (data.timer === "rin-quiet-end") return;
      const parsed = ReminderPayload.safeParse(data.payload);
      if (!parsed.success) return;
      if (!isTrustedReminderTimer(data, stored)) return;
      const key = reminderOccasionKey(data.timer, data.due);
      const text = formatReminderText(data.timer, parsed.data.text);
      await notice(ctx, { key, kind: "reminder", text }, { kind: "niwa", by: "timer" }, String(stored.id));
    });

    // ---- her decisions --------------------------------------------------------------------------------------

    /** Is the subject one she can decide about: an occasion of hers that still holds, or a turn of her inbox? */
    const known = (client: DrizzleDb, subject: Subject): boolean => {
      if (subject.kind === "occasion") {
        const occasion = getOccasion(client, subject.occasion);
        return occasion !== undefined && occasion.status === "open" && cases.hasOpenOccasion(occasion.key);
      }
      return hasQueuedTurnForRin(client, subject.turn);
    };

    api.action(
      action(rinAttend, {
        // Every record follows the operation: a repeat finds what the first call wrote.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) =>
          serially(async () => {
            if (whoIs(ctx.caller) !== "rin") throw new RinRefusal("not-rin", "only Rin decides what to do about what reaches her");
            const telling = input.decision === "next-contact" || input.decision === "now" || input.decision === "insist";
            if (telling && input.text === undefined) throw new RinRefusal("no-text", `"${input.decision}" needs the text the owner is to read`);
            if ((input.decision === "now" || input.decision === "insist") && say === undefined) throw new RinRefusal("unreachable", "No channel is configured for proactive messages; hold it for the owner’s next contact");

            return ctx.db.transaction((tx) => {
              if (!known(tx.client, input.subject)) throw new RinRefusal("unknown", "there is no such occasion that holds, or turn of hers");
              if (input.subject.kind === "occasion") {
                const occ = getOccasion(tx.client, input.subject.occasion);
                if (occ !== undefined && isOptionalEventKey(occ.key)) {
                  if (isContinuityKey(occ.key) && input.decision === "insist") {
                    throw new RinRefusal("insist", "Continuity signals never generate insist decisions");
                  }
                  if (
                    continuity.deliveryMode === "off" &&
                    (input.decision === "next-contact" || input.decision === "now")
                  ) {
                    throw new RinRefusal(
                      "unreachable",
                      "Proactive delivery for Continuity signals is disabled; keep as silent or note",
                    );
                  }
                  if (continuity.deliveryMode === "next-contact" && input.decision === "now") {
                    throw new RinRefusal(
                      "unreachable",
                      "Proactive delivery for Continuity signals is disabled; use next-contact or keep as note",
                    );
                  }
                }
              }
              const presented = hasPresentedAbout(tx.client, input.subject);
              if (input.decision === "now" || input.decision === "next-contact") {
                const refused = repeatRefusal(presented);
                if (refused !== undefined) throw new RinRefusal("already-said", refused);
              }
              if (input.decision === "insist") {
                const ruleStatus = input.rule === undefined ? undefined : getRule(tx.client, input.rule)?.status;
                const refused = insistRefusal(presented, input.rule, ruleStatus);
                if (refused !== undefined) throw new RinRefusal("insist", refused);
              }
              const decidedData = {
                subject: input.subject,
                decision: input.decision,
                ...(input.text === undefined ? {} : { text: input.text }),
                ...(input.rule === undefined ? {} : { rule: input.rule }),
              };
              const decided = tx.emit(AttentionDecided, decidedData);
              writeAttentionDecision(tx.client, decidedData, decided);
              const said = getSaidWindowTimestamps(tx.client, decided.at, ceiling.windowMs);
              const route = routeOf(input.decision, { at: decided.at, quiet, ceiling, said });
              if (route.kind === "keep" || input.text === undefined) {
                return { decision: input.decision, outcome: "kept" as const };
              }
              // A decision about what already waits takes the place of the one that waits: one thing, one message.
              const item = findPendingAbout(tx.client, input.subject) ?? idOf("att", String(ctx.operationId));
              const rule = input.decision === "insist" && input.rule !== undefined ? { rule: input.rule } : {};
              if (route.kind === "say") {
                const sendingData = { item, subject: input.subject, text: input.text, ...rule };
                const sending = tx.emit(AttentionSending, sendingData);
                writeAttentionSending(tx.client, sendingData, sending);
                return { decision: input.decision, outcome: "sending" as const, item };
              }
              const heldData = { item, subject: input.subject, text: input.text, until: route.until, why: route.why, ...rule };
              const held = tx.emit(AttentionHeld, heldData);
              writeAttentionHeld(tx.client, heldData, held);
              return { decision: input.decision, outcome: "held" as const, item, why: route.why, ...(route.until === "quiet-end" ? { until: route.at } : {}) };
            });
          }),
      }),
    );

    // What she says now goes out through the action of the composition, called by this plugin. What cannot reach
    // the owner waits for his next contact, and she is told.
    api.on(AttentionSending, { id: "say" }, async (data, ctx) => {
      const rule = data.rule === undefined ? {} : { rule: data.rule };
      if (data.subject.kind === "occasion") {
        const occ = getOccasion(api.db.client, data.subject.occasion);
        if (occ !== undefined && isContinuityKey(occ.key)) {
          const verdict = await continuity.verifyBeforeSay(ctx, occ.key);
          if (verdict === "drop") {
            await ctx.call(rinInternalAttention, { kind: "dropped", data: { item: data.item, occasion: occ.occasion } });
            return;
          }
          if (verdict === "hold") {
            await ctx.call(rinInternalAttention, {
              kind: "held",
              data: { item: data.item, subject: data.subject, text: data.text, until: "contact", why: "undelivered", ...rule },
            });
            return;
          }
        }
      }
      if (!claimSayAttempt(api.db.client, data.item)) {
        // Interrupted after delivery was already attempted: never send a second time.
        const why = "the outcome is not known";
        await ctx.call(rinInternalAttention, { kind: "unsure", data: { item: data.item, subject: data.subject, text: data.text, why, ...rule } });
        await ctx.call(agentNotify, { agent: RIN_AGENT, text: `What you meant to tell the owner now may or may not have reached him (${firstLine(why)}); it is not sent again, and does not wait: ask him if it matters: ${firstLine(data.text)}` });
        return;
      }
      if (data.subject.kind === "occasion" && !caseStillOpen(data.subject)) {
        await ctx.call(rinInternalAttention, { kind: "dropped", data: { item: data.item, occasion: data.subject.occasion } });
        return;
      }
      if (say === undefined) {
        await ctx.call(rinInternalAttention, { kind: "held", data: { ...data, until: "contact", why: "undelivered" } });
        return;
      }
      const sent = await ctx.outcome<{ text: string }, unknown>(say, { text: data.text });
      if (sent.status === "completed") {
        await ctx.call(rinInternalAttention, { kind: "said", data: { item: data.item, subject: data.subject, text: data.text, channel: String(say), ...rule } });
        return;
      }
      // Only what surely did not go waits for the next contact; what may have gone is not sent again.
      const nothingSent = sent.status === "denied" || (sent.status === "failed" && !sent.effectPossible);
      const why = sent.status === "failed" ? sent.error : sent.status === "denied" || sent.status === "cancelled" ? sent.reason : "the outcome is not known";
      if (!nothingSent) {
        await ctx.call(rinInternalAttention, { kind: "unsure", data: { item: data.item, subject: data.subject, text: data.text, why, ...rule } });
        await ctx.call(agentNotify, { agent: RIN_AGENT, text: `What you meant to tell the owner now may or may not have reached him (${firstLine(why)}); it is not sent again, and does not wait: ask him if it matters: ${firstLine(data.text)}` });
        return;
      }
      const occasion = data.subject.kind === "occasion" ? getOccasion(api.db.client, data.subject.occasion) : undefined;
      if (occasion !== undefined && occasion.status !== "open") {
        // Its occasion ended meanwhile: there is nothing left to tell him.
        await ctx.call(rinInternalAttention, { kind: "dropped", data: { item: data.item, occasion: occasion.occasion } });
        return;
      }
      await ctx.call(rinInternalAttention, { kind: "held", data: { item: data.item, subject: data.subject, text: data.text, until: "contact", why: "undelivered", ...rule } });
      await ctx.call(agentNotify, { agent: RIN_AGENT, text: `What you meant to tell the owner now did not reach him (${firstLine(why)}); it waits for his next contact: ${firstLine(data.text)}` });
    });

    // At the end of his quiet hours what waited for it is said, as far as the ceiling allows.
    api.on(quietEnd, { id: "quiet-end" }, (_firing, ctx, stored) =>
      serially(async () => {
        const said = getSaidWindowTimestamps(api.db.client, stored.at, ceiling.windowMs);
        const items = listHeldItems(api.db.client, { until: "quiet-end" }).filter(
          (item) =>
            item.occasionKey === undefined ||
            (cases.hasOpenOccasion(item.occasionKey) && continuity.isDeliveryAllowed(item.occasionKey)),
        );
        for (const item of items) {
          const route = say === undefined ? { kind: "hold", why: "undelivered" } as const : sayNow({ at: stored.at, quiet, ceiling, said });
          const rule = item.rule === undefined ? {} : { rule: item.rule };
          if (route.kind === "say") {
            said.push(stored.at);
            await ctx.call(rinInternalAttention, { kind: "sending", data: { item: item.item, subject: item.subject, text: item.text, ...rule } });
          } else {
            await ctx.call(rinInternalAttention, { kind: "held", data: { item: item.item, subject: item.subject, text: item.text, until: "contact", why: route.kind === "hold" ? route.why : "ceiling", ...rule } });
          }
        }
      }),
    );

    // Rin's nightly quiet period ends at this firing.
    api.on(quietEnd, { id: "wake-memory" }, async (_firing, ctx) => {
      await ctx.call(memoryConsolidate, { memory: RIN_AGENT });
    });

    // ---- the owner in touch ---------------------------------------------------------------------------------

    /** What waits is brought up at a contact: what was held before it. */
    const bring = (ctx: HandlerContext, contact: Contact, before: number): Promise<void> =>
      serially(async () => {
        const items = listHeldItems(api.db.client, { beforeSeq: before }).filter(
          (item) =>
            item.occasionKey === undefined ||
            (cases.hasOpenOccasion(item.occasionKey) && continuity.isDeliveryAllowed(item.occasionKey)),
        );
        if (items.length > 0) await ctx.call(rinInternalAttention, { kind: "brought", data: { items: items.map((item) => item.item), contact } });
      });

    for (const source of [OwnerWroteToRin, OwnerWroteInToRin]) {
      api.on(source, { requires: [source.type] }, async (message: Message, ctx, stored) => {
        await bring(ctx, { kind: "message", message: message.id }, stored.seq);
      });
    }

    // She is told what was brought up when he wrote to her, from the record that says so: a restart between that
    // record and her being told finds the record. An attach needs no telling: it answers with the briefing.
    api.on(AttentionBrought, { id: "brought-told" }, async (data, ctx) => {
      if (data.contact.kind !== "message") return;
      const items = listBroughtItemsDetail(api.db.client, data.items);
      const lines = items.flatMap((item) => {
        if (item.occasionKey !== undefined && !cases.hasOpenOccasion(item.occasionKey)) return [];
        const suffix = item.count !== undefined && item.count > 1 ? ` (came up ${item.count} times)` : "";
        return [`- ${item.text}${suffix}`];
      });
      if (lines.length === 0) return;
      await ctx.call(agentNotify, { agent: RIN_AGENT, text: ["The owner is in touch now. What you held for him, to bring up as it fits:", ...lines].join("\n") });
    });

    // An attach updates owner presence and, when attached to Rin, brings up what waited.
    api.on(AgentAttached, { id: "attached" }, async (data, ctx, stored) => {
      api.db.transaction((tx) => {
        upsertPresenceAttached(tx.client, data, stored.seq);
      });
      if (data.agent === RIN_AGENT) {
        await bring(ctx, { kind: "attach", session: data.session }, stored.seq);
      }
    });

    // ---- reading --------------------------------------------------------------------------------------------

    const DEFAULT_RIN_PAGE_LIMIT = 10;
    const DEFAULT_CONTEXT_OVERVIEW_LIMIT = 3;
    const MAX_CONTEXT_OVERVIEW_LIMIT = 20;
    const BRIEFING_SECTION_LIMIT = 5;
    const DEFAULT_BUDGET_TOKENS = 2_000;
    const MAX_BUDGET_TOKENS = 8_000;

    const InboxCursorSchema = z.object({ seq: z.number().int(), turn: z.string().min(1) });
    const ConversationCursorSchema = z.object({ seq: z.number().int() });
    const WorkingCursorSchema = z.object({ seq: z.number().int(), session: z.string().min(1) });
    const RuleCursorSchema = z.object({ seq: z.number().int(), rule: z.string().min(1) });
    const CorrectionCursorSchema = z.object({ seq: z.number().int(), correction: z.string().min(1) });
    const OccasionCursorSchema = z.object({ at: z.number(), seq: z.number().int(), occasion: z.string().min(1) });
    const AttentionCursorSchema = z.object({ at: z.number(), seq: z.number().int(), item: z.string().min(1) });
    const SelfEditCursorSchema = z.object({ at: z.number(), edit: z.string().min(1) });
    const InstalledCursorSchema = z.object({ plugin: z.string().min(1) });
    const OffsetCursorSchema = z.object({ offsetBytes: z.number().int().nonnegative() });

    const formatAttentionItem = (row: AttentionItemRow, detail: "summary" | "full"): AttentionItem => {
      if (detail === "full") {
        const { seq: _seq, ...full } = row;
        return full;
      }
      const preview = previewText(row.text);
      return {
        item: row.item,
        text: preview.text,
        ...(preview.truncated === true ? { truncated: true as const, totalChars: preview.totalChars } : {}),
        status: row.status,
        ...(row.why === undefined ? {} : { why: row.why }),
        ...(row.kind === undefined ? {} : { kind: row.kind }),
        ...(row.count === undefined ? {} : { count: row.count }),
        at: row.at,
      };
    };

    const formatOccasionItem = (row: OccasionRow, detail: "summary" | "full"): OccasionItem => {
      const { seq: _seq, ...rest } = row;
      if (detail === "full") return rest;
      const preview = previewText(row.text);
      return {
        ...rest,
        text: preview.text,
        ...(preview.truncated === true ? { truncated: true as const, totalChars: preview.totalChars } : {}),
      };
    };

    const fullInboxText = (row: InboxTurnRow): string => {
      const stored = journal()?.find({ type: AgentTurnQueued.name, field: "turn", equals: row.turn })[0];
      const text = (stored?.data as { text?: unknown } | undefined)?.text;
      if (typeof text === "string" && text.length > row.text.length) return text;
      return row.text;
    };

    const formatInboxTurn = (row: InboxTurnRow, detail: "summary" | "full", includeDecided: boolean) => {
      const raw = detail === "full" ? fullInboxText(row) : row.text;
      const shown = detail === "full" ? { text: raw } : previewText(raw, 300);
      return {
        turn: row.turn,
        kind: row.kind,
        from: row.from,
        text: shown.text,
        ...(shown.truncated === true ? { truncated: true as const, totalChars: shown.totalChars } : {}),
        ...(includeDecided ? { decided: row.decided } : {}),
      };
    };

    const formatConversationMessage = (row: ConversationMessageRow, detail: "summary" | "full") => {
      const shown = detail === "full" ? { text: row.text } : previewText(row.text);
      return {
        id: row.id,
        ...(row.turn === undefined ? {} : { turn: row.turn }),
        from: row.from,
        text: shown.text,
        ...(shown.truncated === true ? { truncated: true as const, totalChars: shown.totalChars } : {}),
        at: row.at,
        ...(row.delivery === undefined ? {} : { delivery: row.delivery }),
      };
    };

    api.action(
      action(rinInbox, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          if (input.turn !== undefined) {
            if (input.cursor !== undefined) {
              throw new ValidationError('cannot combine "turn" with "cursor" in "rin.inbox"');
            }
            const row = getInboxTurn(api.db.client, input.turn);
            const detail = input.detail ?? "full";
            if (input.decided !== undefined) {
              if (row === undefined || row.decided !== input.decided) {
                return { decided: input.decided, turns: [] };
              }
              return { decided: input.decided, turns: [formatInboxTurn(row, detail, false)] };
            }
            return { turns: row === undefined ? [] : [formatInboxTurn(row, detail, true)] };
          }

          const wantDecided = input.decided === true;
          const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
          const detail = input.detail ?? "summary";
          const filterHash = hashCursorFilter({ decided: wantDecided });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinInbox.name,
                  filterHash,
                  keySchema: InboxCursorSchema,
                }).key;

          const rows = listInboxTurnsPage(api.db.client, {
            decided: wantDecided,
            limit: limit + 1,
            ...(after === undefined ? {} : { after }),
          });
          const hasMoreRows = rows.length > limit;
          const pageRows = hasMoreRows ? rows.slice(0, limit) : rows;
          const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
          const packed = packPageWithinBytes(
            pageRows,
            maxBytes,
            (items, hasMore) => ({
              decided: wantDecided,
              turns: items.map((row) => formatInboxTurn(row, detail, false)),
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const last = packed.items.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: rinInbox.name,
                  f: filterHash,
                  k: { seq: last.seq, turn: last.turn },
                })
              : undefined;
          return {
            decided: wantDecided,
            turns: packed.items.map((row) => formatInboxTurn(row, detail, false)),
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(rinConversation, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          if (whoIs(ctx.caller) !== "owner") throw new RinRefusal("not-owner", "Only the owner can read this conversation");
          const conversation = input.conversation ?? "rin";
          if (input.id !== undefined) {
            if (input.cursor !== undefined) {
              throw new ValidationError('cannot combine "id" with "cursor" in "rin.conversation"');
            }
            const found = getConversationMessage(api.db.client, conversation, input.id);
            const detail = input.detail ?? "full";
            return { messages: found === undefined ? [] : [formatConversationMessage(found, detail)] };
          }

          const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
          const detail = input.detail ?? "summary";
          const filterHash = hashCursorFilter({ conversation });
          const beforeSeq =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinConversation.name,
                  filterHash,
                  keySchema: ConversationCursorSchema,
                }).key.seq;

          const rows = listConversationMessagesPage(api.db.client, {
            conversation,
            limit: limit + 1,
            ...(beforeSeq === undefined ? {} : { beforeSeq }),
          });
          const hasMoreRows = rows.length > limit;
          const pageDesc = hasMoreRows ? rows.slice(0, limit) : rows;
          const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
          const packed = packPageWithinBytes(
            pageDesc,
            maxBytes,
            (items, hasMore) => ({
              messages: items.map((row) => formatConversationMessage(row, detail)),
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const oldestIncluded = packed.items.at(-1);
          const nextCursor =
            hasMore && oldestIncluded !== undefined
              ? encodeCursor({
                  a: rinConversation.name,
                  f: filterHash,
                  k: { seq: oldestIncluded.seq },
                })
              : undefined;
          const chronological = [...packed.items].reverse();
          return {
            messages: chronological.map((row) => formatConversationMessage(row, detail)),
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(rinContext, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          const at = now();
          const ends = quietEnds(at, quiet);
          const left = Math.max(0, ceiling.count - countSaidInWindow(api.db.client, at, ceiling.windowMs));
          const header = {
            at,
            quiet: { now: inQuietHours(at, quiet), from: quiet.from, to: quiet.to, ...(ends === undefined ? {} : { ends }) },
            ceiling: { count: ceiling.count, windowMs: ceiling.windowMs, left },
            counts: {
              working: workingNowCount(api.db.client),
              charter: activeCharterRuleCount(api.db.client),
              occasions: openOccasionCount(api.db.client),
              held: heldItemCount(api.db.client),
            },
          };

          const detail = input.detail ?? "summary";
          if (input.section === undefined) {
            if (input.cursor !== undefined) {
              throw new ValidationError('pass "section" alongside "cursor" in "rin.context"');
            }
            const perSection = input.limit ?? DEFAULT_CONTEXT_OVERVIEW_LIMIT;
            if (perSection > MAX_CONTEXT_OVERVIEW_LIMIT) {
              throw new ValidationError(
                `overview limit in "rin.context" must be at most ${String(MAX_CONTEXT_OVERVIEW_LIMIT)}; pass "section" to paginate up to 100`,
              );
            }

            const workingRows = listWorkingNowPage(api.db.client, { limit: perSection + 1 });
            const workingHasMore = workingRows.length > perSection;
            const workingPage = workingHasMore ? workingRows.slice(0, perSection) : workingRows;

            const charterRows = listRulesPage(api.db.client, {
              statuses: ["ruled", "learned"],
              limit: perSection + 1,
            });
            const charterHasMore = charterRows.length > perSection;
            const charterPage = charterHasMore ? charterRows.slice(0, perSection) : charterRows;

            const occasionRows = listOpenOccasionsPage(api.db.client, { limit: perSection + 1 });
            const occasionsHasMore = occasionRows.length > perSection;
            const occasionsPage = occasionsHasMore ? occasionRows.slice(0, perSection) : occasionRows;

            const heldRows = listAttentionItemsPage(api.db.client, {
              statuses: ["held"],
              limit: perSection + 1,
            });
            const heldHasMore = heldRows.length > perSection;
            const heldPage = heldHasMore ? heldRows.slice(0, perSection) : heldRows;

            const cursors: { working?: string; charter?: string; occasions?: string; held?: string } = {};
            if (workingHasMore && workingPage.length > 0) {
              const last = workingPage.at(-1)!;
              cursors.working = encodeCursor({
                a: rinContext.name,
                f: hashCursorFilter({ section: "working" }),
                k: { seq: last.seq, session: last.session },
              });
            }
            if (charterHasMore && charterPage.length > 0) {
              const last = charterPage.at(-1)!;
              cursors.charter = encodeCursor({
                a: rinContext.name,
                f: hashCursorFilter({ section: "charter" }),
                k: { seq: last.seq, rule: last.rule },
              });
            }
            if (occasionsHasMore && occasionsPage.length > 0) {
              const last = occasionsPage.at(-1)!;
              cursors.occasions = encodeCursor({
                a: rinContext.name,
                f: hashCursorFilter({ section: "occasions" }),
                k: { at: last.at, seq: last.seq, occasion: last.occasion },
              });
            }
            if (heldHasMore && heldPage.length > 0) {
              const last = heldPage.at(-1)!;
              cursors.held = encodeCursor({
                a: rinContext.name,
                f: hashCursorFilter({ section: "held" }),
                k: { at: last.at, seq: last.seq, item: last.item },
              });
            }

            return {
              ...header,
              working: workingPage.map(({ seq: _seq, ...w }) => w),
              charter: charterPage.map((r) => formatRule(r, detail)),
              occasions: occasionsPage.map((o) => formatOccasionItem(o, detail)),
              held: heldPage.map((i) => formatAttentionItem(i, detail)),
              ...(Object.keys(cursors).length === 0 ? {} : { cursors }),
            };
          }

          const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
          const filterHash = hashCursorFilter({ section: input.section });
          const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;

          if (input.section === "working") {
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: rinContext.name,
                    filterHash,
                    keySchema: WorkingCursorSchema,
                  }).key;
            const rows = listWorkingNowPage(api.db.client, { limit: limit + 1, ...(after === undefined ? {} : { after }) });
            const hasMoreRows = rows.length > limit;
            const page = hasMoreRows ? rows.slice(0, limit) : rows;
            const packed = packPageWithinBytes(
              page,
              maxBytes,
              (items, hasMore) => ({
                ...header,
                section: "working" as const,
                working: items.map(({ seq: _seq, ...w }) => w),
                ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
              }),
              hasMoreRows,
            );
            const hasMore = hasMoreRows || packed.stoppedByBytes;
            const last = packed.items.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({ a: rinContext.name, f: filterHash, k: { seq: last.seq, session: last.session } })
                : undefined;
            return {
              ...header,
              section: "working" as const,
              working: packed.items.map(({ seq: _seq, ...w }) => w),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          }

          if (input.section === "charter") {
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: rinContext.name,
                    filterHash,
                    keySchema: RuleCursorSchema,
                  }).key;
            const rows = listRulesPage(api.db.client, {
              statuses: ["ruled", "learned"],
              limit: limit + 1,
              ...(after === undefined ? {} : { after }),
            });
            const hasMoreRows = rows.length > limit;
            const page = hasMoreRows ? rows.slice(0, limit) : rows;
            const packed = packPageWithinBytes(
              page,
              maxBytes,
              (items, hasMore) => ({
                ...header,
                section: "charter" as const,
                charter: items.map((r) => formatRule(r, detail)),
                ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
              }),
              hasMoreRows,
            );
            const hasMore = hasMoreRows || packed.stoppedByBytes;
            const last = packed.items.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({ a: rinContext.name, f: filterHash, k: { seq: last.seq, rule: last.rule } })
                : undefined;
            return {
              ...header,
              section: "charter" as const,
              charter: packed.items.map((r) => formatRule(r, detail)),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          }

          if (input.section === "occasions") {
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: rinContext.name,
                    filterHash,
                    keySchema: OccasionCursorSchema,
                  }).key;
            const rows = listOpenOccasionsPage(api.db.client, { limit: limit + 1, ...(after === undefined ? {} : { after }) });
            const hasMoreRows = rows.length > limit;
            const page = hasMoreRows ? rows.slice(0, limit) : rows;
            const packed = packPageWithinBytes(
              page,
              maxBytes,
              (items, hasMore) => ({
                ...header,
                section: "occasions" as const,
                occasions: items.map((o) => formatOccasionItem(o, detail)),
                ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
              }),
              hasMoreRows,
            );
            const hasMore = hasMoreRows || packed.stoppedByBytes;
            const last = packed.items.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({
                    a: rinContext.name,
                    f: filterHash,
                    k: { at: last.at, seq: last.seq, occasion: last.occasion },
                  })
                : undefined;
            return {
              ...header,
              section: "occasions" as const,
              occasions: packed.items.map((o) => formatOccasionItem(o, detail)),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          }

          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinContext.name,
                  filterHash,
                  keySchema: AttentionCursorSchema,
                }).key;
          const rows = listAttentionItemsPage(api.db.client, {
            statuses: ["held"],
            limit: limit + 1,
            ...(after === undefined ? {} : { after }),
          });
          const hasMoreRows = rows.length > limit;
          const page = hasMoreRows ? rows.slice(0, limit) : rows;
          const packed = packPageWithinBytes(
            page,
            maxBytes,
            (items, hasMore) => ({
              ...header,
              section: "held" as const,
              held: items.map((i) => formatAttentionItem(i, detail)),
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const last = packed.items.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: rinContext.name,
                  f: filterHash,
                  k: { at: last.at, seq: last.seq, item: last.item },
                })
              : undefined;
          return {
            ...header,
            section: "held" as const,
            held: packed.items.map((i) => formatAttentionItem(i, detail)),
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(rinAttention, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          if (input.status !== undefined && input.allStatuses === true) {
            throw new ValidationError('cannot pass both "status" and "allStatuses" in "rin.attention.list"');
          }
          if (input.countsOnly === true) {
            if (
              input.cursor !== undefined ||
              input.section === "occasions" ||
              input.status !== undefined ||
              input.allStatuses === true
            ) {
              throw new ValidationError('cannot combine "countsOnly" with filters, "section: occasions", or "cursor"');
            }
            return { counts: countAttentionItemsByStatus(api.db.client) };
          }
          if (input.section === "occasions") {
            if (input.status !== undefined || input.allStatuses === true) {
              throw new ValidationError('"status" and "allStatuses" apply only to attention items, not "section: occasions"');
            }
            const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
            const detail = input.detail ?? "summary";
            const filterHash = hashCursorFilter({ section: "occasions" });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: rinAttention.name,
                    filterHash,
                    keySchema: OccasionCursorSchema,
                  }).key;
            const rows = listOpenOccasionsPage(api.db.client, { limit: limit + 1, ...(after === undefined ? {} : { after }) });
            const hasMoreRows = rows.length > limit;
            const page = hasMoreRows ? rows.slice(0, limit) : rows;
            const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
            const packed = packPageWithinBytes(
              page,
              maxBytes,
              (items, hasMore) => ({
                occasions: items.map((o) => formatOccasionItem(o, detail)),
                ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
              }),
              hasMoreRows,
            );
            const hasMore = hasMoreRows || packed.stoppedByBytes;
            const last = packed.items.at(-1);
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({
                    a: rinAttention.name,
                    f: filterHash,
                    k: { at: last.at, seq: last.seq, occasion: last.occasion },
                  })
                : undefined;
            return {
              occasions: packed.items.map((o) => formatOccasionItem(o, detail)),
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          }

          const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
          const detail = input.detail ?? "summary";
          const statuses =
            input.status !== undefined
              ? [input.status]
              : input.allStatuses === true
                ? undefined
                : (["held", "sending"] as const);
          const filterHash = hashCursorFilter({
            section: "items",
            status: input.status ?? null,
            allStatuses: input.allStatuses === true,
          });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinAttention.name,
                  filterHash,
                  keySchema: AttentionCursorSchema,
                }).key;
          const rows = listAttentionItemsPage(api.db.client, {
            ...(statuses === undefined ? {} : { statuses }),
            limit: limit + 1,
            ...(after === undefined ? {} : { after }),
          });
          const hasMoreRows = rows.length > limit;
          const page = hasMoreRows ? rows.slice(0, limit) : rows;
          const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
          const packed = packPageWithinBytes(
            page,
            maxBytes,
            (items, hasMore) => ({
              items: items.map((i) => formatAttentionItem(i, detail)),
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const last = packed.items.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: rinAttention.name,
                  f: filterHash,
                  k: { at: last.at, seq: last.seq, item: last.item },
                })
              : undefined;
          return {
            items: packed.items.map((i) => formatAttentionItem(i, detail)),
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(rinBriefing, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          if (input.agent !== RIN_AGENT) return { text: "" };
          const filterHash = hashCursorFilter({ agent: input.agent });
          const offsetBytes =
            input.cursor === undefined
              ? 0
              : decodeCursor(input.cursor, {
                  action: rinBriefing.name,
                  filterHash,
                  keySchema: OffsetCursorSchema,
                }).key.offsetBytes;
          const maxBytes = Math.min((input.budget ?? DEFAULT_BUDGET_TOKENS) * 4, MAX_BUDGET_TOKENS * 4);

          const sections: string[] = [];
          const heldLines = listBriefingLines(api.db.client);
          if (heldLines.length > 0) {
            const shown = heldLines.slice(0, BRIEFING_SECTION_LIMIT);
            if (heldLines.length > shown.length) {
              shown.push(
                `(${String(heldLines.length - shown.length)} more held items; read them via rin.attention.list({ status: "held" }).)`,
              );
            }
            sections.push(shown.join("\n"));
          }
          const waiting = listRules(api.db.client, ["proposed"]);
          if (waiting.length > 0) {
            const shown = waiting.slice(0, BRIEFING_SECTION_LIMIT);
            const lines = [
              "Rules of her charter that wait for your word:",
              ...shown.map((rule) => `- ${rule.rule} (${rule.about}): ${rule.text}`),
            ];
            if (waiting.length > shown.length) {
              lines.push(
                `(${String(waiting.length - shown.length)} more proposed rules; read them via rin.charter({ status: "proposed" }).)`,
              );
            }
            sections.push(lines.join("\n"));
          }
          if (ctx.caller.kind !== "client" || whoIs(ctx.caller) !== "other") {
            const tracked = cases.list();
            if (tracked.length > 0) {
              const shown = tracked.slice(0, BRIEFING_SECTION_LIMIT);
              const lines = [
                "Open cases Rin is tracking:",
                ...shown.map(
                  (item) =>
                    `- ${item.case} · ${item.subject} · by ${new Date(item.due).toISOString()} · waiting for ${item.expected}`,
                ),
              ];
              if (tracked.length > shown.length) {
                lines.push(`(${String(tracked.length - shown.length)} more open cases; read them via rin.case.list({}).)`);
              }
              sections.push(lines.join("\n"));
            }
          }
          const continuitySummary = await continuity.briefingSection(ctx);
          if (continuitySummary !== "") {
            sections.push(continuitySummary);
          }
          const full = sections.join("\n\n");
          const chunk = sliceFieldUtf8({
            field: "briefing",
            content: full,
            offsetBytes,
            maxBytes,
            envelopeOverheadBytes: 128,
          });
          if (chunk.nextOffsetBytes !== undefined) {
            const nextCursor = encodeCursor({
              a: rinBriefing.name,
              f: filterHash,
              k: { offsetBytes: chunk.nextOffsetBytes },
            });
            return { text: chunk.text, truncated: true as const, nextCursor, hasMore: true as const };
          }
          return { text: chunk.text };
        },
      }),
    );

    api.action(
      action(rinPromptCharter, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          if (input.agent !== RIN_AGENT) return { text: "" };
          // Read all applicable active rules atomically from one consistent snapshot.
          const full = api.db.transaction((tx) => charterGuidance(tx.client));
          const isInternalSessionStart =
            (ctx.caller.kind === "handler" || ctx.caller.kind === "host") &&
            input.budget === undefined &&
            input.cursor === undefined;
          if (isInternalSessionStart) {
            const hardCeiling = MAX_BUDGET_TOKENS * 4;
            if (Buffer.byteLength(full, "utf8") > hardCeiling) {
              throw new Error(
                `Rin's active charter exceeds the ${String(MAX_BUDGET_TOKENS)}-token session prompt ceiling; retire or consolidate rules before starting a session`,
              );
            }
            return { text: full };
          }

          const filterHash = hashCursorFilter({ agent: input.agent });
          const offsetBytes =
            input.cursor === undefined
              ? 0
              : decodeCursor(input.cursor, {
                  action: rinPromptCharter.name,
                  filterHash,
                  keySchema: OffsetCursorSchema,
                }).key.offsetBytes;
          const maxBytes = Math.min((input.budget ?? DEFAULT_BUDGET_TOKENS) * 4, MAX_BUDGET_TOKENS * 4);
          const chunk = sliceFieldUtf8({
            field: "charter",
            content: full,
            offsetBytes,
            maxBytes,
            envelopeOverheadBytes: 128,
          });
          if (chunk.nextOffsetBytes !== undefined) {
            const nextCursor = encodeCursor({
              a: rinPromptCharter.name,
              f: filterHash,
              k: { offsetBytes: chunk.nextOffsetBytes },
            });
            return { text: chunk.text, truncated: true as const, nextCursor, hasMore: true as const };
          }
          return { text: chunk.text };
        },
      }),
    );

    api.action(
      action(rinCharter, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          if (input.rule !== undefined && input.correction !== undefined) {
            throw new ValidationError('cannot pass both "rule" and "correction" in "rin.charter"');
          }
          if ((input.rule !== undefined || input.correction !== undefined) && input.cursor !== undefined) {
            throw new ValidationError('cannot combine "rule" or "correction" with "cursor" in "rin.charter"');
          }
          if (input.section === "corrections" && (input.status !== undefined || input.rule !== undefined)) {
            throw new ValidationError('"status" and "rule" apply only to "section: rules" in "rin.charter"');
          }
          if (input.section === "rules" && input.correction !== undefined) {
            throw new ValidationError('"correction" applies only to "section: corrections" in "rin.charter"');
          }

          const countsByStatus = countCharterRulesByStatus(api.db.client);
          const correctionsCount = correctionsTotalCount(api.db.client);

          if (input.rule !== undefined) {
            const row = getRule(api.db.client, input.rule);
            const detail = input.detail ?? "full";
            return {
              rules: row === undefined ? [] : [formatRule(row, detail)],
              countsByStatus,
              correctionsCount,
            };
          }

          if (input.correction !== undefined) {
            const row = getCorrection(api.db.client, input.correction);
            const detail = input.detail ?? "full";
            const resolved = row === undefined ? [] : resolveCorrectionTexts([row]);
            return {
              corrections: row === undefined ? [] : [correctionView(row, resolved[0], detail)],
              countsByStatus,
              correctionsCount,
            };
          }

          const section = input.section ?? "rules";
          const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
          const detail = input.detail ?? "summary";
          const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;

          if (section === "corrections") {
            const filterHash = hashCursorFilter({ section: "corrections", about: input.about ?? null });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: rinCharter.name,
                    filterHash,
                    keySchema: CorrectionCursorSchema,
                  }).key;
            const rows = listCorrectionsPage(api.db.client, {
              ...(input.about === undefined ? {} : { aboutPrefix: input.about }),
              limit: limit + 1,
              ...(after === undefined ? {} : { after }),
            });
            const hasMoreRows = rows.length > limit;
            const page = hasMoreRows ? rows.slice(0, limit) : rows;
            const resolvedTexts = resolveCorrectionTexts(page);
            const formatted = page.map((one, idx) => ({
              row: one,
              item: correctionView(one, resolvedTexts[idx], detail),
            }));
            const packed = packPageWithinBytes(
              formatted,
              maxBytes,
              (items, hasMore) => ({
                corrections: items.map((entry) => entry.item),
                countsByStatus,
                correctionsCount,
                ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
              }),
              hasMoreRows,
            );
            const hasMore = hasMoreRows || packed.stoppedByBytes;
            const last = packed.items.at(-1)?.row;
            const nextCursor =
              hasMore && last !== undefined
                ? encodeCursor({
                    a: rinCharter.name,
                    f: filterHash,
                    k: { seq: last.seq, correction: last.correction },
                  })
                : undefined;
            return {
              corrections: packed.items.map((entry) => entry.item),
              countsByStatus,
              correctionsCount,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          }

          const statuses = input.status !== undefined ? [input.status] : (["ruled", "learned"] as const);
          const filterHash = hashCursorFilter({
            section: "rules",
            status: input.status ?? null,
            about: input.about ?? null,
          });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinCharter.name,
                  filterHash,
                  keySchema: RuleCursorSchema,
                }).key;
          const rows = listRulesPage(api.db.client, {
            statuses,
            ...(input.about === undefined ? {} : { aboutPrefix: input.about }),
            limit: limit + 1,
            ...(after === undefined ? {} : { after }),
          });
          const hasMoreRows = rows.length > limit;
          const page = hasMoreRows ? rows.slice(0, limit) : rows;
          const packed = packPageWithinBytes(
            page,
            maxBytes,
            (items, hasMore) => ({
              rules: items.map((r) => formatRule(r, detail)),
              countsByStatus,
              correctionsCount,
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const last = packed.items.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: rinCharter.name,
                  f: filterHash,
                  k: { seq: last.seq, rule: last.rule },
                })
              : undefined;
          return {
            rules: packed.items.map((r) => formatRule(r, detail)),
            countsByStatus,
            correctionsCount,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    // ---- corrections ----------------------------------------------------------------------------------------

    /** Read the same message ID from its envelope or the inbox turn that carries it. */
    const ownerMessageId = (stored: StoredRecord): string | undefined => {
      if (stored.type === MessageSent.name || stored.type === MessageReceived.name) {
        const message = MessageEnvelope.safeParse(stored.data);
        if (message.success && message.data.from.kind === "owner" && message.data.body.text.trim() !== "") return message.data.id;
      }
      if (stored.type === AgentTurnQueued.name) {
        const turn = AgentTurnQueued.schema.safeParse(stored.data);
        if (turn.success && turn.data.kind === "message" && turn.data.author.kind === "owner" && turn.data.text.trim() !== "") return turn.data.turn;
      }
    };

    const byRecordId = (id: string): StoredRecord | undefined => {
      try {
        return journal()?.get(recordId(id));
      } catch {
        return undefined;
      }
    };

    /** The source may be a journal record ID or the corresponding owner message ID. */
    const ownerWords = (id: string): { key: string; record: string } | undefined => {
      const direct = byRecordId(id);
      const candidates = direct === undefined ? [
        ...(journal()?.find({ type: MessageSent.name, field: "id", equals: id }) ?? []),
        ...(journal()?.find({ type: MessageReceived.name, field: "id", equals: id }) ?? []),
        ...(journal()?.find({ type: AgentTurnQueued.name, field: "turn", equals: id }) ?? []),
      ] : [direct];
      for (const row of candidates) {
        const key = ownerMessageId(row);
        if (key !== undefined) return { key, record: String(row.id) };
      }
    };

    api.action(
      action(rinCorrect, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const who = whoIs(ctx.caller);
          if (who === "other") throw new RinRefusal("not-owner", "a correction is the owner's: only he, or Rin from his words, writes one");
          if (who === "rin" && (input.source === undefined || ownerWords(input.source) === undefined)) {
            throw new RinRefusal("not-his-words", "Rin writes a correction only from the owner's own words: give the id of the record that holds them");
          }
          const correction = idOf("cor", String(ctx.operationId));
          ctx.db.transaction((tx) => {
            const data = {
              correction,
              about: input.about,
              what: input.what,
              by: who === "owner" ? owner : agentAddress(RIN_AGENT),
              ...(input.source === undefined ? {} : { source: input.source }),
            };
            const rec = tx.emit(Corrected, data);
            writeCorrection(tx.client, data, { recordId: String(rec.id), at: rec.at, seq: rec.seq });
          });
          return { correction };
        },
      }),
    );

    api.action(
      action(rinDismiss, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (whoIs(ctx.caller) !== "owner") throw new RinRefusal("not-owner", "only the owner waves away what Rin tells him");
          const correction = idOf("cor", String(ctx.operationId));
          ctx.db.transaction((tx) => {
            const item = getAttentionItem(tx.client, input.item);
            if (item === undefined) throw new RinRefusal("unknown", `there is no item "${input.item}"`);
            const dismissed = tx.emit(AttentionDismissed, { item: input.item, ...(input.reason === undefined ? {} : { reason: input.reason }) });
            writeAttentionDismissed(tx.client, input.item);
            const kind = item.subjectKind === "occasion" ? getOccasion(tx.client, item.subjectId)?.kind : undefined;
            const correctedData = {
              correction,
              about: kind === undefined ? "attention" : `attention.${kind}`,
              what: `The owner waved away what you told him: "${firstLine(item.text)}"${input.reason === undefined ? "" : `, saying: ${input.reason}`}`,
              by: { kind: "niwa", by: "rin.attention.dismiss" } as const,
              source: String(dismissed.id),
            };
            const corrected = tx.emit(Corrected, correctedData);
            writeCorrection(tx.client, correctedData, { recordId: String(corrected.id), at: corrected.at, seq: corrected.seq });
          });
          return { item: input.item, correction };
        },
      }),
    );

    /** Write a correction the owner acted out, from the record of what he did. */
    const actedOut = (ctx: HandlerContext, stored: StoredRecord, about: Topic, what: string, note?: NoteChange) =>
      ctx.call(rinInternalCorrect, { correction: idOf("cor", String(stored.id)), about, what, by: { kind: "niwa", by: "rin" }, source: String(stored.id), ...(note === undefined ? {} : { note }) });

    /** Did Rin write this note of her memory? */
    const herNote = (memory: string, note: string) =>
      memory === RIN_AGENT &&
      (journal()?.find({ type: NoteWritten.name, field: "note", equals: note }) ?? []).some((stored) => {
        const written = stored.data as { memory?: unknown; by?: Address | TurnAuthor };
        return written.memory === memory && written.by?.kind === "agent" && written.by.id === RIN_AGENT;
      });

    /**
     * Batch-resolve displayed text for a page of corrections without scanning the journal for rows that have no note
     * or repeating lookups for the same note. Erased notes leave no copy here.
     */
    const resolveCorrectionTexts = (rows: readonly Correction[]): string[] => {
      const erasedCache = new Map<string, boolean>();
      const historyCache = new Map<string, StoredRecord[]>();
      const isErased = (memory: string, note: string): boolean => {
        const key = `${memory}\0${note}`;
        const cached = erasedCache.get(key);
        if (cached !== undefined) return cached;
        const result = (journal()?.find({ type: NoteErased.name, field: "note", equals: note }) ?? []).some(
          (stored) => (stored.data as { memory?: unknown }).memory === memory,
        );
        erasedCache.set(key, result);
        return result;
      };
      const historyOf = (memory: string, note: string): StoredRecord[] => {
        const key = `${memory}\0${note}`;
        const cached = historyCache.get(key);
        if (cached !== undefined) return cached;
        const merged = [
          ...(journal()?.find({ type: NoteWritten.name, field: "note", equals: note }) ?? []),
          ...(journal()?.find({ type: NoteCorrected.name, field: "note", equals: note }) ?? []),
        ]
          .filter((stored) => (stored.data as { memory?: unknown }).memory === memory)
          .sort((a, b) => a.seq - b.seq);
        historyCache.set(key, merged);
        return merged;
      };

      return rows.map((correction) => {
        const note = correction.note;
        if (note === undefined || note.change === "erased" || isErased(note.memory, note.note)) return correction.what;
        const source = correction.source === undefined ? undefined : journal()?.get(recordId(correction.source));
        const data = source?.data as { text?: string; reason?: string } | undefined;
        let was: string | undefined;
        if (source !== undefined) {
          const hist = historyOf(note.memory, note.note);
          for (let i = hist.length - 1; i >= 0; i -= 1) {
            if (hist[i]!.seq < source.seq) {
              was = (hist[i]!.data as { text?: string } | undefined)?.text;
              break;
            }
          }
        }
        if (note.change === "corrected") {
          return data?.text === undefined || was === undefined
            ? correction.what
            : `${correction.what}: "${firstLine(was)}" became "${firstLine(data.text)}"`;
        }
        return `${correction.what}${was === undefined ? "" : `: "${firstLine(was)}"`}${data?.reason === undefined ? "" : `, saying: ${firstLine(data.reason)}`}`;
      });
    };

    api.on(NoteCorrected, { id: "note-corrected", filter: { "by.kind": "owner" } }, async (data, step, stored) => {
      if (!herNote(data.memory, data.note)) return;
      await actedOut(step, stored, "memory", "The owner changed a note of yours", { memory: data.memory, note: data.note, change: "corrected" });
    });
    api.on(NoteRetracted, { id: "note-retracted", filter: { "by.kind": "owner" } }, async (data, step, stored) => {
      if (!herNote(data.memory, data.note)) return;
      await actedOut(step, stored, "memory", "The owner took back a note of yours", { memory: data.memory, note: data.note, change: "retracted" });
    });
    api.on(NoteErased, { id: "note-erased", filter: { "by.kind": "owner" } }, async (data, step, stored) => {
      if (!herNote(data.memory, data.note)) return;
      await actedOut(step, stored, "memory", "The owner erased a note of yours: what it held should not have been kept", { memory: data.memory, note: data.note, change: "erased" });
    });

    api.on(CommitmentCancelled, { id: "commitment-cancelled", filter: { "by.kind": "owner" } }, async (data, step, stored) => {
      const made = journal()?.find({ type: CommitmentMade.name, field: "id", equals: data.id })[0];
      const by = (made?.data as { by?: Address; text?: string } | undefined)?.by;
      if (by?.kind !== "agent" || by.id !== RIN_AGENT) return;
      const text = (made?.data as { text?: string }).text ?? data.id;
      await actedOut(step, stored, "commitments", `The owner cancelled your promise "${firstLine(text)}"${data.reason === undefined ? "" : `: ${data.reason}`}`);
    });

    api.on(DecisionRevoked, { id: "decision-revoked", filter: { "by.kind": "owner" } }, async (data, step, stored) => {
      const made = journal()?.find({ type: DecisionMade.name, field: "id", equals: data.decision })[0];
      const decided = made?.data as { by?: Address; description?: string; area?: string } | undefined;
      if (decided?.by?.kind !== "agent" || decided.by.id !== RIN_AGENT) return;
      await actedOut(step, stored, "decisions", `The owner revoked your decision on "${firstLine(decided.description ?? data.decision)}" in ${decided.area ?? "its area"}${data.reason === undefined ? "" : `: ${data.reason}`}`);
    });

    /** What she asked the owner, when it was she who asked. */
    const herQuestion = (request: string): string | undefined => {
      const created = journal()?.find({ type: RequestCreated.name, field: "id", equals: request })[0];
      const data = created?.data as { from?: Address; to?: Address; input?: { title?: string } } | undefined;
      if (data?.to?.kind !== "owner" || data.from?.kind !== "agent" || data.from.id !== RIN_AGENT) return undefined;
      return data.input?.title ?? request;
    };
    // What the owner answered reaches her as a fact that names the request: she asked, and learns the answer
    // without polling. An answer that was not his (a resolver's) is told as such.
    api.on(RequestAnswered, { id: "question-answered" }, async (data, ctx) => {
      const title = herQuestion(data.id);
      if (title === undefined) return;
      const answer = "ids" in data.answer ? `chose ${data.answer.ids.join(", ")}` : "text" in data.answer ? `said: ${data.answer.text}` : "form" in data.answer ? `filled in: ${JSON.stringify(data.answer.form)}` : "withdrew the question";
      const who = data.by?.kind === "owner" ? "The owner" : `Not the owner but a resolver${data.how === undefined ? "" : ` (${data.how})`}`;
      await ctx.call(agentNotify, { agent: RIN_AGENT, text: `Request ${data.id}, your question "${firstLine(title)}": ${who} ${answer}.` });
    });
    api.on(RequestCancelledRecord, { id: "question-turned-down", filter: { "by.kind": "owner" } }, async (data, ctx, stored) => {
      const title = herQuestion(data.id);
      if (title === undefined) return;
      await actedOut(ctx, stored, "questions", `The owner turned down your question "${firstLine(title)}"${data.reason === undefined ? "" : `: ${data.reason}`}`);
    });
    api.on(RequestExpiredRecord, { id: "question-unanswered" }, async (data, ctx, stored) => {
      const title = herQuestion(data.id);
      if (title === undefined) return;
      await actedOut(ctx, stored, "questions", `The owner left your question "${firstLine(title)}" unanswered until it expired`);
    });

    // ---- the charter ----------------------------------------------------------------------------------------

    // Corrections about one thing that repeat make a rule due; the record, not this handler, tells her.
    api.on(Corrected, { id: "consolidate", concurrency: { by: (data) => data.about } }, async (data, ctx) => {
      const due = findDueCorrections(api.db.client, data.about, ruleAfter);
      if (due === undefined) return;
      const outcome = await ctx.call(rinInternalCharter, { kind: "due", data: { about: data.about, corrections: due, ...(charterMode === "auto" ? { mode: charterMode } : {}) } });
      if (outcome.refused !== undefined && outcome.refused.code !== "corrections-changed") {
        throw new Error(outcome.refused.reason);
      }
    });

    // She is asked for a rule from the record of what is due, so that a restart between the two does not lose the ask.
    api.on(CharterDue, { id: "rule-due" }, async (data, ctx) => {
      const lines = listCorrectionsByIds(api.db.client, data.corrections).map((one) => `- ${one.correction}: ${one.what}${one.note === undefined ? "" : " (what he changed is in rin.charter)"}`);
      await ctx.call(agentNotify, {
        agent: RIN_AGENT,
        text: [
          `The owner's corrections about ${data.about} repeat:`,
          ...lines,
          "",
          data.mode === "auto"
            ? "If these separate reactions support a communication preference, use rin.charter.learn with basis pattern and the correction IDs. For an owner-confirmed rule, use rin.charter.propose. Leave the charter alone if the corrections support neither."
            : "If one rule covers them, word it in one sentence and propose it with rin.charter.propose, naming these corrections. If none does, leave it.",
        ].join("\n"),
      });
    });

    api.action(
      action(rinCharterPropose, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const who = whoIs(ctx.caller);
          if (who === "other") throw new RinRefusal("not-owner", "only Rin or the owner proposes a rule of her charter");
          const rule = idOf("rule", String(ctx.operationId));
          const proposal = { rule, about: input.about, text: input.text, corrections: input.corrections, by: who === "owner" ? owner : agentAddress(RIN_AGENT) };
          return ctx.db.transaction((tx) => {
            if (who === "owner") {
              const recs = tx.emitAll([
                { type: CharterProposed, data: proposal },
                { type: CharterRuled, data: { rule, about: input.about, by: owner } },
              ]);
              writeCharterProposed(tx.client, proposal, recs[0]!, "ruled");
              return { rule, status: "ruled" as const };
            }
            const rec = tx.emit(CharterProposed, proposal);
            writeCharterProposed(tx.client, proposal, rec, "proposed");
            return { rule, status: "proposed" as const };
          });
        },
      }),
    );

    api.action(action(rinCharterLearn, {
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: (input, ctx) => {
        if (whoIs(ctx.caller) !== "rin") throw new RinRefusal("not-rin", "only Rin learns communication preferences");
        const rule = idOf("rule", String(ctx.operationId));
        return ctx.db.transaction((tx) => {
          if (getRule(tx.client, rule) !== undefined) {
            return { rule, status: "learned" as const };
          }
          if (charterMode !== "auto") throw new RinRefusal("charter-ask", "learning communication preferences requires auto charter mode");

          const evidence = new Map<string, { correction: string; record: string; source: string }>();
          for (const id of new Set(input.corrections)) {
            const correction = getCorrection(tx.client, id);
            if (correction === undefined || correction.about !== input.about) {
              throw new RinRefusal("charter-evidence", `Correction ${id} does not support topic ${input.about}`);
            }
            let proof = correction.source === undefined ? undefined : ownerWords(correction.source);
            if (proof === undefined && correction.by.kind === "owner") proof = { key: correction.recordId, record: correction.recordId };
            if (proof === undefined && correction.by.kind === "niwa" && input.basis === "pattern" && correction.source !== undefined) {
              const fact = byRecordId(correction.source);
              if (fact !== undefined) proof = { key: String(fact.id), record: String(fact.id) };
            }
            if (proof === undefined) throw new RinRefusal("charter-evidence", `Correction ${id} needs a record of the owner's feedback`);
            if (!evidence.has(proof.key)) evidence.set(proof.key, { correction: id, record: proof.record, source: proof.key });
          }
          const needed = input.basis === "explicit" ? 1 : Math.max(2, ruleAfter);
          if (evidence.size < needed) throw new RinRefusal("charter-evidence", `Learning requires ${needed} distinct records of owner feedback`);

          const existing = findLearnedRule(tx.client, input.about, input.preference);
          if (existing !== undefined) return { rule: existing.rule, status: "learned" as const };
          try {
            const learnedData = {
              rule, about: input.about, preference: input.preference, basis: input.basis, evidence: [...evidence.values()], by: { kind: "agent" as const, id: RIN_AGENT as "rin" },
            };
            const rec = tx.emit(CharterLearned, learnedData);
            writeCharterLearned(tx.client, learnedData, rec);
          } catch (error) {
            if (!(error instanceof RecordRefused) || error.code !== "learned-exists") throw error;
            const winner = findLearnedRule(tx.client, input.about, input.preference);
            if (winner === undefined) throw error;
            return { rule: winner.rule, status: "learned" as const };
          }
          return { rule, status: "learned" as const };
        });
      },
    }));

    const terminalRequestEvent = (requestId: string): { readonly type: string; readonly data: unknown } | undefined => {
      const reader = journal();
      if (reader === undefined) return undefined;
      for (const type of [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord]) {
        const hit = reader.find({ type: type.name, field: "id", equals: requestId })[0];
        if (hit !== undefined) return { type: hit.type, data: hit.data };
      }
      return undefined;
    };

    const settleCharterRule = async (
      ctx: HandlerContext,
      ruleRow: { readonly rule: string; readonly about: string; readonly text: string },
      verdict: Verdict,
    ) => {
      const outcome =
        verdict === "confirmed"
          ? await ctx.call(rinInternalCharter, { kind: "ruled", data: { rule: ruleRow.rule as RuleId, about: ruleRow.about as Topic, by: owner } })
          : await ctx.call(rinInternalCharter, { kind: "declined", data: { rule: ruleRow.rule as RuleId, about: ruleRow.about as Topic, why: verdict } });
      if (outcome.refused !== undefined) {
        if (outcome.refused.code === "rule-closed") return;
        throw new Error(outcome.refused.reason);
      }
      const told: Record<Verdict, string> = {
        confirmed: `The owner confirmed a rule of your charter, ${ruleRow.rule}: ${ruleRow.text}`,
        declined: `The owner declined the rule you proposed: ${ruleRow.text}`,
        cancelled: `The rule you proposed was not confirmed (the question was cancelled): ${ruleRow.text}`,
        expired: `The rule you proposed was not confirmed (the question was left to expire): ${ruleRow.text}`,
      };
      await ctx.call(agentNotify, { agent: RIN_AGENT, text: told[verdict] });
    };

    // A rule she proposed is put to the owner non-blockingly, and resolved reactively when the request ends.
    api.on(CharterProposed, { id: "confirm-rule", filter: { "by.kind": "agent" }, concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      const asked = await ctx.call(requestAsk, { to: owner, answerPolicy: "owner-only", ...ruleQuestion(data.text, data.about) });
      api.db.transaction((tx) => {
        setCharterRuleRequest(tx.client, data.rule, asked.id);
      });
      surface.notifyProposalChanged(data.rule);
      const already = terminalRequestEvent(asked.id);
      if (already !== undefined) {
        await settleCharterRule(ctx, data, verdictOf(already));
      }
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "confirm-rule-resolved", concurrency: Number.POSITIVE_INFINITY },
      async (event, ctx) => {
        if (!api.db.open) return;
        const ruleRow = findCharterRuleByRequest(api.db.client, event.data.id);
        if (ruleRow === undefined) return;
        await settleCharterRule(ctx, ruleRow, verdictOf(event));
      },
    );

    // ---- changing herself -----------------------------------------------------------------------------------

    api.action(
      action(rinSelfInstall, {
        // The edit is cut from the operation: a repeat finds the proposal the first call wrote.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          if (whoIs(ctx.caller) !== "rin") throw new RinRefusal("not-rin", "only Rin proposes to change herself");
          if (selfEdit === "off") throw new RinRefusal("self-edit-off", "changing herself by code is turned off");
          if (!input.plugin.startsWith("rin/")) throw new RinRefusal("not-her-group", `a plugin of hers has a name that begins with rin/, not "${input.plugin}"`);
          if (!isAbsolute(input.module)) throw new RinRefusal("unknown", "give the module as an absolute path");
          const edit = idOf("edit", String(ctx.operationId));
          const existing = getSelfEdit(api.db.client, edit);
          if (existing !== undefined) return { edit, hash: existing.hash };
          const bytes = await readFile(input.module).catch(() => undefined);
          if (bytes === undefined) throw new RinRefusal("unknown", `cannot read the module ${input.module}`);
          const hash = createHash("sha256").update(bytes).digest("hex");
          return ctx.db.transaction((tx) => {
            const again = getSelfEdit(tx.client, edit);
            if (again !== undefined) return { edit, hash: again.hash };
            const proposal = { edit, plugin: input.plugin, module: input.module, hash, why: input.why, mode: selfEdit };
            const rec = tx.emit(SelfEditProposed, proposal);
            writeSelfEditProposed(tx.client, proposal, rec);
            return { edit, hash };
          });
        },
      }),
    );

    const settleSelfEdit = async (
      ctx: HandlerContext,
      item: { readonly edit: string; readonly plugin: string; readonly hash: string },
      outcome: Exclude<Verdict, "confirmed"> | "installed" | "failed" | "unknown",
      detail?: string,
    ) => {
      const res = await ctx.call(
        rinInternalSelf,
        { kind: "settled", data: { edit: item.edit, plugin: item.plugin, outcome, ...(detail === undefined ? {} : { detail }) } },
        { operationId: `rin:self:${item.edit}:settled` as OperationId },
      );
      if (!res.applied) return;
      await tellEdit(ctx, { name: item.plugin, hash: item.hash, outcome, detail });
    };

    const runSelfEditInstall = async (
      ctx: HandlerContext,
      item: { readonly edit: string; readonly plugin: string; readonly module: string; readonly hash: string },
    ) => {
      if (selfEdit === "off") return settleSelfEdit(ctx, item, "cancelled", "Self-editing is disabled on this host");
      const claim = await ctx.call(
        rinInternalSelf,
        { kind: "claimed", data: { edit: item.edit, plugin: item.plugin, hash: item.hash } },
        { operationId: `rin:self:${item.edit}:claimed` as OperationId },
      );
      if (!claim.applied) return;
      const installed = await ctx.outcome(pluginInstall, { plugin: item.plugin, module: item.module, hash: item.hash });
      switch (installed.status) {
        case "completed": return settleSelfEdit(ctx, item, "installed");
        case "failed": return settleSelfEdit(ctx, item, installed.effectPossible ? "unknown" : "failed", installed.error);
        case "denied":
        case "cancelled": return settleSelfEdit(ctx, item, "failed", installed.reason);
        case "unknown": return settleSelfEdit(ctx, item, "unknown", "The outcome is not known");
      }
    };

    api.on(SelfEditProposed, { id: "confirm-self-edit", concurrency: { by: (data) => data.plugin } }, async (data, ctx) => {
      const existing = getSelfEdit(api.db.client, data.edit);
      if (existing !== undefined && existing.status !== "pending" && existing.status !== "installing") return;
      if (existing?.status === "installing") {
        // Interrupted while plugin.install was in flight: settle honestly as unknown instead of reinstalling blindly.
        return settleSelfEdit(ctx, data, "unknown", "The outcome is not known");
      }
      if (selfEdit === "off") return settleSelfEdit(ctx, data, "cancelled", "Self-editing is disabled on this host");
      if (data.mode === "ask" || selfEdit === "ask") {
        const title = `Rin asks to install ${data.plugin} from ${data.module} (sha256 ${data.hash}): ${data.why}`;
        const asked = await ctx.call(requestAsk, { to: owner, answerPolicy: "owner-only", ...confirmQuestion("rin.self-edit.confirm", title) });
        api.db.transaction((tx) => {
          setSelfEditRequest(tx.client, data.edit, asked.id);
        });
        surface.notifyProposalChanged(data.edit);
        const already = terminalRequestEvent(asked.id);
        if (already !== undefined && getSelfEdit(api.db.client, data.edit)?.status === "pending") {
          const verdict = verdictOf(already);
          if (verdict !== "confirmed") return settleSelfEdit(ctx, data, verdict);
          await runSelfEditInstall(ctx, data);
        }
        return;
      }
      await runSelfEditInstall(ctx, data);
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "confirm-self-edit-resolved", concurrency: Number.POSITIVE_INFINITY },
      async (event, ctx) => {
        if (!api.db.open) return;
        const editRow = findSelfEditByRequest(api.db.client, event.data.id);
        if (editRow === undefined || editRow.status !== "pending") return;
        const verdict = verdictOf(event);
        if (verdict !== "confirmed") return settleSelfEdit(ctx, editRow, verdict);
        await runSelfEditInstall(ctx, editRow);
      },
    );

    async function tellEdit(ctx: HandlerContext, edit: { name: string; hash: string; outcome: string; detail?: string | undefined }) {
      await ctx.call(agentNotify, {
        agent: RIN_AGENT,
        text: `Installation of ${edit.name} (${edit.hash}): ${edit.outcome}${edit.detail === undefined ? "." : `. ${firstLine(edit.detail)}`}`,
      });
    }

    const formatSelfEdit = (row: SelfEditEntry, detail: "summary" | "full"): SelfEditEntry => {
      if (detail === "full") return row;
      const whyPreview = previewText(row.why);
      const detailPreview = row.detail === undefined ? undefined : previewText(row.detail);
      return {
        ...row,
        why: whyPreview.text,
        ...(whyPreview.truncated === true ? { whyTruncated: true as const } : {}),
        ...(detailPreview === undefined
          ? {}
          : {
              detail: detailPreview.text,
              ...(detailPreview.truncated === true ? { detailTruncated: true as const } : {}),
            }),
      };
    };

    const loadPluginEvents = (): StoredRecord[] => {
      const log = journal();
      return log === undefined
        ? []
        : [
            ...log.find({ type: CORE_TYPES.pluginInstalled }),
            ...log.find({ type: CORE_TYPES.pluginUninstalled }),
          ].sort((a, b) => a.seq - b.seq);
    };

    api.action(action(rinSelfHistory, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input, ctx) => {
        if (whoIs(ctx.caller) !== "owner") throw new RinRefusal("not-owner", "Only the owner can read the self-edit history");
        if (input.edit !== undefined) {
          if (input.cursor !== undefined || input.section === "installed") {
            throw new ValidationError('cannot combine "edit" with "cursor" or "section: installed" in "rin.self.history"');
          }
          const row = getSelfEdit(api.db.client, input.edit);
          if (row === undefined || (input.plugin !== undefined && row.plugin !== input.plugin)) {
            return { mode: selfEdit, edits: [] };
          }
          const entry: SelfEditEntry = {
            edit: row.edit,
            plugin: row.plugin,
            module: row.module,
            hash: row.hash,
            why: row.why,
            mode: row.mode as "ask" | "free",
            at: row.at,
            status: row.status as SelfEditEntry["status"],
            ...(row.detail === null ? {} : { detail: row.detail }),
          };
          return { mode: selfEdit, edits: [formatSelfEdit(entry, input.detail ?? "full")] };
        }

        const section = input.section ?? "edits";
        const limit = input.limit ?? DEFAULT_RIN_PAGE_LIMIT;
        const detail = input.detail ?? "summary";
        const maxBytes = detail === "full" ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
        const allInstalled = listInstalledRinPlugins(api.db.client, loadPluginEvents(), input.plugin);

        if (section === "installed") {
          const filterHash = hashCursorFilter({ section: "installed", plugin: input.plugin ?? null });
          const afterPlugin =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: rinSelfHistory.name,
                  filterHash,
                  keySchema: InstalledCursorSchema,
                }).key.plugin;
          const filtered =
            afterPlugin === undefined
              ? allInstalled
              : allInstalled.filter((entry) => entry.plugin.localeCompare(afterPlugin) > 0);
          const hasMoreRows = filtered.length > limit;
          const page = hasMoreRows ? filtered.slice(0, limit) : filtered;
          const packed = packPageWithinBytes(
            page,
            maxBytes,
            (items, hasMore) => ({
              mode: selfEdit,
              installed: items,
              installedCount: allInstalled.length,
              ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
            }),
            hasMoreRows,
          );
          const hasMore = hasMoreRows || packed.stoppedByBytes;
          const last = packed.items.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: rinSelfHistory.name,
                  f: filterHash,
                  k: { plugin: last.plugin },
                })
              : undefined;
          return {
            mode: selfEdit,
            installed: packed.items,
            installedCount: allInstalled.length,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        }

        const filterHash = hashCursorFilter({ section: "edits", plugin: input.plugin ?? null });
        const after =
          input.cursor === undefined
            ? undefined
            : decodeCursor(input.cursor, {
                action: rinSelfHistory.name,
                filterHash,
                keySchema: SelfEditCursorSchema,
              }).key;
        const rows = listSelfEditsPage(api.db.client, {
          ...(input.plugin === undefined ? {} : { plugin: input.plugin }),
          limit: limit + 1,
          ...(after === undefined ? {} : { after }),
        });
        const hasMoreRows = rows.length > limit;
        const page = hasMoreRows ? rows.slice(0, limit) : rows;
        const packed = packPageWithinBytes(
          page,
          maxBytes,
          (items, hasMore) => ({
            mode: selfEdit,
            edits: items.map((e) => formatSelfEdit(e, detail)),
            installedCount: allInstalled.length,
            ...(hasMore ? { nextCursor: "placeholder", hasMore: true as const } : {}),
          }),
          hasMoreRows,
        );
        const hasMore = hasMoreRows || packed.stoppedByBytes;
        const last = packed.items.at(-1);
        const nextCursor =
          hasMore && last !== undefined
            ? encodeCursor({
                a: rinSelfHistory.name,
                f: filterHash,
                k: { at: last.at, edit: last.edit },
              })
            : undefined;
        return {
          mode: selfEdit,
          edits: packed.items.map((e) => formatSelfEdit(e, detail)),
          installedCount: allInstalled.length,
          ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
        };
      },
    }));

    api.action(
      action(rinCharterRetire, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (whoIs(ctx.caller) !== "owner") throw new RinRefusal("not-owner", "only the owner takes a rule out of Rin's charter");
          ctx.db.transaction((tx) => {
            const rule = getRule(tx.client, input.rule);
            if (rule === undefined) throw new RinRefusal("unknown", `"${input.rule}" is not a rule of the charter`);
            tx.emit(CharterRetired, { rule: input.rule, about: rule.about, ...(input.reason === undefined ? {} : { reason: input.reason }) });
            updateCharterRuleStatus(tx.client, input.rule, "retired");
          });
          return { rule: input.rule };
        },
      }),
    );

    api.summarize(() => {
      if (!api.db.open) return { held: 0, occasions: 0, rules: 0 };
      return {
        held: heldItemCount(api.db.client),
        occasions: openOccasionCount(api.db.client),
        rules: ruledRuleCount(api.db.client),
      };
    });
  }, { summary: "Personal agent inbox, attention, charter, and cases", skill: "niwa-rin" });
}
