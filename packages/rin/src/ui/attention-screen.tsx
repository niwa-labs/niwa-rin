/**
 * `rin.attention` trusted Studio screen: held/sending items, unconfirmed deliveries, open occasions,
 * pending owner questions from Rin, quiet-hours/ceiling status, and paginated history.
 */

import { useState } from "react";
import { target, useAction, useNavigation, type ScreenComponentProps } from "@niwa-labs/niwa/ui";
import { Alert, Badge, Button, Card, PageHeading } from "@niwa-labs/niwa/ui-kit";

import type {
  AttentionCounts,
  AttentionItem as AttentionView,
  ItemStatus,
  OccasionItem,
} from "../actions.ts";
import { Pager, Quiet, RinScreenNav, SectionCard } from "./components.tsx";
import { useActionQuery, useViewerSummary } from "./hooks.ts";
import {
  HISTORY_STATUS_TABS,
  OCCASION_LABEL,
  attentionGroups,
  tileText,
  whyText,
} from "./view.ts";

export interface RinAttentionParams extends Record<string, unknown> {
  readonly item?: string;
  readonly occasion?: string;
  readonly status?: ItemStatus;
}

interface AttentionListResponse {
  readonly counts?: AttentionCounts;
  readonly items?: AttentionView[];
  readonly occasions?: OccasionItem[];
  readonly nextCursor?: string;
}

interface ContextResponse {
  readonly quiet: { readonly now: boolean; readonly from: string; readonly to: string; readonly ends?: number };
  readonly ceiling: { readonly count: number; readonly windowMs: number; readonly left: number };
}

type OpenRequestRow =
  | {
      readonly id: string;
      readonly question: string;
      readonly from?: { readonly kind: string; readonly id?: string };
      readonly title?: string;
      readonly input?: { readonly title?: string };
    }
  | { readonly kind: "paused" };

