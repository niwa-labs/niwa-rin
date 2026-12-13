/** Rin's page: talking to her, what she holds and told, her charter, her promises, her memory, the agents she leads. */

import { useState } from "react";

import type { agentList, agentTell } from "@niwa-labs/agent/records";
import type { commitmentList } from "@niwa-labs/commitments/records";
import type { memoryTop } from "@niwa-labs/memory/records";
import { requestOpen } from "@niwa-labs/requests/records";
import { EntityLink, PageLink, useAction, useCall, useViewer, recordList, useProjection, type ActionRefLike } from "@niwa-labs/cockpit-sdk";
import { Alert, Button, Card, ChatComposer, ChatDay, ChatMessage, ChatStatus, ChatViewport, CopyValue, EmptyState, FileRef, Markdown, PageHeading, Tabs, TabsContent, TabsList, TabsTrigger } from "@niwa-labs/ui-kit";
import { z } from "zod";

import {
  rinAttention,
  rinCaseClose,
  rinCaseList,
  rinCharter,
  rinCharterRetire,
  rinConversation,
  rinDismiss,
  rinSelfHistory,
  type AttentionItem as AttentionView,
  type CaseView,
  type ItemStatus,
} from "../actions.ts";
import { attentionGroups, charterRows, conversationRows, prependConversation, refreshConversation, type ConversationWindow, ledAgents, tileText, whyText } from "./view.ts";

// Cross-package `./records` entries that pull `sessions` (`node:os`) stay type-only in the browser bundle.
function reference<T extends ActionRefLike<unknown, unknown>>(name: string): T {
  return { name, input: { "~standard": {} }, output: { "~standard": {} } } as unknown as T;
}
const agentsAction = reference<typeof agentList>("agent.list");
const tellAction = reference<typeof agentTell>("agent.tell");
const commitmentsAction = reference<typeof commitmentList>("commitment.list");
const memoryAction = reference<typeof memoryTop>("memory.top");
const Uninstall = z.object({ plugin: z.string(), hash: z.string() });
const uninstallAction = { name: "plugin.uninstall", input: Uninstall, output: Uninstall } as const;

const RIN = "rin";
const REPLY_ROUTE = { channel: "cockpit", conversation: RIN } as const;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <h2>{title}</h2>
      {children}
    </Card>
  );
}

