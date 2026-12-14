/**
 * Pure browser-safe view models and formatting helpers for Rin's trusted Studio screens.
 *
 * Zero React imports so unit tests can verify grouping, ordering, conversation merging,
 * and text humanization directly.
 */

import type {
  AttentionItem as AttentionView,
  ConversationMessage,
  ItemStatus,
  RuleItem as RuleView,
} from "../actions.ts";
import type { ContinuitySignal, ContinuityWs, PersonalItem } from "../now-contracts.ts";

/** The items of her attention, as the page groups them. */
export interface AttentionGroups {
  /** What waits for him, or is sending. */
  readonly waiting: AttentionView[];
  /** What she told him, now or at a contact. */
  readonly told: AttentionView[];
  /** What was dropped with its occasion or dismissed. */
  readonly closed: AttentionView[];
}

const newestFirst = (a: AttentionView, b: AttentionView) => b.at - a.at;

export function attentionGroups(items: readonly AttentionView[]): AttentionGroups {
  const of = (statuses: readonly AttentionView["status"][]) =>
    items.filter((item) => statuses.includes(item.status)).sort(newestFirst);
  return {
    waiting: of(["held", "sending"]),
    told: of(["said", "unsure", "brought"]),
    closed: of(["dropped", "dismissed"]),
  };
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

/** Concise summary of waiting attention items from either a list or a countsOnly object. */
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

/** One rule as the charter screen lists it. */
export interface CharterRow {
  readonly rule: string;
  readonly about: string;
  readonly text: string;
  readonly status: RuleView["status"];
  readonly label: string;
  readonly corrections: number;
}

const RULE_ORDER: Record<RuleView["status"], number> = {
  proposed: 0,
  ruled: 1,
  learned: 2,
  declined: 3,
  retired: 4,
};

const RULE_LABEL: Record<RuleView["status"], string> = {
  proposed: "Ждёт подтверждения",
  ruled: "Действует",
  learned: "Вывела Рин",
  declined: "Отклонено",
  retired: "Снято",
};

/** Her charter: what waits for his word first, then active rules, then the rest. */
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

/** The agents she leads: every agent of the host except herself. */
export function ledAgents<T extends { readonly name: string }>(agents: readonly T[], self = "rin"): T[] {
  return agents.filter((agent) => agent.name !== self);
}

const DELIVERY: Record<NonNullable<ConversationMessage["delivery"]>, string> = {
  waiting: "Ждёт обработки",
  delivered: "Доставлено Рин",
  unsent: "Не доставлено",
  "possibly-sent": "Доставка не подтверждена",
};

/** One line of the conversation: who spoke, what, and for owner messages, delivery state. */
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

export type ConversationWindow = {
  readonly messages: readonly ConversationMessage[];
  readonly nextCursor?: string | undefined;
};

/**
 * A refreshed tail supersedes matching rows, including their delivery receipts.
 * A disconnected tail keeps its own cursor so any gap can still be paged through.
 */
export function refreshConversation(
  previous: ConversationWindow,
  tail: ConversationWindow,
): ConversationWindow {
  const first = tail.messages[0];
  const overlap = first ? previous.messages.findIndex((row) => row.id === first.id) : -1;
  if (overlap < 0 || !tail.nextCursor) return tail;
  return {
    messages: [...previous.messages.slice(0, overlap), ...tail.messages],
    nextCursor: previous.nextCursor,
  };
}

export function prependConversation(
  window: ConversationWindow,
  older: ConversationWindow,
  cursor: string,
): ConversationWindow {
  if (window.nextCursor !== cursor) return window;
  const seen = new Set(window.messages.map((row) => row.id));
  return {
    messages: [...older.messages.filter((row) => !seen.has(row.id)), ...window.messages],
    nextCursor: older.nextCursor === cursor ? undefined : older.nextCursor,
  };
}

// ---------------------------------------------------------------------------
// Labels & constants shared across Rin screens
// ---------------------------------------------------------------------------

export const OCCASION_LABEL: Readonly<Record<string, string>> = {
  agent: "Агент",
  case: "Открытое дело",
  ci: "Проверки",
  continuity: "Наблюдение",
  reminder: "Напоминание",
  task: "Задача",
  question: "Вопрос",
  workflow: "Сценарий",
};

export const HISTORY_STATUS_TABS: ReadonlyArray<{ readonly status: ItemStatus; readonly label: string }> = [
  { status: "said", label: "Доставлено" },
  { status: "brought", label: "Обсуждено" },
  { status: "dropped", label: "Неактуально" },
  { status: "dismissed", label: "Скрыто" },
];

export const PROMISE_STATUS: Readonly<Record<string, string>> = {
  proposed: "Ждёт подтверждения",
  open: "Открыто",
  due: "Срок наступил",
  kept: "Выполнено",
  "kept-late": "Выполнено с опозданием",
  missed: "Просрочено",
  cancelled: "Отменено",
  declined: "Отклонено",
};

export const AGENT_STATUS: Readonly<Record<string, string>> = {
  new: "Новый",
  working: "В работе",
  asleep: "Неактивен",
};

export const MODULE_STATUS: Readonly<Record<string, string>> = {
  pending: "Ждёт решения",
  proposed: "Ждёт решения",
  installing: "Устанавливается",
  installed: "Установлен",
  declined: "Отклонён",
  cancelled: "Отменён",
  expired: "Срок истёк",
  "not-his": "Подтверждение владельца не получено",
  failed: "Ошибка установки",
  unknown: "Итог неизвестен",
};

// ---------------------------------------------------------------------------
// Presentation helpers migrated from `examples/rin-now/` for `rin.now`
// ---------------------------------------------------------------------------

const PATH_RE =
  /((?:[a-z]:)?[\\/](?:Users|home|private|var|tmp|opt|mnt|Volumes|root|workspace|workspaces)[\\/]|~[\\/]|file:\/\/)[^\n]*/i;
const ENVELOPE_RE =
  /(?:^\s*[\[{]|[{\[]\s*(?:["'{\[\]}]|-?\d+[,\]]|(?:true|false|null)[,\]])|["'](?:kind|callId|CommandLine|input|target|toolSummary|locator|type|content)["']\s*:|["'][^"'\s]{1,60}["']\s*:\s*["'{[]|<\/?[a-z][\w:-]*(?:\s|\/?>|$)|<\?xml|<!\[CDATA|&lt;\/?[\w-]+|```|^(\$ |cmd:|bash -c|zsh -c)|(?:^|\s)(?:grep|rg|cd|cat|sed|git diff)\s+[-./]|(?:[\\/][\w.-]+){5,})/i;

function normalizeText(s: string): string {
  return s
    .replace(/\u001b\[[\d;]*m/g, "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, Math.max(1, n - 1)).trimEnd()}…` : s;
}

export function technical(value: unknown): boolean {
  if (typeof value !== "string") return value != null && typeof value === "object";
  const plain = normalizeText(value.slice(0, 32000)).replace(/\\+(["/])/g, "$1");
  return value.length > 32000 || PATH_RE.test(plain) || ENVELOPE_RE.test(plain) || /\S{125}/.test(plain);
}

export function rawText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

export function humanizeOrCollapse(value: unknown): string {
  const s = normalizeText(rawText(value).slice(0, 32000)).replace(/\\+(["/])/g, "$1");
  if (/task-notification/i.test(s)) return "Уведомление о задаче";
  const names: Record<string, string> = {
    run_command: "Команда терминала",
    exec_command: "Команда терминала",
    edit_file: "Изменение файла",
    write_file: "Запись файла",
    read_file: "Чтение файла",
    apply_patch: "Изменение кода",
    search: "Поиск",
  };
  const name = s.match(/"name"\s*:\s*"([\w.-]+)"/)?.[1] ?? "";
  const tool = Object.hasOwn(names, name)
    ? names[name]!
    : /tool[-_]call/i.test(s)
      ? "Вызов инструмента"
      : /tool[-_]result/i.test(s)
        ? "Результат инструмента"
        : "";
  const summary = s.match(/"(?:toolSummary|summary)"\s*:\s*"([^"\\]{3,300})"/)?.[1];
  if (summary && !technical(summary)) return summary;
  if (tool) return tool;
  if (ENVELOPE_RE.test(s)) return "Техническая запись";
  if (PATH_RE.test(s)) return clip(s.split(PATH_RE)[0]?.replace(/[·:\s—-]+$/, "") ?? "", 90) || "Локальный файл";
  return "Техническая запись";
}

export function cleanText(value: unknown, max = 180, fallback = ""): string {
  if (value == null) return fallback;
  const s = technical(value) ? humanizeOrCollapse(value) : normalizeText(String(value));
  return clip(s || fallback, max);
}

export function projectName(value: unknown): string {
  if (typeof value !== "string" || ["default", "@host"].includes(value)) return "";
  const head = value.trim().split(/[\\/]/)[0] ?? "";
  if (ENVELOPE_RE.test(head)) return "";
  const parts = value
    .trim()
    .replace(/^[a-z]:/i, "")
    .split(/[\\/]/)
    .filter(Boolean);
  if (parts.length < 1 || (/^(?:Users|home)$/i.test(parts[0] ?? "") && parts.length < 3)) return "";
  const tail = parts.at(-1)!;
  if (
    technical(tail) ||
    /[\n\r]/.test(value) ||
    /^[a-f\d-]{16,}$|^(?:scope|project)[-:][a-f\d-]{6,}$/i.test(tail) ||
    /[{}<>"'|:=]/.test(tail)
  ) {
    return "";
  }
  return clip(tail, 32);
}

export type MergedAttentionItem =
  | (ContinuitySignal & { readonly source: "signal" })
  | (PersonalItem & { readonly source: "personal" });

/** Merge Continuity signals with Rin personal items, deduplicating linked signal IDs. */
export function mergeAttention(
  signals: readonly ContinuitySignal[],
  personal: readonly PersonalItem[] = [],
): MergedAttentionItem[] {
  const merged: MergedAttentionItem[] = signals.map((s) => ({ ...s, source: "signal" as const }));
  for (const item of personal) {
    const key = item.signalId ?? item.id;
    const alreadyPresent = merged.some((existing) =>
      existing.source === "signal" ? existing.id === key : (existing.signalId ?? existing.id) === key,
    );
    if (!alreadyPresent) {
      merged.push({ ...item, source: "personal" as const });
    }
  }
  return merged;
}

export function streamTitle(w: Pick<ContinuityWs, "title" | "goal" | "delta">): string {
  const headline = [w.title, w.goal, w.delta?.text].find((x) => x && !technical(x));
  if (headline) return cleanText(headline, 115);
  return cleanText(w.goal || w.delta?.text || w.title, 115, "Линия работы");
}

export function workstreamStateLabel(w: Pick<ContinuityWs, "state" | "disputed">): string {
  if (w.disputed) return "Есть спор";
  if (w.state === "waiting") return "Ожидает";
  if (w.state === "done") return "Готово";
  if (w.state === "archived") return "Архив";
  return "В работе";
}

export const DETECTOR_META: Readonly<
  Record<string, { readonly caption: string; readonly variant: "default" | "secondary" | "destructive" | "outline" }>
> = {
  return: { caption: "Условие выполнено", variant: "default" },
  contradiction: { caption: "Противоречие", variant: "destructive" },
  promise: { caption: "Обещание", variant: "secondary" },
  unverified: { caption: "Нужна проверка", variant: "outline" },
  overlap: { caption: "Пересечение", variant: "destructive" },
};

const CONTINUITY_LABELS: Readonly<Record<string, string>> = {
  memory: "Память",
  status: "Статус",
  active: "В работе",
  waiting: "Ожидает",
  done: "Завершено",
  archived: "Архив",
  provisional: "Предварительно",
  candidate: "Предложено",
  armed: "Следим",
  matched: "Есть совпадение",
  fired: "Условие выполнено",
  resolved: "Закрыто",
  cancelled: "Отменено",
  expired: "Истекло",
  owner: "Владелец",
  assistant: "Ассистент",
  tool: "Инструмент",
  system: "Система",
  external: "Внешний источник",
  unknown: "Неизвестно",
  intent: "Цель",
  decision: "Решение",
  action: "Действие",
  rejection: "Отказ",
  discovery: "Наблюдение",
  evidence: "Подтверждение",
  loop: "Открытый вопрос",
  condition: "Условие",
  correction: "Уточнение",
  limited: "Частичный охват",
  verified: "Источники проверены",
  withdrawn: "Отозвано",
  observer: "Отдельное чтение",
  warm: "Тёплый кэш",
  receipt: "Результат шага",
  scheduled: "Запланировано",
  leased: "В очереди",
  reading: "Чтение",
  verifying: "Проверка",
  failed: "Ошибка",
  skipped: "Пропущено",
  superseded: "Заменено",
  light: "Сбор эпизодов",
  rem: "Сопоставление",
  deep: "Проверка",
  review: "На рассмотрении",
  complete: "Завершено",
  applying: "Применение",
  queued: "В очереди",
  staged: "Предложено",
  blocked: "Заблокировано",
  stale: "Устарело",
  applied: "Принято",
  rejected: "Отклонено",
  add: "Новая заметка",
  revise: "Исправление",
  supersede: "Замена",
  link: "На страницу",
  unlink: "Убрать со страницы",
  human: "Человек",
  subagent: "Дочерний агент",
  agent: "Агент",
  ephemeral: "Временный процесс",
  workflow: "Рабочий процесс",
  managed: "Под управлением Niwa",
};

export function continuityLabel(value: string): string {
  return Object.hasOwn(CONTINUITY_LABELS, value) ? CONTINUITY_LABELS[value]! : cleanText(value, 28);
}

export function pluralProposals(n: number): string {
  const word =
    n % 10 === 1 && n % 100 !== 11
      ? "предложение"
      : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
        ? "предложения"
        : "предложений";
  return `${String(n)} ${word}`;
}

export function formatRuDate(at: number | undefined): string {
  if (!at) return "";
  return new Date(at).toLocaleString("ru", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRuTime(at: number | undefined): string {
  if (!at) return "";
  return new Date(at).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
}
