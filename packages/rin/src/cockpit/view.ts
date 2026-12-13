/** What Rin's page shows, as plain data: the page renders it, and the tests read it without React. */

import type {
  AttentionItem as AttentionView,
  ConversationMessage,
  RuleItem as RuleView,
} from "../actions.ts";

/** The items of her attention, as the page groups them. */
export interface AttentionGroups {
  /** What waits for him, or is Отправляется. */
  readonly waiting: AttentionView[];
  /** What she told him, now or at a contact. */
  readonly told: AttentionView[];
  /** What was dropped with its occasion or Скрыто. */
  readonly closed: AttentionView[];
}

const newestFirst = (a: AttentionView, b: AttentionView) => b.at - a.at;

export function attentionGroups(items: readonly AttentionView[]): AttentionGroups {
  const of = (statuses: readonly AttentionView["status"][]) => items.filter((item) => statuses.includes(item.status)).sort(newestFirst);
  return { waiting: of(["held", "sending"]), told: of(["said", "unsure", "brought"]), closed: of(["dropped", "dismissed"]) };
}

const WHY: Record<NonNullable<AttentionView["why"]>, string> = {
  "next-contact": "При следующем разговоре",
  "quiet-hours": "После тихих часов",
  ceiling: "Достигнут лимит уведомлений",
  undelivered: "Доставка не удалась",
};

const STATUS: Record<AttentionView["status"], string> = {
  held: "Отложено",
  sending: "Отправляется",
  unsure: "Доставка не подтверждена",
  said: "Доставлено",
  brought: "Обсуждено при разговоре",
  dropped: "Потеряло актуальность",
  dismissed: "Скрыто",
};

/** Why an item stands where it does, and how often its occasion came up. */
export function whyText(item: AttentionView): string {
  const why = item.status === "held" && item.why !== undefined ? WHY[item.why] : STATUS[item.status];
  return item.count !== undefined && item.count > 1 ? `${why} · повторов: ${item.count}` : why;
}

/** The tile on the home page, from either an attention item list or a countsOnly summary. */
export function tileText(
  source: readonly AttentionView[] | { readonly held?: number; readonly sending?: number },
): string {
  const waiting = Array.isArray(source)
    ? attentionGroups(source).waiting.length
    : ((source as { readonly held?: number; readonly sending?: number }).held ?? 0) +
      ((source as { readonly held?: number; readonly sending?: number }).sending ?? 0);
  if (waiting === 0) return "Нет отложенных сообщений";
  return waiting === 1 ? "Одно отложенное сообщение" : `Отложенные сообщения: ${waiting}`;
}

/** One rule as the page lists it. */
export interface CharterRow {
  readonly rule: string;
  readonly about: string;
  readonly text: string;
  readonly status: RuleView["status"];
  readonly label: string;
  readonly corrections: number;
}

const RULE_ORDER: Record<RuleView["status"], number> = { proposed: 0, ruled: 1, learned: 2, declined: 3, retired: 4 };
const RULE_LABEL: Record<RuleView["status"], string> = { proposed: "Ждёт подтверждения", ruled: "Действует", learned: "Вывела Рин", declined: "Отклонено", retired: "Снято" };

/** Her charter: what waits for his word first, then the rules Действует, then the rest. */
export function charterRows(rules: readonly RuleView[]): CharterRow[] {
  return rules
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => RULE_ORDER[a.rule.status] - RULE_ORDER[b.rule.status] || a.index - b.index)
    .map(({ rule }) => ({
      rule: rule.rule,
      about: rule.about,
      text: rule.text,
      status: rule.status,
      label: RULE_LABEL[rule.status],
      corrections: rule.correctionsCount ?? rule.corrections?.length ?? 0,
    }));
}

/** The agents she leads: every agent of the host but herself. */
export function ledAgents<T extends { readonly name: string }>(agents: readonly T[], self = "rin"): T[] {
  return agents.filter((agent) => agent.name !== self);
}

const DELIVERY: Record<NonNullable<ConversationMessage["delivery"]>, string> = {
  waiting: "Ждёт обработки",
  delivered: "Доставлено Рин",
  unsent: "Не доставлено",
  "possibly-sent": "Доставка не подтверждена",
};

/** One line of the conversation: who spoke, what, and for what he wrote, where it stands. */
export interface ConversationRow {
  readonly turn?: string;
  readonly id: string;
  readonly who: string;
  readonly text: string;
  readonly at: number;
  readonly state?: string;
}

/** The conversation, oldest first as it was written. */
export function conversationRows(messages: readonly ConversationMessage[]): ConversationRow[] {
  return [...messages]
    .sort((a, b) => a.at - b.at)
    .map((message) => ({
      id: message.id,
      ...(message.turn === undefined ? {} : { turn: message.turn }),
      who: message.from === "owner" ? "Вы" : "Рин",
      text: message.text,
      at: message.at,
      ...(message.delivery === undefined ? {} : { state: DELIVERY[message.delivery] }),
    }));
}

export type ConversationWindow = { messages: readonly ConversationMessage[]; nextCursor?: string | undefined };

/** A refreshed tail supersedes matching rows, including their delivery receipts.
 * A disconnected tail must keep its own cursor so a gap can be paged through. */
export function refreshConversation(previous: ConversationWindow, tail: ConversationWindow): ConversationWindow {
  const first = tail.messages[0];
  const overlap = first ? previous.messages.findIndex(row => row.id === first.id) : -1;
  if (overlap < 0 || !tail.nextCursor) return tail;
  return { messages: [...previous.messages.slice(0, overlap), ...tail.messages], nextCursor: previous.nextCursor };
}

export function prependConversation(window: ConversationWindow, older: ConversationWindow, cursor: string): ConversationWindow {
  if (window.nextCursor !== cursor) return window;
  const seen = new Set(window.messages.map(row => row.id));
  return {
    messages: [...older.messages.filter(row => !seen.has(row.id)), ...window.messages],
    nextCursor: older.nextCursor === cursor ? undefined : older.nextCursor,
  };
}