function Quiet({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function Pager({
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  prevLabel = "Назад",
  nextLabel = "Дальше",
}: {
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  prevLabel?: string;
  nextLabel?: string;
}) {
  if (!hasPrev && !hasNext) return null;
  return (
    <div className="flex items-center gap-2 pt-1">
      {hasPrev ? (
        <Button type="button" variant="outline" size="sm" onClick={onPrev}>
          {prevLabel}
        </Button>
      ) : null}
      {hasNext ? (
        <Button type="button" variant="outline" size="sm" onClick={onNext}>
          {nextLabel}
        </Button>
      ) : null}
    </div>
  );
}

const conversationInput = { conversation: REPLY_ROUTE.conversation, detail: "full", limit: 30 } as const;
const suggestions = ["Что требует моего внимания?", "Какие дела открыты?", "Подведи итоги дня"];

function Conversation() {
  const viewer = useViewer();
  const tell = useAction(tellAction);
  const earlier = useAction(rinConversation);
  const tail = useCall(rinConversation, conversationInput, {
    refreshOn: { types: ["message.sent", "agent.turn.delivered", "agent.turn.failed", "agent.turn.replied"] },
  });
  const [history, setHistory] = useState<ConversationWindow>({ messages: [] });
  const [latest, setLatest] = useState<typeof tail.data>();
  if (tail.data && tail.data !== latest) {
    setLatest(tail.data);
    setHistory(current => refreshConversation(current, tail.data!));
  }
  const cursor = history.nextCursor;
  function loadEarlier() {
    if (!cursor || earlier.isPending) return;
    earlier.mutate({ ...conversationInput, cursor }, {
      onSuccess: page => setHistory(current => prependConversation(current, page, cursor)),
    });
  }
  const rows = conversationRows(history.messages);
  const last = history.messages.at(-1);
  const waiting = last?.from === "owner" && (last.delivery === "waiting" || last.delivery === "delivered");
  return (
    <section className="nw-rin-chat" aria-label="Разговор с Рин">
      {tail.error && <Alert>{tail.error.message}</Alert>}
      {earlier.error && <Alert>{earlier.error.message}</Alert>}
      <ChatViewport
        items={rows}
        itemKey={row => row.id}
        preserveScrollAnchor
        onLoadEarlier={cursor ? loadEarlier : undefined}
        loadingEarlier={earlier.isPending}
        estimateSize={() => 128}
        empty={tail.isPending ? "Загружаю разговор…" : !tail.error && (
          <EmptyState title="С чего начнём?" icon={<span className="nw-rin-star" aria-hidden>✦</span>}>
            <p>Напишите Рин или выберите подсказку ниже.</p>
          </EmptyState>
        )}
        renderItem={(row, index) => {
          const prev = rows[index - 1];
          return (
            <div data-slot="rin-message" data-who={row.who} data-turn={row.turn}>
              {(!prev || new Date(prev.at).toDateString() !== new Date(row.at).toDateString()) && <ChatDay at={row.at} />}
              <ChatMessage mine={row.who === "Вы"} text={row.text} author={row.who} at={row.at} status={row.state} />
            </div>
          );
        }}
      />
      {waiting && <ChatStatus>{last.delivery === "waiting" ? "В очереди на обработку" : "Ждём ответа Рин"}</ChatStatus>}
      {viewer.can(tellAction.name) && <ChatComposer
        placeholder="Написать Рин"
        suggestions={latest && !rows.length ? suggestions : undefined}
        onSend={async text => {
          await tell.mutateAsync({ agent: RIN, text, replyTo: REPLY_ROUTE });
          void tail.refetch();
        }}
      />}
    </section>
  );
}

const OCCASION_LABEL: Readonly<Record<string, string>> = {
  agent: "Агент", case: "Открытое дело", ci: "Проверки", reminder: "Напоминание", task: "Задача", question: "Вопрос", workflow: "Сценарий",
};

function Item({ item, owner }: { item: AttentionView; owner: boolean }) {
  const dismiss = useAction(rinDismiss);
  const open = item.status === "held" || item.status === "sending" || item.status === "unsure" || item.status === "said" || item.status === "brought";
  const kind = item.kind === undefined ? undefined : OCCASION_LABEL[item.kind];
  return (
    <li data-slot="rin-attention" data-status={item.status} className="flex min-w-0 flex-wrap items-start gap-3 border-b px-3 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-col">
        <span className="text-sm">{item.text}</span>
        <span className="text-xs text-muted-foreground">
          {kind === undefined ? "" : `${kind} · `}
          {whyText(item)} · {new Date(item.at).toLocaleString("ru")}
        </span>
      </div>
      {owner && open ? (
        <Button className="ml-auto" variant="outline" size="sm" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ item: item.item })}>
          Скрыть
        </Button>
      ) : null}
      {dismiss.isError ? <p role="alert" className="w-full text-xs text-destructive">{dismiss.error.message}</p> : null}
    </li>
  );
}

const HISTORY_STATUS_TABS: ReadonlyArray<{ readonly status: ItemStatus; readonly label: string }> = [
  { status: "said", label: "Доставлено" },
  { status: "brought", label: "Обсуждено" },
  { status: "dropped", label: "Неактуально" },
  { status: "dismissed", label: "Скрыто" },
];

