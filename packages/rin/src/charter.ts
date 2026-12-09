/**
 * Rin's charter: how the owner wants her to act, grown from his corrections.
 *
 * Every correction is written down (`rin.corrected`). When corrections about one thing repeat, she is asked whether
 * a rule should cover them. An owner-confirmed rule and a learned communication preference have separate
 * records and authority.
 */

import type { TurnAuthor } from "@niwa-labs/agent/records";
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
export interface Correction extends CorrectionItem {
  readonly seq: number;
  readonly source?: string;
  /** The note of her memory it is about: its words are read from memory when it is shown. */
  readonly note?: NoteChange;
}

/** A rule, from its proposal. */
export interface Rule extends RuleItem {
  readonly at: number;
}

/** Allowed status transitions for charter rules. */
export const CHARTER_RULE_TRANSITIONS: Readonly<Record<"ruled" | "declined" | "retired", readonly Rule["status"][]>> = {
  ruled: ["proposed"],
  declined: ["proposed"],
  retired: ["proposed", "ruled", "learned"],
};

/** The rules as she reads them, one a line; empty when there is none. */
export function charterText(rules: readonly RuleItem[]): string {
  return rules.map((rule) => `- ${rule.rule} (${rule.about}): ${rule.text}`).join("\n");
}

/** A rule as it is read. */
export function ruleView({ at: _at, ...rule }: Rule): RuleItem {
  return rule;
}

/** A correction as it is read; `what` is the words it is shown with, which for a note of hers are read from memory. */
export function correctionView(correction: Correction, what: string = correction.what): CorrectionItem {
  return {
    correction: correction.correction,
    about: correction.about,
    what,
    by: correction.by,
    at: correction.at,
    ...(correction.rule === undefined ? {} : { rule: correction.rule }),
  };
}

export type { CorrectionId, NoteChange, RuleId, Topic, TurnAuthor };
