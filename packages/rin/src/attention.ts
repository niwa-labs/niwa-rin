/**
 * Rin's attention, without a host: when what she decides reaches the owner, quiet hours, and the safety ceiling.
 *
 * She decides in her main session what to do about something that happened. The mechanics around that decision
 * live here: what she says now waits during the owner's quiet hours, and past a safety ceiling; saying again what
 * was already presented requires insisting by a confirmed rule of her charter.
 */

import type { Decision, HoldReason, RuleId } from "./records.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The owner's quiet hours, as times of day ("HH:MM") in the local time of the host. `from` after `to` crosses midnight. */
export interface QuietHours {
  readonly from: string;
  readonly to: string;
}

/** Quiet hours when the owner says nothing else. */
export const DEFAULT_QUIET: QuietHours = { from: "23:00", to: "08:00" };

/**
 * The safety ceiling: at most `count` things said now within any `windowMs`. It is a guard against a runaway, not
 * a budget she plans with: past it, what she says now waits for his next contact.
 */
export interface Ceiling {
  readonly count: number;
  readonly windowMs: number;
}

export const DEFAULT_CEILING: Ceiling = { count: 12, windowMs: DAY };

/** The minutes after midnight of a time of day. */
export function minutesOf(clock: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (match === null) throw new TypeError(`"${clock}" is not a time of day (HH:MM)`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** The local moment of a time of day on the day of `at`. */
function onDayOf(at: number, minutes: number): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60).getTime();
}

/** Is `at` within the quiet hours? */
export function inQuietHours(at: number, quiet: QuietHours): boolean {
  const from = minutesOf(quiet.from);
  const to = minutesOf(quiet.to);
  const date = new Date(at);
  const now = date.getHours() * 60 + date.getMinutes();
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** The moment the quiet hours that hold at `at` end; undefined when they do not hold. */
export function quietEnds(at: number, quiet: QuietHours): number | undefined {
  if (!inQuietHours(at, quiet)) return undefined;
  const to = minutesOf(quiet.to);
  const today = onDayOf(at, to);
  if (today > at) return today;
  const tomorrow = new Date(at);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return onDayOf(tomorrow.getTime(), to);
}

/** How many more things may be said now: the ceiling less what was said within its window before `at`. */
export function ceilingLeft(said: readonly number[], at: number, ceiling: Ceiling): number {
  const within = said.filter((moment) => moment <= at && moment > at - ceiling.windowMs).length;
  return Math.max(0, ceiling.count - within);
}

/** Where a decision goes. */
export type Route =
  | { readonly kind: "keep" }
  | { readonly kind: "hold"; readonly until: "contact"; readonly why: Extract<HoldReason, "next-contact" | "ceiling"> }
  | { readonly kind: "hold"; readonly until: "quiet-end"; readonly why: "quiet-hours"; readonly at: number }
  | { readonly kind: "say" };

/** What a decision is routed by: the moment, his quiet hours, the ceiling and the moments things were said now. */
export interface RouteContext {
  readonly at: number;
  readonly quiet: QuietHours;
  readonly ceiling: Ceiling;
  readonly said: readonly number[];
}

/** Where a decision goes: nowhere, to the next contact, to the end of his quiet hours, or to him now. */
export function routeOf(decision: Decision, ctx: RouteContext): Route {
  if (decision === "silent" || decision === "note") return { kind: "keep" };
  if (decision === "next-contact") return { kind: "hold", until: "contact", why: "next-contact" };
  return sayNow(ctx);
}

/** Something to be said now: said, or held for the end of his quiet hours, or for his next contact past the ceiling. */
export function sayNow(ctx: RouteContext): Route {
  const ends = quietEnds(ctx.at, ctx.quiet);
  if (ends !== undefined) return { kind: "hold", until: "quiet-end", why: "quiet-hours", at: ends };
  if (ceilingLeft(ctx.said, ctx.at, ctx.ceiling) === 0) return { kind: "hold", until: "contact", why: "ceiling" };
  return { kind: "say" };
}

/**
 * Why telling him about a subject is refused: it was already told, and telling it again is insisting. What only
 * waits is not told yet, and a new decision about it takes the place of the one that waits.
 */
export function repeatRefusal(presented: boolean): string | undefined {
  return presented
    ? "this was already told to the owner: to raise it again, insist by a confirmed rule of the charter"
    : undefined;
}

/** Why insisting is refused: it names no confirmed rule, or nothing was presented to him before to raise again. */
export function insistRefusal(
  presented: boolean,
  rule: RuleId | undefined,
  ruleStatus: "proposed" | "ruled" | "learned" | "declined" | "retired" | undefined,
): string | undefined {
  if (rule === undefined) return "insisting names the rule of the charter it rests on";
  if (ruleStatus !== "ruled") return `"${rule}" is not a confirmed rule of the charter`;
  if (!presented) return "the owner was not told this before: say it, do not insist";
  return undefined;
}