function Attention() {
  const viewer = useViewer();
  const [activeCursors, setActiveCursors] = useState<string[]>([]);
  const [unsureCursors, setUnsureCursors] = useState<string[]>([]);
  const [historyStatus, setHistoryStatus] = useState<ItemStatus>("said");
  const [historyCursors, setHistoryCursors] = useState<string[]>([]);

  const activeCursor = activeCursors.at(-1);
  const unsureCursor = unsureCursors.at(-1);
  const historyCursor = historyCursors.at(-1);

  const counts = useCall(rinAttention, { countsOnly: true }, { refreshOn: { types: ["rin.*"] } });
  const active = useCall(
    rinAttention,
    { detail: "full", limit: 20, ...(activeCursor === undefined ? {} : { cursor: activeCursor }) },
    { refreshOn: { types: ["rin.*"] } },
  );
  // Load unsure items explicitly so an empty or large first page never hides an unconfirmed delivery.
  const unsure = useCall(
    rinAttention,
    { status: "unsure", detail: "full", limit: 20, ...(unsureCursor === undefined ? {} : { cursor: unsureCursor }) },
    { refreshOn: { types: ["rin.*"] } },
  );
  const history = useCall(
    rinAttention,
    { status: historyStatus, detail: "full", limit: 20, ...(historyCursor === undefined ? {} : { cursor: historyCursor }) },
    { refreshOn: { types: ["rin.*"] } },
  );

  if (active.isPending || unsure.isPending) return <Quiet>Загружаем…</Quiet>;
  if (active.isError) return <p role="alert" className="text-sm text-destructive">{active.error.message}</p>;
  if (unsure.isError) return <p role="alert" className="text-sm text-destructive">{unsure.error.message}</p>;

  const waitingItems = attentionGroups(active.data.items ?? []).waiting;
  const unsureItems = unsure.data.items ?? [];
  const historyItems = history.data?.items ?? [];
  const statusCounts = counts.data?.counts;
  const historyTotal =
    statusCounts === undefined
      ? historyItems.length
      : statusCounts.said + statusCounts.brought + statusCounts.dropped + statusCounts.dismissed;

  const list = (items: AttentionView[]) => (
    <ul className="rounded-lg border bg-card">{items.map((item) => <Item key={item.item} item={item} owner={viewer.owner} />)}</ul>
  );

  return (
    <>
      <Section title="Отложенные сообщения">
        {waitingItems.length ? list(waitingItems) : <Quiet>У Рин нет сообщений, ожидающих доставки.</Quiet>}
        <Pager
          hasPrev={activeCursors.length > 0}
          hasNext={active.data.nextCursor !== undefined}
          onPrev={() => setActiveCursors((stack) => stack.slice(0, -1))}
          onNext={() => {
            if (active.data.nextCursor !== undefined) {
              setActiveCursors((stack) => [...stack, active.data.nextCursor!]);
            }
          }}
        />
      </Section>
      {unsureItems.length > 0 ? (
        <Section title={`Доставка не подтверждена (${statusCounts?.unsure ?? unsureItems.length})`}>
          {list(unsureItems)}
          <Pager
            hasPrev={unsureCursors.length > 0}
            hasNext={unsure.data.nextCursor !== undefined}
            onPrev={() => setUnsureCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (unsure.data.nextCursor !== undefined) {
                setUnsureCursors((stack) => [...stack, unsure.data.nextCursor!]);
              }
            }}
          />
        </Section>
      ) : null}
      {historyTotal > 0 ? (
        <details className="space-y-2">
          <summary className="cursor-pointer text-sm font-medium">История уведомлений ({historyTotal})</summary>
          <div className="flex flex-wrap gap-1">
            {HISTORY_STATUS_TABS.map((tab) => (
              <Button
                key={tab.status}
                type="button"
                size="sm"
                variant={historyStatus === tab.status ? "default" : "outline"}
                onClick={() => {
                  setHistoryStatus(tab.status);
                  setHistoryCursors([]);
                }}
              >
                {tab.label}
                {statusCounts === undefined ? "" : ` (${statusCounts[tab.status]})`}
              </Button>
            ))}
          </div>
          {history.isPending ? (
            <Quiet>Загружаем…</Quiet>
          ) : history.isError ? (
            <p role="alert" className="text-sm text-destructive">{history.error.message}</p>
          ) : historyItems.length > 0 ? (
            <>
              {list(historyItems)}
              <Pager
                hasPrev={historyCursors.length > 0}
                hasNext={history.data?.nextCursor !== undefined}
                onPrev={() => setHistoryCursors((stack) => stack.slice(0, -1))}
                onNext={() => {
                  if (history.data?.nextCursor !== undefined) {
                    setHistoryCursors((stack) => [...stack, history.data.nextCursor!]);
                  }
                }}
              />
            </>
          ) : (
            <Quiet>Записей с этим статусом нет.</Quiet>
          )}
        </details>
      ) : null}
    </>
  );
}

