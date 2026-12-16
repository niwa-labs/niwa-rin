/**
 * `rin.cases` trusted Studio screen: open tracked follow-up cases with deadlines,
 * auto-close signal badges, close & track controls, and active Rin commitments.
 */

import { useState, type FormEvent } from "react";
import { target, useAction, useNavigation, type ScreenComponentProps } from "@niwa-labs/niwa/ui";
import { Alert, Badge, Button, CopyValue, Input, PageHeading, Textarea } from "@niwa-labs/niwa/ui-kit";

import type { CaseView } from "../actions.ts";
import { Pager, Quiet, RinScreenNav, SectionCard } from "./components.tsx";
import { useActionQuery, useViewerSummary } from "./hooks.ts";
import { PROMISE_STATUS } from "./view.ts";

export interface RinCasesParams extends Record<string, unknown> {
  readonly case?: string;
}

interface CaseListResponse {
  readonly cases: CaseView[];
  readonly nextCursor?: string;
}

interface CommitmentItem {
  readonly id: string;
  readonly description: string;
  readonly status: string;
  readonly due?: number;
}

interface CommitmentListResponse {
  readonly items: CommitmentItem[];
  readonly nextCursor?: string;
}

function CaseRow({
  item,
  canClose,
  highlighted,
  onClosed,
}: {
  readonly item: CaseView;
  readonly canClose: boolean;
  readonly highlighted: boolean;
  readonly onClosed: () => void;
}) {
  const nav = useNavigation();
  const close = useAction<{ case: string; reason?: string }, unknown>("rin.case.close");
  const overdue = Date.now() >= item.due;

  return (
    <li
      data-slot="rin-case"
      className={`flex min-w-0 flex-wrap items-start gap-3 py-3 ${highlighted ? "bg-accent/30 px-2" : ""}`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="break-words text-sm font-medium">{item.subject}</p>
          <Badge variant={overdue ? "destructive" : "outline"}>
            {overdue ? "Срок наступил" : "Открыто"}
          </Badge>
          {item.signal?.kind === "request-answered" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => nav.navigate(target.entity("request", item.signal!.kind === "request-answered" ? item.signal!.request : ""))}
            >
              Ждёт ответа на запрос
            </Button>
          ) : item.signal?.kind === "agent-replied" ? (
            <Badge variant="secondary">Ждёт ответа {item.signal.agent}</Badge>
          ) : item.hasSignal ? (
            <Badge variant="secondary">Автозакрытие</Badge>
          ) : null}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
          Ждём: {item.expected}
        </p>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <time dateTime={new Date(item.due).toISOString()}>
            Срок: {new Date(item.due).toLocaleString("ru")}
          </time>
          <CopyValue value={item.case} />
        </div>
      </div>
      {canClose ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={close.pending || close.data !== null}
          onClick={async () => {
            await close.call({ case: item.case });
            onClosed();
          }}
        >
          Закрыть дело
        </Button>
      ) : null}
      {close.error ? (
        <p role="alert" className="w-full text-xs text-destructive">
          {close.error.message}
        </p>
      ) : null}
    </li>
  );
}