function AttentionRow({
  item,
  isOwner,
  highlighted,
  onDismissed,
}: {
  readonly item: AttentionView;
  readonly isOwner: boolean;
  readonly highlighted: boolean;
  readonly onDismissed: () => void;
}) {
  const dismiss = useAction<{ item: string }, unknown>("rin.attention.dismiss");
  const open =
    item.status === "held" ||
    item.status === "sending" ||
    item.status === "unsure" ||
    item.status === "said" ||
    item.status === "brought";
  const kind = item.kind === undefined ? undefined : OCCASION_LABEL[item.kind] ?? item.kind;

  return (
    <li
      data-slot="rin-attention"
      data-status={item.status}
      className={`flex min-w-0 flex-wrap items-start gap-3 border-b px-3 py-3 last:border-b-0 ${
        highlighted ? "bg-accent/30" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="break-words text-sm">{item.text}</span>
        <span className="text-xs text-muted-foreground">
          {kind === undefined ? "" : `${kind} · `}
          {whyText(item)} · {new Date(item.at).toLocaleString("ru")}
        </span>
      </div>
      {isOwner && open ? (
        <Button
          type="button"
          className="ml-auto"
          variant="outline"
          size="sm"
          disabled={dismiss.pending}
          onClick={async () => {
            await dismiss.call({ item: item.item });
            onDismissed();
          }}
        >
          Скрыть
        </Button>
      ) : null}
      {dismiss.error ? (
        <p role="alert" className="w-full text-xs text-destructive">
          {dismiss.error.message}
        </p>
      ) : null}
    </li>
  );
}

function RinOpenQuestions({ enabled }: { readonly enabled: boolean }) {
  const nav = useNavigation();
  const open = useActionQuery<{ requests?: OpenRequestRow[] }>(
    "request.open",
    { to: { kind: "owner" } },
    { enabled, liveTopic: "request.*" },
  );
  if (!enabled) return null;

  const questions = (open.data?.requests ?? []).flatMap((row) => {
    if (!("id" in row)) return [];
    const title =
      row.question === "rin.charter.confirm"
        ? "Подтверждение правила устава"
        : row.question === "rin.self-edit.confirm"
          ? "Подтверждение установки модуля"
          : row.from?.kind === "agent" && row.from.id === "rin"
            ? "Вопрос Рин"
            : undefined;
    if (title === undefined) return [];
    return [{ id: row.id, title, question: row.title ?? row.input?.title ?? row.question }];
  });

  if (open.loading || questions.length === 0) return null;

  return (
    <SectionCard title={`Открытые вопросы (${questions.length})`}>
      <ul className="divide-y rounded-lg border bg-card px-3">
        {questions.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium">{row.title}</p>
              <p className="break-words text-xs text-muted-foreground">{row.question}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => nav.navigate(target.entity("request", row.id))}
            >
              Ответить →
            </Button>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

export function RinAttentionScreen({ params, layout }: ScreenComponentProps<RinAttentionParams>) {
  const viewer = useViewerSummary();
  const nav = useNavigation();

  const [activeCursors, setActiveCursors] = useState<string[]>([]);
  const [unsureCursors, setUnsureCursors] = useState<string[]>([]);
  const [occasionCursors, setOccasionCursors] = useState<string[]>([]);
  const [historyStatus, setHistoryStatus] = useState<ItemStatus>(
    params.status && HISTORY_STATUS_TABS.some((t) => t.status === params.status) ? params.status : "said",
  );
  const [historyCursors, setHistoryCursors] = useState<string[]>([]);

  const activeCursor = activeCursors.at(-1);
  const unsureCursor = unsureCursors.at(-1);
  const occasionCursor = occasionCursors.at(-1);
  const historyCursor = historyCursors.at(-1);

  const counts = useActionQuery<AttentionListResponse>(
    "rin.attention.list",
    { countsOnly: true },
    { liveTopic: "rin.attention.*" },
  );
  const context = useActionQuery<ContextResponse>(
    "rin.context",
    {},
    { liveTopic: "rin.attention.*" },
  );
  const active = useActionQuery<AttentionListResponse>(
    "rin.attention.list",
    { detail: "full", limit: 20, ...(activeCursor === undefined ? {} : { cursor: activeCursor }) },
    { liveTopic: "rin.attention.*", extraTopics: ["rin.occasion.*"] },
  );
  const unsure = useActionQuery<AttentionListResponse>(
    "rin.attention.list",
    { status: "unsure", detail: "full", limit: 20, ...(unsureCursor === undefined ? {} : { cursor: unsureCursor }) },
    { liveTopic: "rin.attention.*" },
  );
  const occasions = useActionQuery<AttentionListResponse>(
    "rin.attention.list",
    { section: "occasions", detail: "full", limit: 20, ...(occasionCursor === undefined ? {} : { cursor: occasionCursor }) },
    { liveTopic: "rin.occasion.*", extraTopics: ["rin.attention.*"] },
  );
  const history = useActionQuery<AttentionListResponse>(
    "rin.attention.list",
    { status: historyStatus, detail: "full", limit: 20, ...(historyCursor === undefined ? {} : { cursor: historyCursor }) },
    { liveTopic: "rin.attention.*" },
  );

  const refetchAll = () => {
    void counts.refetch(true);
    void active.refetch(true);
    void unsure.refetch(true);
    void occasions.refetch(true);
    void history.refetch(true);
  };

  if (layout === "card") {
    return (
      <Card className="space-y-2 p-4" data-slot="rin-attention-card">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Внимание Рин</h2>
          <Button type="button" size="xs" variant="outline" onClick={() => nav.navigate(target.screen("rin.attention"))}>
            Открыть →
          </Button>
        </div>
        {counts.error ? (
          <Alert>{counts.error.message}</Alert>
        ) : counts.data?.counts ? (
          <p className="text-sm">{tileText(counts.data.counts)}</p>
        ) : (
          <Quiet>Загружаю…</Quiet>
        )}
      </Card>
    );
  }

  const waitingItems = attentionGroups(active.data?.items ?? []).waiting;
  const unsureItems = unsure.data?.items ?? [];
  const occasionItems = occasions.data?.occasions ?? [];
  const historyItems = history.data?.items ?? [];
  const statusCounts = counts.data?.counts;
  const historyTotal =
    statusCounts === undefined
      ? historyItems.length
      : statusCounts.said + statusCounts.brought + statusCounts.dropped + statusCounts.dismissed;

  const renderItemList = (items: AttentionView[]) => (
    <ul className="rounded-lg border bg-card">
      {items.map((item) => (
        <AttentionRow
          key={item.item}
          item={item}
          isOwner={viewer.isOwner}
          highlighted={params.item === item.item}
          onDismissed={refetchAll}
        />
      ))}
    </ul>
  );

  return (
    <article className="desk-page space-y-4" data-slot="rin-attention-screen">
      <PageHeading title="Внимание Рин" meta={statusCounts ? tileText(statusCounts) : undefined} />
      <RinScreenNav active="rin.attention" layout={layout} />

      {context.data ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={context.data.quiet.now ? "secondary" : "outline"}>
            {context.data.quiet.now
              ? `Тихие часы до ${context.data.quiet.to}`
              : `Тихие часы: ${context.data.quiet.from}–${context.data.quiet.to}`}
          </Badge>
          <Badge variant={context.data.ceiling.left === 0 ? "destructive" : "outline"}>
            Лимит уведомлений: {context.data.ceiling.count - context.data.ceiling.left}/{context.data.ceiling.count}
          </Badge>
        </div>
      ) : null}

      <RinOpenQuestions enabled={viewer.isOwner && viewer.canCall("request.open")} />

      <SectionCard title="Отложенные сообщения">
        {active.loading && !active.data ? (
          <Quiet>Загружаю…</Quiet>
        ) : active.error ? (
          <Alert>{active.error.message}</Alert>
        ) : waitingItems.length > 0 ? (
          renderItemList(waitingItems)
        ) : (
          <Quiet>У Рин нет сообщений, ожидающих доставки.</Quiet>
        )}
        <Pager
          hasPrev={activeCursors.length > 0}
          hasNext={active.data?.nextCursor !== undefined}
          onPrev={() => setActiveCursors((stack) => stack.slice(0, -1))}
          onNext={() => {
            if (active.data?.nextCursor) {
              setActiveCursors((stack) => [...stack, active.data!.nextCursor!]);
            }
          }}
        />
      </SectionCard>

      {unsureItems.length > 0 ? (
        <SectionCard title={`Доставка не подтверждена (${statusCounts?.unsure ?? unsureItems.length})`}>
          {renderItemList(unsureItems)}
          <Pager
            hasPrev={unsureCursors.length > 0}
            hasNext={unsure.data?.nextCursor !== undefined}
            onPrev={() => setUnsureCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (unsure.data?.nextCursor) {
                setUnsureCursors((stack) => [...stack, unsure.data!.nextCursor!]);
              }
            }}
          />
        </SectionCard>
      ) : null}

      <SectionCard title={`Открытые события (${occasionItems.length})`}>
        {occasions.loading && !occasions.data ? (
          <Quiet>Загружаю события…</Quiet>
        ) : occasions.error ? (
          <Alert>{occasions.error.message}</Alert>
        ) : occasionItems.length === 0 ? (
          <Quiet>Открытых событий сейчас нет.</Quiet>
        ) : (
          <ul className="divide-y rounded-lg border bg-card px-3">
            {occasionItems.map((occ) => (
              <li
                key={occ.occasion}
                className={`space-y-1 py-2.5 ${params.occasion === occ.occasion ? "bg-accent/30 px-2" : ""}`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{OCCASION_LABEL[occ.kind] ?? occ.kind}</Badge>
                  {occ.count > 1 ? <Badge variant="secondary">повторов: {occ.count}</Badge> : null}
                  {occ.decision ? <Badge variant="secondary">{occ.decision}</Badge> : null}
                  <span className="ml-auto text-xs text-muted-foreground">
                    {new Date(occ.at).toLocaleString("ru")}
                  </span>
                </div>
                <p className="break-words text-sm">{occ.text}</p>
              </li>
            ))}
          </ul>
        )}
        <Pager
          hasPrev={occasionCursors.length > 0}
          hasNext={occasions.data?.nextCursor !== undefined}
          onPrev={() => setOccasionCursors((stack) => stack.slice(0, -1))}
          onNext={() => {
            if (occasions.data?.nextCursor) {
              setOccasionCursors((stack) => [...stack, occasions.data!.nextCursor!]);
            }
          }}
        />
      </SectionCard>

      {historyTotal > 0 ? (
        <details className="space-y-2 rounded-lg border bg-card p-4">
          <summary className="cursor-pointer text-sm font-medium">
            История уведомлений ({historyTotal})
          </summary>
          <div className="flex flex-wrap gap-1 pt-2">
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
          {history.loading && !history.data ? (
            <Quiet>Загружаю…</Quiet>
          ) : history.error ? (
            <Alert>{history.error.message}</Alert>
          ) : historyItems.length > 0 ? (
            <>
              {renderItemList(historyItems)}
              <Pager
                hasPrev={historyCursors.length > 0}
                hasNext={history.data?.nextCursor !== undefined}
                onPrev={() => setHistoryCursors((stack) => stack.slice(0, -1))}
                onNext={() => {
                  if (history.data?.nextCursor) {
                    setHistoryCursors((stack) => [...stack, history.data!.nextCursor!]);
                  }
                }}
              />
            </>
          ) : (
            <Quiet>Записей с этим статусом нет.</Quiet>
          )}
        </details>
      ) : null}
    </article>
  );
}