function CaseRow({ item, canClose }: { item: CaseView; canClose: boolean }) {
  const close = useAction(rinCaseClose);
  return (
    <li className="flex min-w-0 flex-wrap items-start gap-2 py-2">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="break-words text-sm font-medium">{item.subject}</p>
        <p className="whitespace-pre-wrap break-words text-sm">Ждём {item.expected}</p>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <time dateTime={new Date(item.due).toISOString()}>Срок {new Date(item.due).toLocaleString("ru")}</time>
          <CopyValue value={item.case} />
        </div>
      </div>
      {canClose ? (
        <Button type="button" variant="outline" size="sm" disabled={close.isPending || close.isSuccess} onClick={() => close.mutate({ case: item.case })}>
          Закрыть дело
        </Button>
      ) : null}
      {close.isError ? <p role="alert" className="w-full text-xs text-destructive">{close.error.message}</p> : null}
    </li>
  );
}

function OpenCases() {
  const viewer = useViewer();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const open = useCall(
    rinCaseList,
    { limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { refreshOn: { types: ["rin.case.*", "request.answered", "agent.turn.replied"] } },
  );
  if (open.isPending) return <Quiet>Загружаем дела…</Quiet>;
  if (open.isError) return <p role="alert" className="text-sm text-destructive">{open.error.message}</p>;
  if (open.data.cases.length === 0 && cursors.length === 0) return <Quiet>Открытых дел пока нет.</Quiet>;
  const canClose = viewer.can(rinCaseClose.name);
  return (
    <div className="space-y-2">
      <ul className="divide-y rounded-lg border bg-card px-3">
        {open.data.cases.map((item) => <CaseRow key={item.case} item={item} canClose={canClose} />)}
      </ul>
      <Pager
        hasPrev={cursors.length > 0}
        hasNext={open.data.nextCursor !== undefined}
        onPrev={() => setCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (open.data.nextCursor !== undefined) setCursors((stack) => [...stack, open.data.nextCursor!]);
        }}
      />
    </div>
  );
}

