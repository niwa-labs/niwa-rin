/**
 * `rin.now` trusted Studio screen: Rin's personal overview merged with Continuity's operational
 * board (workstreams, signals, evidence citations, triggers, capsules, and safe dream review).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type NiwaClient,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import { Alert, Badge, Button, Card, Disclosure, EmptyState, Input, PageHeading, Spinner } from "@niwa-labs/niwa/ui-kit";

import type { ContinuityBoard, ContinuityRun, ContinuitySignal, ContinuityWs, Now } from "../now-contracts.ts";
import { Quiet, RawDisclosure, RinScreenNav, SectionCard } from "./components.tsx";
import { callAllPages, errorCode, errorMessage, isDeniedError, isUnavailableError } from "./hooks.ts";
import {
  DETECTOR_META,
  cleanText,
  continuityLabel,
  formatRuDate,
  formatRuTime,
  mergeAttention,
  pluralProposals,
  projectName,
  streamTitle,
  technical,
  workstreamStateLabel,
  type MergedAttentionItem,
} from "./view.ts";

export type RinNowView =
  | "now"
  | "stream"
  | "signal"
  | "capsule"
  | "dreams"
  | "history"
  | "lines"
  | "attention"
  | "changes";

export interface RinNowParams extends Record<string, unknown> {
  readonly scope?: string;
  readonly view?: RinNowView;
  readonly id?: string;
}

type Dict = Record<string, any>;

function makeKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
}

async function fetchNowSnapshot(client: NiwaClient, scope?: string): Promise<Dict> {
  let response: Dict;
  try {
    response = await client.call<Now>("rin.now", {
      limit: 6,
      ...(scope ? { scope } : {}),
    });
  } catch (err) {
    if (isDeniedError(err) || !isUnavailableError(err)) throw err;
    const board = await client.call<ContinuityBoard>("continuity.overview", {
      limit: 6,
      ...(scope ? { scope } : {}),
    });
    response = { availability: "ready", personal: null, board };
  }

  const board = response["board"] as ContinuityBoard | null | undefined;
  if (board?.dreams?.nextCursor) {
    const items = await callAllPages<ContinuityRun>(
      client,
      "continuity.dream.list",
      { reviewOnly: true, limit: 6 },
      "items",
      board.dreams as unknown as Dict,
    );
    response = {
      ...response,
      board: {
        ...board,
        dreams: { ...board.dreams, items },
      },
    };
  }
  return response;
}

async function fetchNowView(
  client: NiwaClient,
  view: RinNowView,
  id: string,
  scope?: string,
): Promise<Dict> {
  if (view === "now") return fetchNowSnapshot(client, scope);

  const loadDetail = async (): Promise<Dict> => {
    switch (view) {
      case "stream": {
        const w = await client.call<Dict>("continuity.workstream.get", { id });
        const [decisions, rejections, loops, links, sessions, triggers, capsules, changes] =
          await Promise.all([
            ...(["decision", "rejection", "loop"] as const).map((kind) =>
              callAllPages<Dict>(client, "continuity.workstream.points", { id, kind }, "items", w[`${kind}s`]),
            ),
            callAllPages<Dict>(client, "continuity.workstream.links", { id }, "items", w["links"]),
            callAllPages<Dict>(client, "continuity.workstream.sessions", { id }, "items", w["sessions"]),
            callAllPages<Dict>(client, "continuity.trigger.list", { stream: id }),
            callAllPages<Dict>(client, "continuity.capsule.list", { stream: id }),
            callAllPages<Dict>(client, "continuity.changes.list", { stream: id, since: 0 }),
          ]);
        return { ...w, decisions, rejections, loops, links, sessions, triggers, capsules, changes };
      }
      case "signal": {
        const signal = await client.call<Dict>("continuity.signal.get", { id });
        const [stream, trigger] = await Promise.all([
          client.call<Dict>("continuity.workstream.get", { id: signal["stream"] }),
          signal["trigger"]
            ? client.call<Dict>("continuity.trigger.get", { id: signal["trigger"] })
            : Promise.resolve(null),
        ]);
        return { ...signal, stream, trigger };
      }
      case "capsule":
        return client.call<Dict>("continuity.capsule.get", { id });
      case "attention": {
        const snap = await fetchNowSnapshot(client, scope);
        const signals = snap["board"]
          ? await callAllPages<ContinuitySignal>(client, "continuity.signal.list", { state: "visible" })
          : [];
        return {
          items: mergeAttention(signals, snap["personal"]?.items ?? []),
          streams: snap["board"]?.streams?.items ?? [],
        };
      }
      case "changes":
        return { items: await callAllPages<Dict>(client, "continuity.changes.list", { since: 0 }) };
      case "dreams": {
        if (!id) return { items: await callAllPages<Dict>(client, "continuity.dream.list") };
        const run = await client.call<Dict>("continuity.dream.status", { id });
        if (!run["digest"]) return { run, ops: [] };
        const ops: Dict[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const diff = await client.call<Dict>("continuity.dream.diff", {
            id,
            rev: run["rev"],
            limit: 20,
            ...(cursor === undefined ? {} : { cursor }),
          });
          if (
            diff["run"]?.id !== run["id"] ||
            diff["run"]?.rev !== run["rev"] ||
            diff["run"]?.digest !== run["digest"]
          ) {
            throw new Error("Версия изменилась. Перечитайте предложения.");
          }
          for (const op of diff["operations"]?.items ?? []) {
            if (seen.has(op.id)) throw new Error("Повтор операции");
            seen.add(op.id);
            ops.push(op);
          }
          const prev = cursor;
          cursor = diff["operations"]?.nextCursor ?? undefined;
          if (cursor && (!(diff["operations"]?.items?.length) || prev === cursor || ops.length > 30)) {
            throw new Error("Не удалось получить все страницы");
          }
        } while (cursor);
        if (ops.filter((o) => o["state"] === "staged").length !== run["counts"]?.staged) {
          throw new Error("Получен неполный набор. Обновите предложения.");
        }
        return { run, ops };
      }
      case "lines":
        return {};
      case "history": {
        const [jobs, settings, recent] = await Promise.all(
          [
            client.call<Dict>("continuity.distill.list", { limit: 10 }),
            client.call<Dict>("continuity.distill.config", {}),
            client.call<Dict>("continuity.changes.list", { since: 0, limit: 5 }),
          ].map((promise) =>
            promise.catch((err) => {
              if (isDeniedError(err)) throw err;
              return { error: errorMessage(err) };
            }),
          ),
        );
        return { jobs, settings, recent };
      }
    }
  };

  const [detail, observation] = await Promise.all([
    loadDetail(),
    client
      .call<Dict>("continuity.overview", { limit: 1 })
      .then((b) => String(b["health"]?.status ?? "ok"))
      .catch(() => "limited"),
  ]);
  return { ...detail, observation };
}

function EvidenceRefs({ refs = [], caption = "Источник" }: { readonly refs?: readonly string[]; readonly caption?: string }) {
  const client = useNiwa();
  const nav = useNavigation();
  if (!refs.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {refs.map((id, idx) => (
        <EvidenceItem
          key={id}
          label={caption + (refs.length > 1 ? ` ${String(idx + 1)}` : "")}
          load={async () => client.call<Dict>("continuity.evidence.get", { id })}
          onOpenSession={(sessionId) => nav.navigate(target.entity("session", sessionId))}
        />
      ))}
    </div>
  );
}

function EvidenceItem({
  label,
  load,
  onOpenSession,
}: {
  readonly label: string;
  readonly load: () => Promise<Dict>;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const [loaded, setLoaded] = useState<Dict | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const handleOpen = async (open: boolean) => {
    if (!open || loaded !== null || loading) return;
    setLoading(true);
    setErr("");
    try {
      setLoaded(await load());
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Disclosure label={label} onOpenChange={(open) => void handleOpen(open)}>
      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner /> Загружаю цитату…
        </div>
      ) : err ? (
        <p className="text-xs text-destructive">{err}</p>
      ) : loaded && loaded["status"] === "available" && loaded["quote"] ? (
        <blockquote className="space-y-1 text-xs">
          <p className="whitespace-pre-wrap break-words">{String(loaded["quote"])}</p>
          <p className="text-muted-foreground">
            {continuityLabel(String(loaded["actor"] ?? ""))} · {formatRuDate(loaded["at"])}
          </p>
          {loaded["openSession"] ? (
            <Button
              type="button"
              size="xs"
              variant="link"
              onClick={() => onOpenSession(String(loaded["openSession"]))}
            >
              К сессии
            </Button>
          ) : null}
        </blockquote>
      ) : (
        <p className="text-xs text-muted-foreground">Цитата недоступна или источник изменился.</p>
      )}
    </Disclosure>
  );
}

function TimelineLines({ items }: { readonly items: readonly Dict[] }) {
  const [limit, setLimit] = useState(8);
  if (items.length === 0) return <Quiet>Записей пока нет.</Quiet>;
  return (
    <div className="space-y-2">
      <ul className="divide-y rounded-lg border bg-card px-3">
        {items.slice(0, limit).map((item, idx) => (
          <li key={String(item["id"] ?? idx)} className="space-y-1 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {item["kind"] ? <Badge variant="outline">{continuityLabel(String(item["kind"]))}</Badge> : null}
              {item["actor"] ? <span>{continuityLabel(String(item["actor"]))}</span> : null}
              {item["at"] ? <span>{formatRuDate(Number(item["at"]))}</span> : null}
            </div>
            <p className="break-words text-sm">{cleanText(item["text"], 220)}</p>
            <EvidenceRefs refs={Array.isArray(item["refs"]) ? (item["refs"] as string[]) : []} />
            <RawDisclosure value={item["text"]} />
          </li>
        ))}
      </ul>
      {items.length > limit ? (
        <Button type="button" variant="outline" size="sm" onClick={() => setLimit((n) => n + 15)}>
          Показать ещё ({items.length - limit})
        </Button>
      ) : null}
    </div>
  );
}

function SignalsGrid({
  items,
  streams = [],
  onOpenSignal,
  onOpenStream,
}: {
  readonly items: readonly MergedAttentionItem[];
  readonly streams?: readonly ContinuityWs[];
  readonly onOpenSignal: (id: string) => void;
  readonly onOpenStream: (id: string) => void;
}) {
  const nav = useNavigation();
  if (items.length === 0) return <Quiet>Активных поводов нет.</Quiet>;
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {items.map((item) => {
        if (item.source === "signal") {
          const meta = DETECTOR_META[item.detector] ?? { caption: "Сигнал", variant: "secondary" as const };
          const stream = streams.find((s) => s.id === item.stream);
          const proj = projectName(stream?.scope ?? item.stream);
          return (
            <Card key={item.id} className="space-y-2 p-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={meta.variant}>{meta.caption}</Badge>
                {proj ? <Badge variant="outline">{proj}</Badge> : null}
                <span className="ml-auto text-xs text-muted-foreground">{formatRuDate(item.changedAt)}</span>
              </div>
              <h3 className="break-words text-sm font-semibold">{cleanText(item.title, 120)}</h3>
              <p className="break-words text-sm text-muted-foreground">{cleanText(item.why, 240)}</p>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button type="button" size="sm" variant="outline" onClick={() => onOpenSignal(item.id)}>
                  Посмотреть основания
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => onOpenStream(item.stream)}>
                  К линии →
                </Button>
              </div>
            </Card>
          );
        }

        const kindLabel =
          item.kind === "case"
            ? "Дело"
            : item.kind === "commitment"
              ? "Обязательство"
              : item.kind === "workstream"
                ? "Линия работы"
                : "От Рин";
        return (
          <Card key={item.id} className="space-y-2 p-3.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="default">{kindLabel}</Badge>
              <span className="ml-auto text-xs text-muted-foreground">{formatRuDate(item.at)}</span>
            </div>
            <p className="break-words text-sm">{cleanText(item.text, 200)}</p>
            <div className="flex flex-wrap gap-2 pt-1">
              {item.signalId ? (
                <Button type="button" size="sm" variant="outline" onClick={() => onOpenSignal(item.signalId!)}>
                  Посмотреть основания
                </Button>
              ) : null}
              {item.kind === "workstream" ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => onOpenStream(item.id)}>
                  К линии →
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    nav.navigate(
                      item.kind === "case"
                        ? target.screen("rin.cases", { case: item.id })
                        : target.screen("rin.attention", { item: item.id }),
                    )
                  }
                >
                  Открыть →
                </Button>
              )}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function StreamsGrid({
  items,
  onOpenStream,
}: {
  readonly items: readonly ContinuityWs[];
  readonly onOpenStream: (id: string) => void;
}) {
  if (items.length === 0) return <Quiet>Активных линий работы нет.</Quiet>;
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {items.map((w) => {
        const proj = projectName(w.scope);
        return (
          <Card key={w.id} className="space-y-2 p-3.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={w.disputed ? "destructive" : "secondary"}>{workstreamStateLabel(w)}</Badge>
              {proj ? <Badge variant="outline">{proj}</Badge> : null}
              <span className="ml-auto text-xs text-muted-foreground">{formatRuDate(w.changedAt)}</span>
            </div>
            <button
              type="button"
              className="block text-left text-sm font-semibold hover:underline"
              onClick={() => onOpenStream(w.id)}
            >
              {streamTitle(w)}
            </button>
            <p className="break-words text-sm text-muted-foreground">
              {cleanText(w.delta?.text || w.goal, 180)}
            </p>
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <Badge variant="outline">Сессии · {w.sessionCount}</Badge>
              <Badge variant={w.openLoops > 0 ? "default" : "outline"}>Вопросы · {w.openLoops}</Badge>
              {technical(w.title) ? <Badge variant="outline">Событие</Badge> : null}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function DreamInviteBanner({
  runs,
  onOpenDreams,
}: {
  readonly runs: readonly ContinuityRun[];
  readonly onOpenDreams: (id?: string) => void;
}) {
  const pending = runs.filter((r) => r.counts.staged > 0);
  const total = pending.reduce((sum, r) => sum + r.counts.staged, 0);
  if (total === 0) return null;
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Badge variant="default">Сон</Badge>
          <h3 className="text-sm font-semibold">{pluralProposals(total)} к ревью</h3>
        </div>
        <p className="text-xs text-muted-foreground">
          Проверьте предложенные изменения перед записью в долговременную память.
        </p>
      </div>
      <Button
        type="button"
        variant="default"
        size="sm"
        onClick={() => onOpenDreams(pending.length === 1 ? pending[0]!.id : undefined)}
      >
        Открыть ревью →
      </Button>
    </Card>
  );
}

function TriggerCard({ item, onReload }: { readonly item: Dict; readonly onReload: () => void }) {
  const arm = useAction("continuity.trigger.arm");
  const confirm = useAction("continuity.trigger.confirm");
  const isMatched = item["state"] === "matched";
  const canAct = item["state"] === "candidate" || (isMatched && Boolean(item["needsConfirmation"]));
  const activeAction = isMatched ? confirm : arm;

  const act = async () => {
    await activeAction.call({
      id: item["id"],
      rev: item["rev"],
      key: makeKey(),
      ...(isMatched ? { matchRefs: item["matchRefs"] } : {}),
    });
    onReload();
  };

  const atoms: Dict[] = item["condition"]?.all ?? item["condition"]?.any ?? [];
  return (
    <Card className="space-y-2 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm">{cleanText(item["intent"], 140)}</strong>
        <Badge variant="outline">{continuityLabel(String(item["state"] ?? ""))}</Badge>
      </div>
      {item["why"] ? <p className="text-sm text-muted-foreground">{cleanText(item["why"], 240)}</p> : null}
      {atoms.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {atoms.map((a, idx) => {
            const v = item["atomResults"]?.[idx]?.truth ?? a["truth"] ?? item["truth"];
            const yes = v === true || v === "true";
            const no = v === false || v === "false";
            return (
              <Badge key={idx} variant={yes ? "default" : no ? "destructive" : "secondary"}>
                {cleanText(a["label"] || a["key"] || a["criterion"] || a["ref"] || a["kind"], 32)} ·{" "}
                {yes ? "выполнено" : no ? "нет" : "ждём"}
              </Badge>
            );
          })}
        </div>
      ) : null}
      {item["expiresAt"] ? (
        <p className="text-xs text-muted-foreground">До {formatRuDate(Number(item["expiresAt"]))}</p>
      ) : null}
      <EvidenceRefs refs={Array.isArray(item["refs"]) ? (item["refs"] as string[]) : []} />
      <EvidenceRefs refs={Array.isArray(item["matchRefs"]) ? (item["matchRefs"] as string[]) : []} caption="Совпадение" />
      {canAct ? (
        <Button type="button" size="sm" variant="outline" disabled={activeAction.pending} onClick={() => void act()}>
          {isMatched ? "Подтвердить совпадение" : "Следить"}
        </Button>
      ) : null}
      {activeAction.error ? <Alert>{activeAction.error.message}</Alert> : null}
    </Card>
  );
}

function StreamDetailView({
  data,
  onReload,
  onOpenCapsule,
  onOpenStream,
}: {
  readonly data: Dict;
  readonly onReload: () => void;
  readonly onOpenCapsule: (id: string) => void;
  readonly onOpenStream: (id: string) => void;
}) {
  const nav = useNavigation();
  const [capLimit, setCapLimit] = useState(6);
  const title = streamTitle(data as ContinuityWs);
  const goal = cleanText(data["goal"]);
  const delta = cleanText(data["delta"]?.text);
  const understanding: Dict[] = (data["understanding"] ?? []).filter(
    (v: Dict) => ![goal, delta, title].includes(cleanText(v["text"])),
  );
  const choices: Array<Dict & { positive?: boolean }> = [
    ...(data["decisions"] ?? []).map((x: Dict) => ({ ...x, positive: true })),
    ...(data["rejections"] ?? []),
  ];
  const externalLinks: Dict[] = (data["links"] ?? []).filter(
    (x: Dict) => x["kind"] !== "point" && x["kind"] !== "session",
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
      <div className="space-y-4">
        <Card className="space-y-2 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={data["disputed"] ? "destructive" : "secondary"}>
              {workstreamStateLabel(data as ContinuityWs)}
            </Badge>
            {projectName(data["scope"]) ? <Badge variant="outline">{projectName(data["scope"])}</Badge> : null}
            {data["changedAt"] ? (
              <span className="ml-auto text-xs text-muted-foreground">
                Обновлено {formatRuDate(Number(data["changedAt"]))}
              </span>
            ) : null}
          </div>
          {goal && goal !== title ? <p className="text-sm">{goal}</p> : null}
          {delta && delta !== goal && delta !== title ? (
            <p className="text-sm text-muted-foreground">{delta}</p>
          ) : null}
          <RawDisclosure value={data["goal"]} caption="Исходная цель" />
          {understanding.length > 0 ? (
            <div className="space-y-1.5 pt-2">
              <h3 className="text-sm font-semibold">Текущее понимание</h3>
              <ul className="space-y-1.5 text-sm">
                {understanding.map((p, idx) => (
                  <li key={idx} className="space-y-1">
                    <p>{cleanText(p["text"], 240)}</p>
                    <EvidenceRefs refs={Array.isArray(p["refs"]) ? (p["refs"] as string[]) : []} />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>

        {choices.length > 0 ? (
          <SectionCard title="Решения и альтернативы">
            <div className="space-y-2">
              {choices.map((x, idx) => (
                <div key={String(x["id"] ?? idx)} className="space-y-1 rounded-md border p-3">
                  <Badge variant={x.positive ? "default" : "destructive"}>
                    {x.positive ? "Принято" : "Отклонено"}
                  </Badge>
                  <p className="text-sm font-medium">{cleanText(x["text"], 220)}</p>
                  {x["reason"] ? <p className="text-xs text-muted-foreground">{cleanText(x["reason"])}</p> : null}
                  <EvidenceRefs refs={Array.isArray(x["refs"]) ? (x["refs"] as string[]) : []} />
                </div>
              ))}
            </div>
          </SectionCard>
        ) : null}

        {(data["triggers"]?.length ?? 0) + (data["loops"]?.length ?? 0) > 0 ? (
          <SectionCard title="Когда вернуться">
            <div className="space-y-2">
              {(data["triggers"] ?? []).map((t: Dict) => (
                <TriggerCard key={String(t["id"])} item={t} onReload={onReload} />
              ))}
              {(data["loops"] ?? []).map((loop: Dict, idx: number) => (
                <div key={String(loop["id"] ?? idx)} className="space-y-1 rounded-md border p-3">
                  <Badge variant="secondary">Открытый вопрос</Badge>
                  <p className="text-sm">{cleanText(loop["text"], 220)}</p>
                  <EvidenceRefs refs={Array.isArray(loop["refs"]) ? (loop["refs"] as string[]) : []} />
                </div>
              ))}
            </div>
          </SectionCard>
        ) : null}

        {(data["capsules"]?.length ?? 0) > 0 ? (
          <SectionCard title="Капсулы">
            <ul className="divide-y rounded-lg border bg-card px-3">
              {(data["capsules"] as Dict[]).slice(0, capLimit).map((c) => (
                <li key={String(c["id"])} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{formatRuDate(Number(c["at"]))}</span>
                      {c["path"] ? <Badge variant="outline">{String(c["path"])}</Badge> : null}
                    </div>
                    <p className="text-sm font-medium">{cleanText(c["headline"], 140)}</p>
                  </div>
                  <Button type="button" size="sm" variant="outline" onClick={() => onOpenCapsule(String(c["id"]))}>
                    Открыть
                  </Button>
                </li>
              ))}
            </ul>
            {(data["capsules"] as Dict[]).length > capLimit ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setCapLimit((n) => n + 10)}>
                Ещё капсулы
              </Button>
            ) : null}
          </SectionCard>
        ) : null}

        {(data["changes"]?.length ?? 0) > 0 ? (
          <SectionCard title="Хронология">
            <TimelineLines items={data["changes"] as Dict[]} />
          </SectionCard>
        ) : null}
      </div>

      <aside className="space-y-4">
        <SectionCard title="Сессии">
          {(data["sessions"]?.length ?? 0) === 0 ? (
            <Quiet>Нет доступных сессий.</Quiet>
          ) : (
            <ul className="space-y-2 text-sm">
              {(data["sessions"] as Dict[]).map((s) => (
                <li key={String(s["id"])} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2.5">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{cleanText(s["label"] || s["id"], 60)}</p>
                    <p className="text-xs text-muted-foreground">{cleanText(s["harness"] || s["status"], 40)}</p>
                  </div>
                  {s["openSession"] ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => nav.navigate(target.entity("session", String(s["openSession"])))}
                    >
                      К сессии
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        {externalLinks.length > 0 ? (
          <SectionCard title="Связанное">
            <div className="flex flex-wrap gap-1.5">
              {externalLinks.map((x) => {
                const label = cleanText(x["label"], 50);
                if (x["kind"] === "stream") {
                  return (
                    <Button
                      key={`${String(x["kind"])}:${String(x["ref"])}`}
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenStream(String(x["ref"]))}
                    >
                      {label}
                    </Button>
                  );
                }
                if (x["kind"] === "run") {
                  return (
                    <Button
                      key={`${String(x["kind"])}:${String(x["ref"])}`}
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => nav.navigate(target.entity("run", String(x["ref"])))}
                    >
                      {label}
                    </Button>
                  );
                }
                return (
                  <Badge key={`${String(x["kind"])}:${String(x["ref"])}`} variant="outline">
                    {label}
                  </Badge>
                );
              })}
            </div>
          </SectionCard>
        ) : null}
      </aside>
    </div>
  );
}

function defaultTomorrowLocal(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function SignalDetailView({
  data,
  onReload,
  onOpenStream,
}: {
  readonly data: Dict;
  readonly onReload: () => void;
  readonly onOpenStream: (id: string) => void;
}) {
  const snoozeAction = useAction("continuity.signal.snooze");
  const closeAction = useAction("continuity.signal.close");
  const [until, setUntil] = useState(defaultTomorrowLocal);
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState("");

  const meta = DETECTOR_META[String(data["detector"] ?? "")] ?? { caption: "От Рин", variant: "secondary" as const };
  const busy = snoozeAction.pending || closeAction.pending;

  const act = async (kind: "snooze" | "close") => {
    setLocalError("");
    const ms = new Date(until).getTime();
    if (kind === "snooze" && !(ms > Date.now())) {
      setLocalError("Укажите время в будущем.");
      return;
    }
    try {
      if (kind === "snooze") {
        await snoozeAction.call({ id: data["id"], rev: data["rev"], key: makeKey(), until: ms });
        setNote(`Отложено до ${formatRuDate(ms)}`);
      } else {
        await closeAction.call({ id: data["id"], rev: data["rev"], key: makeKey() });
        setNote("Карточка закрыта");
      }
      onReload();
    } catch (e) {
      setLocalError(errorMessage(e));
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
      <div className="space-y-4">
        <Card className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={meta.variant}>{meta.caption}</Badge>
            <span className="ml-auto text-xs text-muted-foreground">{formatRuDate(Number(data["changedAt"]))}</span>
          </div>
          <h2 className="text-base font-semibold">{cleanText(data["title"], 140)}</h2>
          <p className="text-sm">{cleanText(data["why"], 300)}</p>
          <RawDisclosure value={data["why"]} caption="Полное обоснование" limit={100} />
          <EvidenceRefs refs={Array.isArray(data["refs"]) ? (data["refs"] as string[]) : []} />
        </Card>

        {data["stream"] ? (
          <SectionCard title="Контекст">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium">{cleanText(data["stream"]["title"], 120)}</p>
                <p className="text-xs text-muted-foreground">{cleanText(data["stream"]["goal"], 180)}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onOpenStream(String(data["stream"]["id"]))}
              >
                К линии →
              </Button>
            </div>
            {data["trigger"] ? <TriggerCard item={data["trigger"]} onReload={onReload} /> : null}
          </SectionCard>
        ) : null}
      </div>

      <aside>
        <SectionCard title="Напоминание">
          {note ? (
            <p role="status" className="text-sm font-medium">
              {note}
            </p>
          ) : ["visible", "snoozed"].includes(String(data["state"])) ? (
            <div className="space-y-3">
              <label className="block space-y-1 text-xs">
                <span>Отложить до</span>
                <Input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setUntil(defaultTomorrowLocal())}>
                  Завтра утром
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act("snooze")}>
                  Отложить
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {data["trigger"]
                  ? "Закрытие завершит одноразовое ожидание."
                  : "Закрытие уберёт этот повод. Исходные факты сохранятся."}
              </p>
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void act("close")}>
                Закрыть
              </Button>
              {localError ? <Alert>{localError}</Alert> : null}
            </div>
          ) : (
            <Quiet>Статус: {continuityLabel(String(data["state"]))}</Quiet>
          )}
        </SectionCard>
      </aside>
    </div>
  );
}

function CapsuleDetailView({ data }: { readonly data: Dict }) {
  const nav = useNavigation();
  const sections: ReadonlyArray<readonly [string, string]> = [
    ["goal", "Цель"],
    ["state", "Состояние"],
    ["verified", "Проверено"],
    ["limits", "Ограничения"],
    ["remaining", "Осталось проверить"],
    ["next", "Следующий шаг"],
  ];
  const cls = data["classification"] ?? {};
  return (
    <div className="space-y-4">
      {sections.map(([key, title]) => {
        const line = data["handoff"]?.[key];
        const items: Dict[] = Array.isArray(line) ? line : line ? [line] : [];
        if (items.length === 0) return null;
        return (
          <SectionCard key={key} title={title}>
            <TimelineLines items={items} />
          </SectionCard>
        );
      })}
      <SectionCard title="Ход работы">
        <TimelineLines items={(data["points"] as Dict[]) ?? []} />
      </SectionCard>
      <SectionCard title="Происхождение">
        <p className="text-sm">
          {[cleanText(cls["label"]), cleanText(cls["harness"]), continuityLabel(String(cls["origin"] ?? "")), continuityLabel(String(cls["kind"] ?? ""))]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <p className="text-xs text-muted-foreground">
          {formatRuDate(Number(data["at"]))} · записи [{String(data["lo"])}, {String(data["hi"])}) ·{" "}
          {continuityLabel(String(data["path"] ?? ""))} · {continuityLabel(String(data["quality"] ?? ""))}
        </p>
        {cls["openSession"] ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => nav.navigate(target.entity("session", String(cls["openSession"])))}
          >
            К сессии
          </Button>
        ) : null}
      </SectionCard>
    </div>
  );
}

const DREAM_CHECKS: Readonly<Record<string, string>> = {
  coverage: "Полнота",
  preservation: "Сохранность",
  faithfulness: "Точность",
  sources: "Источники",
};

type DreamVerb = "apply" | "reject";
type DreamPlan = {
  readonly verb: DreamVerb;
  readonly ids: readonly string[];
  readonly rev: number;
  readonly digest: string;
  readonly requestKey: string;
};

function DreamReviewView({
  data,
  stale,
  onReload,
}: {
  readonly data: Dict;
  readonly stale: boolean;
  readonly onReload: () => void;
}) {
  const client = useNiwa();
  const applyAction = useAction("continuity.dream.apply");
  const rejectAction = useAction("continuity.dream.reject");

  const run: Dict = data["run"] ?? {};
  const ops: Dict[] = (data["ops"] as Dict[]) ?? [];
  const [selection, setSelection] = useState<string[]>([]);
  const [plan, setPlan] = useState<DreamPlan | undefined>(undefined);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [pendingDecisionId, setPendingDecisionId] = useState("");
  const [invalidated, setInvalidated] = useState(false);
  const snapshotRev = useRef(run["rev"]);

  const ready = ops.filter((o) => o["state"] === "staged");
  const selected = selection.length > 0 ? ready.filter((o) => selection.includes(String(o["id"]))) : ready;
  const missingDeps = [...new Set<string>(selected.flatMap((o) => (o["dependsOn"] as string[]) ?? []))].filter(
    (depId) =>
      !selected.some((o) => o["id"] === depId) && !ops.some((o) => o["id"] === depId && o["state"] === "applied"),
  );
  const busy = applyAction.pending || rejectAction.pending;
  const frozen =
    invalidated || busy || Boolean(pendingDecisionId) || stale || run["state"] !== "review" || !run["digest"];

  useEffect(() => {
    if (snapshotRev.current === run["rev"]) return;
    snapshotRev.current = run["rev"];
    setSelection([]);
    setPlan(undefined);
    setInvalidated(false);
  }, [run["rev"]]);

  const handleFinish = useCallback(
    (res: Dict) => {
      if (res["state"] === "pending") {
        setPendingDecisionId(String(res["id"] ?? ""));
        return;
      }
      if (res["state"] === "stale") {
        setSelection([]);
        setPlan(undefined);
        setInvalidated(true);
        setError("Основания изменились. Выбор сброшен. Обновите версию перед решением.");
        return;
      }
      setNote(
        res["state"] === "applied" ? "Память обновлена. Запись подтверждена." : "Предложения отклонены.",
      );
      setSelection([]);
      setPlan(undefined);
      setInvalidated(true);
      onReload();
    },
    [onReload],
  );

  useEffect(() => {
    if (!pendingDecisionId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await client.call<Dict>("continuity.dream.decision", { id: pendingDecisionId });
        if (!alive) return;
        if (res["state"] === "pending") {
          timer = setTimeout(() => void poll(), 1500);
          return;
        }
        setPendingDecisionId("");
        handleFinish(res);
      } catch (e) {
        if (!alive) return;
        setPendingDecisionId("");
        setInvalidated(true);
        setError(`Не удалось подтвердить решение. ${errorMessage(e)}`);
      }
    };
    timer = setTimeout(() => void poll(), 700);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [client, pendingDecisionId, handleFinish]);

  const propose = (verb: DreamVerb) => {
    if (frozen || selected.length === 0 || (verb === "apply" && (!run["canApply"] || missingDeps.length > 0))) {
      return;
    }
    setError("");
    setNote("");
    setPlan({
      verb,
      ids: selected.map((o) => String(o["id"])),
      rev: Number(run["rev"]),
      digest: String(run["digest"]),
      requestKey: makeKey(),
    });
  };

  const submit = async () => {
    if (!plan || frozen) return;
    try {
      const action = plan.verb === "apply" ? applyAction : rejectAction;
      const res = (await action.call({
        id: run["id"],
        rev: plan.rev,
        digest: plan.digest,
        ops: [...plan.ids],
        key: plan.requestKey,
      })) as Dict;
      setPlan(undefined);
      handleFinish(res);
    } catch (e) {
      const text = `${errorCode(e)} ${errorMessage(e)}`;
      setPlan(undefined);
      if (/STALE|REVISION/i.test(text)) {
        setSelection([]);
        setInvalidated(true);
        setError("Основания изменились. Перечитайте предложения перед решением.");
      } else {
        setError(errorMessage(e));
      }
    }
  };

  return (
    <div data-protect="true" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{continuityLabel(String(run["state"] ?? ""))}</Badge>
        <Badge variant="outline">{formatRuDate(Number(run["startedAt"]))}</Badge>
        <Badge variant="default">{pluralProposals(ready.length)}</Badge>
      </div>
      {run["reason"] ? <Quiet>{cleanText(run["reason"])}</Quiet> : null}
      {ops.length === 0 ? <EmptyState title="Нет доступных изменений" /> : null}

      <div className="space-y-3">
        {ops.map((op, index) => (
          <Card key={String(op["id"])} className="space-y-2.5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge variant={op["kind"] === "add" ? "default" : "secondary"}>
                {op["kind"] === "revise" ? "Уточнение" : continuityLabel(String(op["kind"]))}
              </Badge>
              <span className="text-xs text-muted-foreground">
                {op["discoveredAt"]
                  ? `Обнаружено ${formatRuDate(Number(op["discoveredAt"]))}`
                  : `Сон от ${formatRuDate(Number(run["startedAt"]))}`}
              </span>
            </div>
            {op["why"] ? <p className="text-sm">{cleanText(op["why"], 260)}</p> : null}
            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-md border p-2.5">
                <p className="text-xs font-medium text-muted-foreground">Было</p>
                <p className="mt-1 text-sm">{cleanText(op["before"]?.text, 350, "Заметки не было")}</p>
              </div>
              <div className="rounded-md border p-2.5">
                <p className="text-xs font-medium text-muted-foreground">Станет</p>
                <p className="mt-1 text-sm">{cleanText(op["after"]?.text, 350, "Без изменений")}</p>
              </div>
            </div>
            <EvidenceRefs refs={Array.isArray(op["refs"]) ? (op["refs"] as string[]) : []} />
            <EvidenceRefs
              refs={Array.isArray(op["counters"]) ? (op["counters"] as string[]) : []}
              caption="Встречное свидетельство"
            />
            {op["checks"] ? (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(op["checks"] as Record<string, string>).map(([k, v]) => (
                  <Badge key={k} variant={v === "pass" ? "default" : v === "fail" ? "destructive" : "outline"}>
                    {DREAM_CHECKS[k] ?? cleanText(k)}
                  </Badge>
                ))}
              </div>
            ) : null}
            {op["state"] === "staged" ? (
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  disabled={frozen || plan !== undefined}
                  checked={selection.includes(String(op["id"]))}
                  onChange={(e) => {
                    const id = String(op["id"]);
                    setSelection((prev) => (e.target.checked ? [...prev, id] : prev.filter((x) => x !== id)));
                  }}
                />
                Выбрать изменение {index + 1}
              </label>
            ) : (
              <p className="text-xs text-muted-foreground">
                {continuityLabel(String(op["state"]))}
                {op["reason"] ? ` · ${cleanText(op["reason"])}` : ""}
              </p>
            )}
          </Card>
        ))}
      </div>

      <Card className="space-y-3 p-4">
        {note ? <p role="status" className="text-sm font-medium">{note}</p> : null}
        {error ? <Alert>{error}</Alert> : null}
        {pendingDecisionId || busy ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Ждём подтверждения решения…
          </div>
        ) : stale || invalidated ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setSelection([]);
              setPlan(undefined);
              setInvalidated(false);
              setError("");
              onReload();
            }}
          >
            Перечитать версию перед решением
          </Button>
        ) : ready.length > 0 && run["state"] === "review" ? (
          <div className="space-y-2">
            {!run["canApply"] ? <Quiet>Запись в память недоступна.</Quiet> : null}
            {missingDeps.length > 0 ? (
              <p className="text-xs text-destructive">
                Для принятия выберите зависимые изменения:{" "}
                {missingDeps.map((depId) => ops.findIndex((o) => o["id"] === depId) + 1 || depId).join(", ")}.
              </p>
            ) : null}
            {plan ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm">
                  {plan.verb === "apply" ? "Принять" : "Отклонить"} {pluralProposals(plan.ids.length)}?
                </span>
                <Button type="button" size="sm" variant="default" disabled={frozen} onClick={() => void submit()}>
                  Подтвердить решение
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setPlan(undefined)}>
                  Назад
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={frozen || !run["canApply"] || missingDeps.length > 0}
                  onClick={() => propose("apply")}
                >
                  Принять {selection.length ? "выбранные" : "все доступные"} ({selected.length})
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={frozen}
                  onClick={() => propose("reject")}
                >
                  Отклонить {selection.length ? "выбранные" : "все доступные"} ({selected.length})
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function LinesAndHistoryView({
  data,
  onlyLines,
  onOpenStream,
  onOpenCapsule,
  onOpenChanges,
}: {
  readonly data: Dict;
  readonly onlyLines: boolean;
  readonly onOpenStream: (id: string) => void;
  readonly onOpenCapsule: (id: string) => void;
  readonly onOpenChanges: () => void;
}) {
  const client = useNiwa();
  const [query, setQuery] = useState("");
  const [includeEnded, setIncludeEnded] = useState(false);
  const [rows, setRows] = useState<ContinuityWs[] | undefined>(undefined);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      setErr("");
      callAllPages<ContinuityWs>(client, "continuity.workstream.list", {
        ...(query.trim() ? { q: query.trim() } : {}),
        ...(!includeEnded ? { current: true } : {}),
      }).then(
        (list) => {
          if (alive) setRows(list);
        },
        (e) => {
          if (alive) {
            setRows(undefined);
            setErr(errorMessage(e));
          }
        },
      );
    }, 220);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [client, query, includeEnded, data]);

  const cfg = data["settings"]?.config;
  return (
    <div className="space-y-4">
      {!onlyLines && (data["recent"]?.items?.length ?? 0) > 0 ? (
        <SectionCard
          title="Последние события"
          actions={
            data["recent"]?.nextCursor ? (
              <Button type="button" size="sm" variant="ghost" onClick={onOpenChanges}>
                Вся история
              </Button>
            ) : null
          }
        >
          <TimelineLines items={data["recent"].items as Dict[]} />
        </SectionCard>
      ) : null}

      <SectionCard title="Линии работы">
        <div className="flex flex-wrap items-center gap-3">
          <Input
            type="search"
            placeholder="Найти линию работы"
            aria-label="Поиск по линиям"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="max-w-sm"
          />
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={includeEnded}
              onChange={(e) => setIncludeEnded(e.target.checked)}
            />
            Показывать завершённые
          </label>
        </div>
        {err ? <Alert>{err}</Alert> : null}
        {rows === undefined ? (
          <Quiet>Загружаю линии…</Quiet>
        ) : rows.length === 0 ? (
          <EmptyState title="Ничего не найдено" />
        ) : (
          <StreamsGrid items={rows} onOpenStream={onOpenStream} />
        )}
      </SectionCard>

      {!onlyLines ? (
        <SectionCard title="Состояние наблюдения">
          {data["settings"]?.error || data["jobs"]?.error || data["recent"]?.error ? (
            <Alert>{String(data["settings"]?.error || data["jobs"]?.error || data["recent"]?.error)}</Alert>
          ) : null}
          {cfg ? (
            <div className="flex flex-wrap gap-2">
              <Badge variant={cfg.enabled ? "default" : "secondary"}>
                {cfg.enabled ? "Наблюдение включено" : "Наблюдение выключено"}
              </Badge>
              {cfg.global?.afterMs ? (
                <Badge variant="outline">Пауза · {Math.round(cfg.global.afterMs / 1000)} с</Badge>
              ) : null}
            </div>
          ) : null}
          {(data["jobs"]?.items?.length ?? 0) > 0 ? (
            <ul className="divide-y rounded-lg border bg-card px-3">
              {(data["jobs"].items as Dict[]).map((j) => (
                <li key={String(j["id"])} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <div>
                    <span className="font-medium">{continuityLabel(String(j["state"]))}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {String(j["reason"] || continuityLabel(String(j["path"] ?? "")))}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">{formatRuDate(Number(j["updatedAt"]))}</span>
                    {j["capsule"] ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenCapsule(String(j["capsule"]))}
                      >
                        Капсула
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </SectionCard>
      ) : null}
    </div>
  );
}

const SUBVIEW_TABS: ReadonlyArray<{ readonly view: RinNowView; readonly label: string }> = [
  { view: "now", label: "Сейчас" },
  { view: "lines", label: "Линии" },
  { view: "dreams", label: "Сон" },
  { view: "history", label: "История" },
];

export function RinNowScreen({ params, layout }: ScreenComponentProps<RinNowParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const view: RinNowView = params.view ?? "now";
  const id = typeof params.id === "string" ? params.id : "";
  const scope = typeof params.scope === "string" ? params.scope : undefined;

  const [data, setData] = useState<Dict | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(0);
  const seqRef = useRef(0);

  const load = useCallback(
    async (force = false) => {
      const n = ++seqRef.current;
      if (force || data === undefined) setLoading(true);
      try {
        const result = await fetchNowView(client, view, id, scope);
        if (seqRef.current !== n) return;
        setData(result);
        setError("");
        setStale(false);
        setUpdatedAt(Date.now());
      } catch (e) {
        if (seqRef.current !== n) return;
        setError(errorMessage(e));
        if (isDeniedError(e)) setData(undefined);
      } finally {
        if (seqRef.current === n) setLoading(false);
      }
    },
    [client, view, id, scope],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  useLive("rin.now.changed", {
    onEvent: () => {
      if (view === "dreams" && id) setStale(true);
      else void load(false);
    },
  });
  useLive("continuity.view.changed", {
    onEvent: () => {
      if (view === "dreams" && id) setStale(true);
      else void load(false);
    },
  });

  const openView = (nextView: RinNowView, nextId?: string) => {
    nav.navigate(
      target.screen("rin.now", {
        ...(scope ? { scope } : {}),
        ...(nextView === "now" ? {} : { view: nextView }),
        ...(nextId ? { id: nextId } : {}),
      }),
    );
  };

  const board = data?.["board"] as ContinuityBoard | null | undefined;
  const personal = data?.["personal"] as Now["personal"] | null | undefined;
  const merged = mergeAttention(board?.attention?.items ?? [], personal?.items ?? []);
  const healthStatus = error
    ? "offline"
    : board?.health?.status ??
      (typeof data?.["observation"] === "string" ? data["observation"] : undefined) ??
      (data?.["availability"] === "personal-only" ? "limited" : undefined);

  if (layout === "card") {
    return (
      <Card className="space-y-3 p-4" data-slot="rin-now-card">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Рин · Сейчас</h2>
          <Button type="button" size="xs" variant="outline" onClick={() => nav.navigate(target.screen("rin.now"))}>
            Открыть →
          </Button>
        </div>
        {error ? <Alert>{error}</Alert> : null}
        {loading && !data ? <Quiet>Загружаю…</Quiet> : null}
        {personal?.brief ? <p className="text-sm">{cleanText(personal.brief)}</p> : null}
        {merged.length > 0 ? (
          <ul className="space-y-1.5 text-sm">
            {merged.slice(0, 3).map((item) => (
              <li key={item.id} className="truncate">
                • {item.source === "signal" ? cleanText(item.title, 90) : cleanText(item.text, 90)}
              </li>
            ))}
          </ul>
        ) : !loading ? (
          <Quiet>Новых поводов для внимания нет.</Quiet>
        ) : null}
      </Card>
    );
  }

  const healthLabel =
    healthStatus === "ok"
      ? "Наблюдаю"
      : healthStatus === "offline"
        ? "Нет связи"
        : healthStatus === "syncing"
          ? "Обновление"
          : healthStatus === "limited"
            ? "Частичный охват"
            : undefined;

  return (
    <article className="desk-page space-y-4" data-slot="rin-now-screen">
      <PageHeading
        title={view === "stream" && data ? streamTitle(data as ContinuityWs) : "Рин · Сейчас"}
        meta={updatedAt ? `Обновлено в ${formatRuTime(updatedAt)}` : undefined}
      >
        <div className="flex flex-wrap items-center gap-2">
          {healthLabel ? (
            <Badge variant={healthStatus === "ok" ? "default" : healthStatus === "offline" ? "destructive" : "secondary"}>
              {healthLabel}
            </Badge>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={() => void load(true)}>
            Обновить
          </Button>
        </div>
      </PageHeading>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <RinScreenNav active="rin.now" layout={layout} />
        <div className="flex flex-wrap gap-1">
          {SUBVIEW_TABS.map((tab) => (
            <Button
              key={tab.view}
              type="button"
              size="xs"
              variant={
                (view === tab.view ||
                  (tab.view === "lines" && (view === "stream" || view === "capsule")) ||
                  (tab.view === "now" && (view === "signal" || view === "attention")))
                  ? "secondary"
                  : "ghost"
              }
              onClick={() => openView(tab.view)}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </div>

      {stale ? (
        <Alert className="flex flex-wrap items-center justify-between gap-2">
          <span>Появились новые данные.</span>
          <Button type="button" size="xs" variant="outline" onClick={() => void load(true)}>
            Обновить
          </Button>
        </Alert>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}

      {loading && data === undefined ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> Загружаю обзор…
        </div>
      ) : data === undefined ? null : view === "stream" ? (
        <StreamDetailView
          data={data}
          onReload={() => void load(true)}
          onOpenCapsule={(capId) => openView("capsule", capId)}
          onOpenStream={(streamId) => openView("stream", streamId)}
        />
      ) : view === "signal" ? (
        <SignalDetailView
          data={data}
          onReload={() => void load(true)}
          onOpenStream={(streamId) => openView("stream", streamId)}
        />
      ) : view === "capsule" ? (
        <CapsuleDetailView data={data} />
      ) : view === "dreams" ? (
        id ? (
          <DreamReviewView data={data} stale={stale || Boolean(error)} onReload={() => void load(true)} />
        ) : (
          <SectionCard title="Изменения памяти">
            {(data["items"]?.length ?? 0) === 0 ? (
              <EmptyState title="Пока нет запусков сна" />
            ) : (
              <ul className="divide-y rounded-lg border bg-card px-3">
                {(data["items"] as Dict[]).map((r) => (
                  <li key={String(r["id"])} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div>
                      <p className="text-sm font-medium">{formatRuDate(Number(r["startedAt"]))}</p>
                      <p className="text-xs text-muted-foreground">
                        {pluralProposals(Number(r["counts"]?.staged ?? 0))} ·{" "}
                        {continuityLabel(String(r["state"] ?? ""))}
                      </p>
                    </div>
                    <Button type="button" size="sm" variant="outline" onClick={() => openView("dreams", String(r["id"]))}>
                      Открыть
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        )
      ) : view === "lines" || view === "history" ? (
        <LinesAndHistoryView
          data={data}
          onlyLines={view === "lines"}
          onOpenStream={(streamId) => openView("stream", streamId)}
          onOpenCapsule={(capId) => openView("capsule", capId)}
          onOpenChanges={() => openView("changes")}
        />
      ) : view === "attention" ? (
        <SectionCard title="Все поводы">
          <SignalsGrid
            items={(data["items"] as MergedAttentionItem[]) ?? []}
            streams={(data["streams"] as ContinuityWs[]) ?? []}
            onOpenSignal={(sigId) => openView("signal", sigId)}
            onOpenStream={(streamId) => openView("stream", streamId)}
          />
        </SectionCard>
      ) : view === "changes" ? (
        <SectionCard title="Последние изменения">
          <TimelineLines items={(data["items"] as Dict[]) ?? []} />
        </SectionCard>
      ) : (
        <div className="space-y-4">
          {personal?.brief ? (
            <Card className="p-4">
              <p className="text-sm">{cleanText(personal.brief, 240)}</p>
            </Card>
          ) : null}
          {!board && data["reason"] ? (
            <Quiet>{cleanText(data["reason"]) || "Общая доска недоступна"}</Quiet>
          ) : null}
          {board && board.health.status !== "ok" ? (
            <Quiet>{cleanText(board.health.reason) || "Часть истории ещё обрабатывается"}</Quiet>
          ) : null}

          {merged.length > 0 ? (
            <SectionCard
              title="Внимание"
              actions={
                merged.length > 3 || board?.attention.nextCursor ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => openView("attention")}>
                    Все поводы
                  </Button>
                ) : null
              }
            >
              <SignalsGrid
                items={merged.slice(0, 3)}
                streams={board?.streams.items}
                onOpenSignal={(sigId) => openView("signal", sigId)}
                onOpenStream={(streamId) => openView("stream", streamId)}
              />
            </SectionCard>
          ) : null}

          {(board?.streams.items.length ?? 0) > 0 ? (
            <SectionCard
              title="В работе"
              actions={
                <Button type="button" size="sm" variant="ghost" onClick={() => openView("lines")}>
                  Все линии →
                </Button>
              }
            >
              <StreamsGrid items={board!.streams.items} onOpenStream={(streamId) => openView("stream", streamId)} />
            </SectionCard>
          ) : null}

          {board ? (
            <DreamInviteBanner
              runs={board.dreams.items}
              onOpenDreams={(runId) => openView("dreams", runId)}
            />
          ) : null}

          {(board?.changes.items.length ?? 0) > 0 ? (
            <SectionCard
              title="Последние изменения"
              actions={
                board?.changes.nextCursor ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => openView("changes")}>
                    Ещё
                  </Button>
                ) : null
              }
            >
              <TimelineLines items={board!.changes.items as unknown as Dict[]} />
            </SectionCard>
          ) : null}

          {merged.length === 0 &&
          (board?.streams.items.length ?? 0) === 0 &&
          (board?.dreams.items.length ?? 0) === 0 &&
          (board?.changes.items.length ?? 0) === 0 ? (
            <EmptyState title="Новых изменений нет">
              <p className="text-sm text-muted-foreground">
                У Рин сейчас нет отложенных поводов или обновлений по рабочим линиям.
              </p>
            </EmptyState>
          ) : null}
        </div>
      )}
    </article>
  );
}
