// What Rin's page shows, without React: what waits for the owner, what she told him, her charter, the tile.

import { expect, test } from "bun:test";

import { attentionGroups, charterRows, conversationRows, prependConversation, refreshConversation, ledAgents, tileText, whyText } from "../src/cockpit/view.ts";
import type { AttentionItem as AttentionView, RuleItem as RuleView } from "../src/actions.ts";

const item = (n: number, status: AttentionView["status"], extra: Partial<AttentionView> = {}): AttentionView => ({
  item: `att-00000000${n.toString().padStart(2, "0")}`,
  subject: { kind: "occasion", occasion: "occ-0000000001" },
  text: `item ${n}`,
  status,
  at: n * 1000,
  ...extra,
});

test("what waits comes first, then what she told him, then what is closed, newest first in each", () => {
  const groups = attentionGroups([item(1, "said"), item(2, "held", { why: "next-contact" }), item(3, "dropped"), item(4, "sending"), item(5, "held", { why: "quiet-hours" }), item(6, "brought"), item(7, "dismissed")]);
  expect(groups.waiting.map((one) => one.text)).toEqual(["item 5", "item 4", "item 2"]);
  expect(groups.told.map((one) => one.text)).toEqual(["item 6", "item 1"]);
  expect(groups.closed.map((one) => one.text)).toEqual(["item 7", "item 3"]);
});

test("each item says why it waits and how often its occasion came up", () => {
  expect(whyText(item(1, "held", { why: "next-contact" }))).toBe("При следующем разговоре");
  expect(whyText(item(1, "held", { why: "quiet-hours" }))).toBe("После тихих часов");
  expect(whyText(item(1, "held", { why: "ceiling", count: 3 }))).toBe("Достигнут лимит уведомлений · повторов: 3");
  expect(whyText(item(1, "held", { why: "undelivered" }))).toBe("Доставка не удалась");
  expect(whyText(item(1, "sending"))).toBe("Отправляется");
  expect(whyText(item(1, "said", { count: 1 }))).toBe("Доставлено");
});

test("the tile counts what waits for him", () => {
  expect(tileText([])).toBe("Нет отложенных сообщений");
  expect(tileText([item(1, "held"), item(2, "said")])).toBe("Одно отложенное сообщение");
  expect(tileText([item(1, "held"), item(2, "sending"), item(3, "held")])).toBe("Отложенные сообщения: 3");
  expect(tileText({ held: 0, sending: 0 })).toBe("Нет отложенных сообщений");
  expect(tileText({ held: 1, sending: 0 })).toBe("Одно отложенное сообщение");
  expect(tileText({ held: 2, sending: 1 })).toBe("Отложенные сообщения: 3");
});

test("the charter shows what waits for his word first, then the rules, then the rest", () => {
  const rule = (n: number, status: RuleView["status"]): RuleView => ({
    rule: `rule-00000000${n}0`,
    about: "tone",
    text: `rule ${n}`,
    status,
    correctionsCount: n,
  });
  const rows = charterRows([rule(1, "ruled"), rule(2, "declined"), rule(3, "proposed"), rule(4, "retired"), rule(5, "learned")]);
  expect(rows.map((row) => [row.text, row.label, row.corrections])).toEqual([
    ["rule 3", "Ждёт подтверждения", 3],
    ["rule 1", "Действует", 1],
    ["rule 5", "Вывела Рин", 5],
    ["rule 2", "Отклонено", 2],
    ["rule 4", "Снято", 4],
  ]);
});

test("the agents she leads are every agent but herself", () => {
  const agents = [
    { name: "rin", status: "asleep" as const, source: "config" as const },
    { name: "lead", status: "working" as const, source: "runtime" as const },
  ];
  expect(ledAgents(agents).map((one) => one.name)).toEqual(["lead"]);
});

test("the conversation reads oldest first, with where each of his messages stands", () => {
  const rows = conversationRows([
    { id: "msg-000002", from: "rin", text: "Done: two comments", at: 3000 },
    { id: "msg-000001", from: "owner", text: "Review the migration", at: 1000, delivery: "delivered" },
    { id: "msg-000003", from: "owner", text: "And the docs", at: 4000, delivery: "waiting" },
  ]);
  expect(rows.map((row) => [row.who, row.text, row.state])).toEqual([
    ["Вы", "Review the migration", "Доставлено Рин"],
    ["Рин", "Done: two comments", undefined],
    ["Вы", "And the docs", "Ждёт обработки"],
  ]);
});

test("a live tail updates receipts without losing earlier messages or moving the history cursor", () => {
  const row = (n: number) => ({ id: String(n), at: n, from: "owner" as const, text: String(n) });
  const first = { messages: [row(3), row(4)], nextCursor: "before3" };
  const page = { messages: [row(2), row(3)], nextCursor: "before2" };
  const live = { messages: [{ ...row(4), delivery: "delivered" as const }, row(5)], nextCursor: "before4" };
  const history = prependConversation(first, page, "before3");
  const merged = refreshConversation(history, live);
  expect(merged.messages.map(m => m.id)).toEqual(["2", "3", "4", "5"]);
  expect(merged.messages[2]?.delivery).toBe("delivered");
  expect(merged.nextCursor).toBe("before2");
  expect(prependConversation(refreshConversation(first, live), page, "before3")).toEqual(merged);
  expect(prependConversation(merged, page, "before3")).toBe(merged);
  expect(refreshConversation(merged, { messages: [row(10)], nextCursor: "gap" }).nextCursor).toBe("gap");
});