function Charter() {
  const viewer = useViewer();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const active = useCall(
    rinCharter,
    { detail: "full", limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { refreshOn: { types: ["rin.charter.*", "rin.corrected"] } },
  );
  const proposed = useCall(
    rinCharter,
    { status: "proposed", detail: "full", limit: 20 },
    { refreshOn: { types: ["rin.charter.*", "rin.corrected"] } },
  );
  const retire = useAction(rinCharterRetire);
  if (active.isPending || proposed.isPending) return <Quiet>Загружаем…</Quiet>;
  if (active.isError) return <p role="alert" className="text-sm text-destructive">{active.error.message}</p>;
  if (proposed.isError) return <p role="alert" className="text-sm text-destructive">{proposed.error.message}</p>;
  const combined = [...(proposed.data.rules ?? []), ...(active.data.rules ?? [])];
  const rows = charterRows(combined);
  return rows.length === 0 && cursors.length === 0 ? (
    <Quiet>В уставе пока нет правил. Учтено поправок: {active.data.correctionsCount}.</Quiet>
  ) : (
    <div className="space-y-2">
      <ul className="flex flex-col gap-2">
        {rows.map((row) => (
          <li key={row.rule} data-slot="rin-rule" data-status={row.status} className="flex min-w-0 flex-wrap items-start gap-3 border-b px-3 py-3 last:border-b-0">
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm">{row.text}</p>
              <p className="text-xs text-muted-foreground">{row.label} · {row.about} · поправок: {row.corrections}</p>
            </div>
            {viewer.owner && (row.status === "ruled" || row.status === "proposed" || row.status === "learned") ? (
              <Button variant="outline" size="sm" disabled={retire.isPending} onClick={() => retire.mutate({ rule: row.rule })}>
                Снять правило
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <Pager
        hasPrev={cursors.length > 0}
        hasNext={active.data.nextCursor !== undefined}
        onPrev={() => setCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (active.data.nextCursor !== undefined) setCursors((stack) => [...stack, active.data.nextCursor!]);
        }}
      />
    </div>
  );
}

const PROMISE_STATUS: Readonly<Record<string, string>> = {
  proposed: "Ждёт подтверждения", open: "Открыто", due: "Срок наступил",
  kept: "Выполнено", "kept-late": "Выполнено с опозданием", missed: "Просрочено",
  cancelled: "Отменено", declined: "Отклонено",
};

function Promises() {
  const [activeCursors, setActiveCursors] = useState<string[]>([]);
  const [historyCursors, setHistoryCursors] = useState<string[]>([]);
  const activeCursor = activeCursors.at(-1);
  const historyCursor = historyCursors.at(-1);

  const openPromises = useCall(
    commitmentsAction,
    { to: RIN, activeOnly: true, limit: 20, ...(activeCursor === undefined ? {} : { cursor: activeCursor }) },
    { refreshOn: { types: ["commitment.*"] } },
  );
  const allPromises = useCall(
    commitmentsAction,
    { to: RIN, activeOnly: false, limit: 20, ...(historyCursor === undefined ? {} : { cursor: historyCursor }) },
    { refreshOn: { types: ["commitment.*"] } },
  );
  if (openPromises.isPending || allPromises.isPending) return <Quiet>Загружаем поручения…</Quiet>;
  if (openPromises.isError) return <p role="alert" className="text-sm text-destructive">Не удалось загрузить поручения. {openPromises.error.message}</p>;
  if (allPromises.isError) return <p role="alert" className="text-sm text-destructive">Не удалось загрузить историю поручений. {allPromises.error.message}</p>;
  const active = (one: { status: string }) => one.status === "proposed" || one.status === "open" || one.status === "due";
  const open = openPromises.data.items.filter(active).sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
  const history = allPromises.data.items.filter((item) => !active(item));
  const list = (items: typeof open) => (
    <ul className="divide-y rounded-lg border bg-card px-3">
      {items.map((one) => (
        <li key={one.id} className="space-y-1 py-2">
          <p className="break-words text-sm">{one.description}</p>
          <p className="desk-tools text-xs text-muted-foreground">
            <span>{PROMISE_STATUS[one.status] ?? "Статус не определён"}</span>
            {one.due === undefined ? null : <time dateTime={new Date(one.due).toISOString()}>До {new Date(one.due).toLocaleString("ru")}</time>}
          </p>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {open.length ? list(open) : <Quiet>Открытых поручений для Рин нет.</Quiet>}
      <Pager
        hasPrev={activeCursors.length > 0}
        hasNext={openPromises.data.nextCursor !== undefined}
        onPrev={() => setActiveCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (openPromises.data.nextCursor !== undefined) {
            setActiveCursors((stack) => [...stack, openPromises.data.nextCursor!]);
          }
        }}
      />
      {history.length > 0 || historyCursors.length > 0 || allPromises.data.nextCursor !== undefined ? (
        <details className="space-y-2">
          <summary className="cursor-pointer text-sm font-medium">Завершённые поручения ({history.length})</summary>
          {history.length ? list(history) : <Quiet>На этой странице завершённых поручений нет.</Quiet>}
          <Pager
            hasPrev={historyCursors.length > 0}
            hasNext={allPromises.data.nextCursor !== undefined}
            onPrev={() => setHistoryCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (allPromises.data.nextCursor !== undefined) {
                setHistoryCursors((stack) => [...stack, allPromises.data.nextCursor!]);
              }
            }}
          />
        </details>
      ) : null}
    </>
  );
}

function Questions() {
  const viewer = useViewer();
  const available = viewer.owner && viewer.can(requestOpen);
  const open = useCall(requestOpen, { to: { kind: "owner" } }, { enabled: available, refreshOn: { types: ["request.*"] } });
  if (!available) return null;
  type OpenRow = { id: string; question: string; from?: { kind: string; id?: string }; title?: string; input?: { title: string } } | { kind: "paused" };
  const requests = (open.data?.requests ?? []) as unknown as OpenRow[];
  const questions = requests.flatMap((row) => {
    if (!("id" in row)) return [];
    const title = row.question === "rin.charter.confirm" ? "Подтверждение правила устава" :
      row.question === "rin.self-edit.confirm" ? "Подтверждение установки модуля" :
      row.from?.kind === "agent" && row.from.id === RIN ? "Вопрос Рин" : undefined;
    return title === undefined ? [] : [{ id: row.id, title, question: row.title ?? row.input?.title ?? row.question }];
  });
  return (
    <Section title="Открытые вопросы">
      {open.isPending ? <Quiet>Загружаем вопросы…</Quiet> :
        open.isError ? <p role="alert" className="text-sm text-destructive">Не удалось загрузить вопросы. {open.error.message}</p> :
        questions.length === 0 ? <Quiet>Сейчас Рин не ждёт ваших решений.</Quiet> :
        <ul className="divide-y rounded-lg border bg-card px-3">
          {questions.map((row) => (
            <li key={row.id} className="space-y-1 py-2">
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {row.title} <EntityLink entity={{ kind: "request", id: row.id }} short />
              </p>
              <p className="break-words text-sm text-muted-foreground">{row.question}</p>
            </li>
          ))}
        </ul>}
    </Section>
  );
}

function Memory() {
  const top = useCall(memoryAction, { memory: RIN }, { refreshOn: { types: ["memory.*"] } });
  if (top.isPending) return <Quiet>Загружаем…</Quiet>;
  if (top.isError) return <p role="alert" className="text-sm text-destructive">{top.error.message}</p>;
  if (top.data.text === "") return <Quiet>В приоритетной памяти пока пусто.</Quiet>;
  const text = top.data.text.replace(/^About the owner:\n(?=- )/gm, "**О владельце**\n\n")
    .replace(/^In general:\n(?=- )/gm, "**Общее**\n\n");
  return <Markdown text={text} />;
}

const AGENT_STATUS = { new: "Новый", working: "В работе", asleep: "Неактивен" };

function Agents() {
  const agents = useCall(agentsAction, { limit: 100 }, { refreshOn: { types: ["agent.*"] } });
  if (agents.isPending) return <Quiet>Загружаем…</Quiet>;
  if (agents.isError) return <p role="alert" className="text-sm text-destructive">{agents.error.message}</p>;
  const led = ledAgents(agents.data.items);
  if (led.length === 0) return <Quiet>Других агентов пока нет.</Quiet>;
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {led.map((agent) => (
        <li key={agent.name}>
          {agent.name} <span className="text-xs text-muted-foreground">· {AGENT_STATUS[agent.status]}</span>
        </li>
      ))}
    </ul>
  );
}

const MODULE_STATUS: Readonly<Record<string, string>> = {
  pending: "Ждёт решения", installing: "Устанавливается", installed: "Установлен",
  declined: "Отклонён", cancelled: "Отменён", expired: "Срок истёк",
  "not-his": "Подтверждение владельца не получено", failed: "Ошибка установки", unknown: "Итог неизвестен",
};

function SelfEdits() {
  const [installedCursors, setInstalledCursors] = useState<string[]>([]);
  const [editCursors, setEditCursors] = useState<string[]>([]);
  const installedCursor = installedCursors.at(-1);
  const editCursor = editCursors.at(-1);

  const installedHistory = useCall(
    rinSelfHistory,
    { section: "installed", detail: "full", limit: 20, ...(installedCursor === undefined ? {} : { cursor: installedCursor }) },
    { refreshOn: { types: ["rin.self-edit.*", "niwa.plugin.*"] } },
  );
  const editsHistory = useCall(
    rinSelfHistory,
    { section: "edits", detail: "full", limit: 20, ...(editCursor === undefined ? {} : { cursor: editCursor }) },
    { refreshOn: { types: ["rin.self-edit.*", "niwa.plugin.*"] } },
  );
  const uninstall = useAction(uninstallAction);
  const [selected, setSelected] = useState<{ plugin: string; hash: string }>();
  if (installedHistory.isPending || editsHistory.isPending) return <Quiet>Загружаем…</Quiet>;
  if (installedHistory.isError) return <p role="alert" className="text-sm text-destructive">{installedHistory.error.message}</p>;
  if (editsHistory.isError) return <p role="alert" className="text-sm text-destructive">{editsHistory.error.message}</p>;
  const mode = editsHistory.data.mode;
  const installed = installedHistory.data.installed ?? [];
  const edits = editsHistory.data.edits ?? [];
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-semibold">Модули Рин</summary>
      <Quiet>{mode === "off" ? "Установка модулей отключена." : mode === "ask" ? "Установка требует вашего подтверждения." : "Рин может устанавливать модули самостоятельно."}</Quiet>
      {installed.length > 0 ? (
        <div className="space-y-2">
          <ul className="flex flex-col gap-2 text-sm">
            {installed.map((entry) => {
              const confirming = selected?.plugin === entry.plugin && selected.hash === entry.hash;
              return (
                <li key={entry.plugin} className="flex items-center gap-2">
                  <span className="mr-auto">{entry.plugin} · {entry.version}</span>
                  {confirming ? (
                    <>
                      <Button size="sm" variant="outline" onClick={() => setSelected(undefined)} disabled={uninstall.isPending}>Отмена</Button>
                      <Button size="sm" variant="destructive" disabled={uninstall.isPending} onClick={() => uninstall.mutate({ plugin: selected.plugin, hash: selected.hash }, { onSuccess: () => setSelected(undefined) })}>
                        Подтвердить удаление
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="outline" disabled={uninstall.isPending} onClick={() => setSelected({ plugin: entry.plugin, hash: entry.hash })}>Удалить</Button>
                  )}
                </li>
              );
            })}
          </ul>
          <Pager
            hasPrev={installedCursors.length > 0}
            hasNext={installedHistory.data.nextCursor !== undefined}
            onPrev={() => setInstalledCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (installedHistory.data.nextCursor !== undefined) {
                setInstalledCursors((stack) => [...stack, installedHistory.data.nextCursor!]);
              }
            }}
          />
        </div>
      ) : null}
      {uninstall.isError ? <p role="alert" className="text-sm text-destructive">{uninstall.error.message}</p> : null}
      {edits.length > 0 ? (
        <div className="space-y-2">
          <ul className="flex flex-col gap-2 text-sm">
            {edits.map((edit) => (
              <li key={edit.edit} className="flex flex-col rounded-lg border bg-card px-3 py-2">
                <span>{edit.plugin} · {MODULE_STATUS[edit.status] ?? "Статус не определён"}</span>
                <span>{edit.why}</span>
                <div className="flex flex-wrap items-center gap-2 text-xs">{edit.module ? <FileRef path={edit.module} /> : null}<CopyValue value={edit.hash} label={edit.hash.slice(0, 12)} /></div>
                {edit.detail ? <span>{edit.detail}</span> : null}
              </li>
            ))}
          </ul>
          <Pager
            hasPrev={editCursors.length > 0}
            hasNext={editsHistory.data.nextCursor !== undefined}
            onPrev={() => setEditCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (editsHistory.data.nextCursor !== undefined) {
                setEditCursors((stack) => [...stack, editsHistory.data.nextCursor!]);
              }
            }}
          />
        </div>
      ) : null}
    </details>
  );
}

export function RinPage() {
  const viewer = useViewer();
  const chat = viewer.owner && viewer.can(rinConversation.name);
  const [context, setContext] = useState(false);
  return (
    <article className="desk-page" data-slot="rin-page" data-workspace={chat} data-context={context}>
      <PageHeading title="Рин">
        {chat && <Button className="nw-rin-toggle" variant="outline" aria-controls="rin-context"
          aria-expanded={context} onClick={() => setContext(!context)}>{context ? "К чату" : "Контекст"}</Button>}
      </PageHeading>
      <div className="nw-rin-layout">
        {chat && <Conversation />}
        <aside id="rin-context" aria-label="Контекст Рин">
          <Tabs defaultValue="attention">
            <TabsList aria-label="Разделы контекста">
              <TabsTrigger value="attention">Внимание</TabsTrigger>
              <TabsTrigger value="cases">Дела</TabsTrigger>
              <TabsTrigger value="profile">О Рин</TabsTrigger>
            </TabsList>
            <TabsContent value="attention" keepMounted>
              <Questions />
              <Attention />
            </TabsContent>
            <TabsContent value="cases" keepMounted>
              <Section title="Поручения и обязательства"><Promises /></Section>
              {viewer.owner && viewer.can(rinCaseList.name) && <Section title="Открытые дела"><OpenCases /></Section>}
            </TabsContent>
            <TabsContent value="profile" keepMounted>
              <Section title="Устав"><Charter /></Section>
              {viewer.owner && <SelfEdits />}
              <details className="desk-pane"><summary>Приоритетная память</summary><Memory /></details>
              <Section title="Агенты Рин"><Agents /></Section>
            </TabsContent>
          </Tabs>
        </aside>
      </div>
    </article>
  );
}

const ACTIVITY_LABEL = new Map<string, string>([
  ["rin.occasion.opened", "Замечено событие"],
  ["rin.attention.held", "Сообщение отложено"],
  ["rin.attention.said", "Сообщение доставлено"],
  ["rin.attention.unsure", "Доставка не подтверждена"],
  ["rin.attention.brought", "Событие обсуждено"],
  ["rin.corrected", "Учтена поправка"],
  ["rin.charter.proposed", "Предложено правило"],
  ["rin.charter.ruled", "Правило принято"],
  ["rin.charter.retired", "Правило снято"],
  ["rin.self-edit.proposed", "Предложена установка модуля"],
  ["rin.self-edit.settled", "Получен результат установки"],
]);
const recentActivity = recordList({ types: [...ACTIVITY_LABEL.keys()] }, 8);

/** Recent decisions and the items that need the owner. */
export function AttentionTile() {
  const recent = useProjection(recentActivity);
  const attention = useCall(rinAttention, { countsOnly: true }, { refreshOn: { types: ["rin.attention.*"] } });
  return (
    <section data-slot="rin-tile" className="desk-section">
      <header className="desk-tools">
        <h2>Действия Рин</h2>
        <PageLink to="/rin">Открыть Рин →</PageLink>
      </header>
      {attention.error ? <p role="alert">{attention.error.message}</p> : attention.data?.counts && <p>{tileText(attention.data.counts)}</p>}
      {!recent.length && <p>Заметных действий пока нет.</p>}
      {recent.length > 0 && <ul className="space-y-2">{recent.toReversed().map((record) => {
        const data = (record.data ?? {}) as Record<string, unknown>;
        const detail = typeof data["text"] === "string" ? data["text"] : undefined;
        return <li key={record.id} className="text-sm">
          <time className="mr-2 text-muted-foreground">{new Date(record.at).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}</time>
          {ACTIVITY_LABEL.get(record.type)}
          {detail ? <p className="break-words text-muted-foreground">{detail}</p> : null}
        </li>;
      })}</ul>}
    </section>
  );
}
