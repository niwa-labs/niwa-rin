/**
 * `rin.inbox` trusted Studio screen: owner↔Rin conversation and Rin's inbox turns.
 */

import { useEffect, useState } from "react";
import { useAction, type ScreenComponentProps } from "@niwa-labs/niwa/ui";
import {
  Alert,
  Badge,
  Button,
  ChatComposer,
  ChatDay,
  ChatMessage,
  ChatStatus,
  ChatViewport,
  CopyValue,
  EmptyState,
  PageHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@niwa-labs/niwa/ui-kit";

import type { ConversationMessage } from "../actions.ts";
import { Pager, Quiet, RinScreenNav, SectionCard } from "./components.tsx";
import { useActionQuery, useViewerSummary } from "./hooks.ts";
import {
  conversationRows,
  prependConversation,
  refreshConversation,
  type ConversationWindow,
} from "./view.ts";

export interface RinInboxParams extends Record<string, unknown> {
  readonly turn?: string;
  readonly tab?: "conversation" | "turns";
}

const RIN = "rin";
const REPLY_ROUTE = { channel: "cockpit", conversation: RIN } as const;
const CONVERSATION_INPUT = { conversation: REPLY_ROUTE.conversation, detail: "full", limit: 30 } as const;
const SUGGESTIONS = ["Что требует моего внимания?", "Какие дела открыты?", "Подведи итоги дня"];

interface ConversationResponse {
  readonly messages: ConversationMessage[];
  readonly nextCursor?: string;
}

interface InboxTurnItem {
  readonly turn: string;
  readonly kind: "message" | "fact";
  readonly from: { readonly kind: string; readonly id?: string; readonly by?: string };
  readonly text: string;
  readonly decided?: boolean;
}

interface InboxResponse {
  readonly turns: InboxTurnItem[];
  readonly nextCursor?: string;
}

function ConversationPane() {
  const viewer = useViewerSummary();
  const tell = useAction<{ agent: string; text: string; replyTo: typeof REPLY_ROUTE }, unknown>("agent.tell");
  const earlier = useAction<typeof CONVERSATION_INPUT & { cursor: string }, ConversationResponse>("rin.conversation");

  const tail = useActionQuery<ConversationResponse>("rin.conversation", CONVERSATION_INPUT, {
    liveTopic: "agent.turn.*",
    extraTopics: ["message.sent"],
  });

  const [history, setHistory] = useState<ConversationWindow>({ messages: [] });

  useEffect(() => {
    if (tail.data) {
      setHistory((current) => refreshConversation(current, tail.data!));
    }
  }, [tail.data]);

  const cursor = history.nextCursor;
  const loadEarlier = async () => {
    if (!cursor || earlier.pending) return;
    const page = await earlier.call({ ...CONVERSATION_INPUT, cursor });
    setHistory((current) => prependConversation(current, page, cursor));
  };

  const rows = conversationRows(history.messages);
  const last = history.messages.at(-1);
  const waiting = last?.from === "owner" && (last.delivery === "waiting" || last.delivery === "delivered");

  return (
    <section className="nw-rin-chat space-y-3" aria-label="Разговор с Рин">
      {tail.error ? <Alert>{tail.error.message}</Alert> : null}
      {earlier.error ? <Alert>{earlier.error.message}</Alert> : null}
      {tell.error ? <Alert>{tell.error.message}</Alert> : null}

      <ChatViewport
        items={rows}
        itemKey={(row) => row.id}
        preserveScrollAnchor
        onLoadEarlier={cursor ? () => void loadEarlier() : undefined}
        loadingEarlier={earlier.pending}
        estimateSize={() => 128}
        empty={
          tail.loading ? (
            "Загружаю разговор…"
          ) : !tail.error ? (
            <EmptyState title="С чего начнём?" icon={<span className="nw-rin-star" aria-hidden>✦</span>}>
              <p>Напишите Рин или выберите подсказку ниже.</p>
            </EmptyState>
          ) : null
        }
        renderItem={(row, index) => {
          const prev = rows[index - 1];
          return (
            <div data-slot="rin-message" data-who={row.who} data-turn={row.turn}>
              {!prev || new Date(prev.at).toDateString() !== new Date(row.at).toDateString() ? (
                <ChatDay at={row.at} />
              ) : null}
              <ChatMessage
                mine={row.who === "Вы"}
                text={row.text}
                author={row.who}
                at={row.at}
                status={row.state}
              />
            </div>
          );
        }}
      />

      {waiting ? (
        <ChatStatus>
          {last.delivery === "waiting" ? "В очереди на обработку" : "Ждём ответа Рин"}
        </ChatStatus>
      ) : null}

      {viewer.canCall("agent.tell") ? (
        <ChatComposer
          placeholder="Написать Рин"
          suggestions={tail.data && rows.length === 0 ? SUGGESTIONS : undefined}
          onSend={async (text) => {
            await tell.call({ agent: RIN, text, replyTo: REPLY_ROUTE });
            void tail.refetch(true);
          }}
        />
      ) : null}
    </section>
  );
}

function formatAuthor(from: InboxTurnItem["from"]): string {
  if (from.kind === "owner") return "Владелец";
  if (from.kind === "agent" && from.id) return `Агент ${from.id}`;
  if (from.kind === "niwa" && from.by) return from.by;
  return from.kind;
}

function InboxTurnsPane({ highlightedTurn }: { readonly highlightedTurn?: string }) {
  const [decided, setDecided] = useState(false);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);

  const inbox = useActionQuery<InboxResponse>(
    "rin.inbox",
    { decided, detail: "full", limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { liveTopic: "agent.turn.*", extraTopics: ["rin.attention.decided"] },
  );

  return (
    <SectionCard
      title="Очередь входящих Рин"
      actions={
        <div className="flex gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={!decided ? "default" : "outline"}
            onClick={() => {
              setDecided(false);
              setCursors([]);
            }}
          >
            Неразобранные
          </Button>
          <Button
            type="button"
            size="sm"
            variant={decided ? "default" : "outline"}
            onClick={() => {
              setDecided(true);
              setCursors([]);
            }}
          >
            Разобранные
          </Button>
        </div>
      }
    >
      {inbox.loading && !inbox.data ? (
        <Quiet>Загружаю входящие…</Quiet>
      ) : inbox.error ? (
        <Alert>{inbox.error.message}</Alert>
      ) : (inbox.data?.turns.length ?? 0) === 0 ? (
        <Quiet>{decided ? "Разобранных входящих пока нет." : "Все входящие Рин разобраны."}</Quiet>
      ) : (
        <ul className="divide-y rounded-lg border bg-card px-3">
          {inbox.data!.turns.map((turn) => (
            <li
              key={turn.turn}
              className={`space-y-1 py-2.5 ${highlightedTurn === turn.turn ? "bg-accent/30 px-2" : ""}`}
            >
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant={turn.kind === "message" ? "default" : "secondary"}>
                  {turn.kind === "message" ? "Сообщение" : "Факт"}
                </Badge>
                <span>{formatAuthor(turn.from)}</span>
                <CopyValue value={turn.turn} />
              </div>
              <p className="whitespace-pre-wrap break-words text-sm">{turn.text}</p>
            </li>
          ))}
        </ul>
      )}
      <Pager
        hasPrev={cursors.length > 0}
        hasNext={inbox.data?.nextCursor !== undefined}
        onPrev={() => setCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (inbox.data?.nextCursor) {
            setCursors((stack) => [...stack, inbox.data!.nextCursor!]);
          }
        }}
      />
    </SectionCard>
  );
}

export function RinInboxScreen({ params, layout }: ScreenComponentProps<RinInboxParams>) {
  const viewer = useViewerSummary();
  const defaultTab = params.tab ?? (params.turn ? "turns" : "conversation");
  const canChat = viewer.isOwner && viewer.canCall("rin.conversation");

  return (
    <article className="desk-page space-y-4" data-slot="rin-inbox-screen">
      <PageHeading title="Входящие и разговор с Рин" />
      <RinScreenNav active="rin.inbox" layout={layout} />

      {canChat ? (
        <Tabs defaultValue={defaultTab}>
          <TabsList aria-label="Разделы входящих Рин">
            <TabsTrigger value="conversation">Разговор</TabsTrigger>
            <TabsTrigger value="turns">Входящие ходы</TabsTrigger>
          </TabsList>
          <TabsContent value="conversation" keepMounted>
            <ConversationPane />
          </TabsContent>
          <TabsContent value="turns" keepMounted>
            <InboxTurnsPane highlightedTurn={params.turn} />
          </TabsContent>
        </Tabs>
      ) : (
        <InboxTurnsPane highlightedTurn={params.turn} />
      )}
    </article>
  );
}