function TrackCaseForm({ onTracked }: { readonly onTracked: () => void }) {
  const track = useAction<{ subject: string; expected: string; due: number }, unknown>("rin.case.track");
  const [subject, setSubject] = useState("");
  const [expected, setExpected] = useState("");
  const [dueLocal, setDueLocal] = useState(() => {
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  const [localError, setLocalError] = useState("");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError("");
    const dueMs = new Date(dueLocal).getTime();
    if (!subject.trim() || !expected.trim()) {
      setLocalError("Укажите тему и ожидаемый результат.");
      return;
    }
    if (!Number.isFinite(dueMs) || dueMs <= Date.now()) {
      setLocalError("Укажите срок в будущем.");
      return;
    }
    try {
      await track.call({ subject: subject.trim(), expected: expected.trim(), due: Math.trunc(dueMs) });
      setSubject("");
      setExpected("");
      onTracked();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <details className="rounded-lg border bg-card p-4">
      <summary className="cursor-pointer text-sm font-medium">Добавить отслеживаемое дело</summary>
      <form className="mt-3 space-y-3" onSubmit={(e) => void handleSubmit(e)}>
        <Input
          placeholder="Тема дела"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          maxLength={240}
        />
        <Textarea
          placeholder="Какого ответа или исхода ждём"
          value={expected}
          onChange={(e) => setExpected(e.target.value)}
          rows={2}
          maxLength={500}
        />
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Срок
            <Input
              type="datetime-local"
              value={dueLocal}
              onChange={(e) => setDueLocal(e.target.value)}
              className="w-auto"
            />
          </label>
          <Button type="submit" size="sm" disabled={track.pending}>
            Отслеживать
          </Button>
        </div>
        {localError ? <Alert>{localError}</Alert> : null}
      </form>
    </details>
  );
}

function RinCommitmentsSection({ enabled }: { readonly enabled: boolean }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);

  const openPromises = useActionQuery<CommitmentListResponse>(
    "commitment.list",
    { to: "rin", activeOnly: true, limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { enabled, liveTopic: "commitment.*" },
  );

  if (!enabled) return null;
  if (openPromises.error) return null;

  const activeItems = (openPromises.data?.items ?? [])
    .filter((one) => one.status === "proposed" || one.status === "open" || one.status === "due")
    .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));

  return (
    <SectionCard title="Поручения и обязательства">
      {openPromises.loading && !openPromises.data ? (
        <Quiet>Загружаю поручения…</Quiet>
      ) : activeItems.length === 0 ? (
        <Quiet>Открытых поручений для Рин нет.</Quiet>
      ) : (
        <ul className="divide-y rounded-lg border bg-card px-3">
          {activeItems.map((one) => (
            <li key={one.id} className="space-y-1 py-2.5">
              <p className="break-words text-sm">{one.description}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant={one.status === "due" ? "destructive" : "outline"}>
                  {PROMISE_STATUS[one.status] ?? one.status}
                </Badge>
                {one.due !== undefined ? (
                  <time dateTime={new Date(one.due).toISOString()}>
                    До {new Date(one.due).toLocaleString("ru")}
                  </time>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Pager
        hasPrev={cursors.length > 0}
        hasNext={openPromises.data?.nextCursor !== undefined}
        onPrev={() => setCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (openPromises.data?.nextCursor) {
            setCursors((stack) => [...stack, openPromises.data!.nextCursor!]);
          }
        }}
      />
    </SectionCard>
  );
}

export function RinCasesScreen({ params, layout }: ScreenComponentProps<RinCasesParams>) {
  const viewer = useViewerSummary();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);

  const open = useActionQuery<CaseListResponse>(
    "rin.case.list",
    { detail: "full", limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    {
      liveTopic: "rin.case.*",
      extraTopics: ["request.answered", "agent.turn.replied"],
    },
  );

  const canClose = viewer.isOwner || viewer.canCall("rin.case.close");
  const canTrack = viewer.isOwner || viewer.canCall("rin.case.track");

  return (
    <article className="desk-page space-y-4" data-slot="rin-cases-screen">
      <PageHeading title="Открытые дела Рин" />
      <RinScreenNav active="rin.cases" layout={layout} />

      <SectionCard title="Отслеживаемые дела">
        {open.loading && !open.data ? (
          <Quiet>Загружаю дела…</Quiet>
        ) : open.error ? (
          <Alert>{open.error.message}</Alert>
        ) : (open.data?.cases.length ?? 0) === 0 && cursors.length === 0 ? (
          <Quiet>Открытых дел пока нет.</Quiet>
        ) : (
          <ul className="divide-y rounded-lg border bg-card px-3">
            {(open.data?.cases ?? []).map((item) => (
              <CaseRow
                key={item.case}
                item={item}
                canClose={canClose}
                highlighted={params.case === item.case}
                onClosed={() => void open.refetch(true)}
              />
            ))}
          </ul>
        )}
        <Pager
          hasPrev={cursors.length > 0}
          hasNext={open.data?.nextCursor !== undefined}
          onPrev={() => setCursors((stack) => stack.slice(0, -1))}
          onNext={() => {
            if (open.data?.nextCursor) {
              setCursors((stack) => [...stack, open.data!.nextCursor!]);
            }
          }}
        />
      </SectionCard>

      {canTrack ? <TrackCaseForm onTracked={() => void open.refetch(true)} /> : null}

      <RinCommitmentsSection enabled={viewer.canCall("commitment.list")} />
    </article>
  );
}
