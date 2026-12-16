/**
 * Rin's charter: how the owner wants her to act, grown from his corrections.
 *
 * Every correction is written down (`rin.corrected`). When corrections about one thing repeat, she is asked whether
 * a rule should cover them. An owner-confirmed rule and a learned communication preference have separate
 * records and authority.
 */

import { previewText } from "@niwa-labs/niwa/core";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import type { CommunicationPreference, CorrectionId, CorrectionItem, NoteChange, RuleId, RuleItem, Topic } from "./records.ts";

/** How many corrections about one thing, not yet covered, make a rule due. */
export const DEFAULT_RULE_AFTER = 2;

/** The guidance learned under each communication choice. */
export const COMMUNICATION_TEXT: Readonly<Record<CommunicationPreference, string>> = {
  concise: "Keep communication about this topic brief.",
  "more-context": "Include the relevant context when communicating about this topic.",
  "bullet-list": "Use bullets to present multiple points about this topic.",
  "plain-language": "Use plain language when communicating about this topic.",
  "no-humor": "Leave humor out of communication about this topic.",
  "action-first": "Lead with any action the owner needs to take on this topic.",
  "next-contact": "Prefer the owner's next contact for routine updates about this topic.",
};

/** A correction, with the rule that covers it once one was proposed for it. */
export interface Correction {
  readonly correction: CorrectionId;
  readonly about: Topic;
  readonly what: string;
  readonly by: TurnAuthor;
  readonly at: number;
  readonly rule?: RuleId;
  readonly seq: number;
  readonly source?: string;
  /** The note of her memory it is about: its words are read from memory when it is shown. */
  readonly note?: NoteChange;
}

/** A rule, from its proposal. */
export interface Rule {
  readonly rule: RuleId;
  readonly about: Topic;
  readonly text: string;
  readonly status: RuleItem["status"];
  readonly corrections: CorrectionId[];
  readonly by?: TurnAuthor;
  readonly learning?: {
    readonly preference: CommunicationPreference;
    readonly basis: "explicit" | "pattern";
    readonly evidence: Array<{ readonly correction: CorrectionId; readonly record: string; readonly source: string }>;
  };
  readonly at: number;
  readonly seq: number;
}

/** Allowed status transitions for charter rules. */
export const CHARTER_RULE_TRANSITIONS: Readonly<Record<"ruled" | "declined" | "retired", readonly Rule["status"][]>> = {
  ruled: ["proposed"],
  declined: ["proposed"],
  retired: ["proposed", "ruled", "learned"],
};

/** The rules as she reads them, one a line; empty when there is none. */
export function charterText(rules: readonly Pick<RuleItem, "rule" | "about" | "text">[]): string {
  return rules.map((rule) => `- ${rule.rule} (${rule.about}): ${rule.text}`).join("\n");
}

/** A rule as it is read in full detail. */
export function ruleView(rule: Rule): RuleItem {
  return formatRule(rule, "full");
}

/** A rule formatted at either summary or full detail. Summary omits correction ID arrays and learning evidence. */
export function formatRule(rule: Rule, detail: "summary" | "full"): RuleItem {
  if (detail === "full") {
    return {
      rule: rule.rule,
      about: rule.about,
      text: rule.text,
      status: rule.status,
      correctionsCount: rule.corrections.length,
      corrections: rule.corrections,
      ...(rule.by === undefined ? {} : { by: rule.by }),
      ...(rule.learning === undefined
        ? {}
        : {
            learning: {
              preference: rule.learning.preference,
              basis: rule.learning.basis,
              evidenceCount: rule.learning.evidence.length,
              evidence: rule.learning.evidence,
            },
          }),
    };
  }
  const preview = previewText(rule.text);
  return {
    rule: rule.rule,
    about: rule.about,
    text: preview.text,
    ...(preview.truncated === true ? { truncated: true as const, totalChars: preview.totalChars } : {}),
    status: rule.status,
    correctionsCount: rule.corrections.length,
    ...(rule.learning === undefined
      ? {}
      : {
          learning: {
            preference: rule.learning.preference,
            basis: rule.learning.basis,
            evidenceCount: rule.learning.evidence.length,
          },
        }),
  };
}

/** A correction as it is read; `what` is the words it is shown with, which for a note of hers are read from memory. */
export function correctionView(
  correction: Correction,
  what: string = correction.what,
  detail: "summary" | "full" = "full",
): CorrectionItem {
  const shown = detail === "full" ? { text: what } : previewText(what);
  return {
    correction: correction.correction,
    about: correction.about,
    what: shown.text,
    ...(shown.truncated === true ? { truncated: true as const, totalChars: shown.totalChars } : {}),
    by: correction.by,
    at: correction.at,
    ...(correction.rule === undefined ? {} : { rule: correction.rule }),
  };
}

export type { CorrectionId, NoteChange, RuleId, Topic, TurnAuthor };
