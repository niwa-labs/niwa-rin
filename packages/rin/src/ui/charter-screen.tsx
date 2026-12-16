/**
 * `rin.charter` trusted Studio screen: charter rules (proposed/ruled/learned/retired),
 * owner corrections, self-edit proposals & installed `rin/*` modules, priority memory, and led agents.
 */

import { useState, type FormEvent } from "react";
import { useAction, type ScreenComponentProps } from "@niwa-labs/niwa/ui";
import {
  Alert,
  Badge,
  Button,
  CopyValue,
  FileRef,
  Input,
  Markdown,
  PageHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@niwa-labs/niwa/ui-kit";

import type {
  CharterStatusCounts,
  CorrectionItem,
  InstalledRinPlugin,
  RuleItem as RuleView,
  SelfEditEntry,
  SelfEditMode,
} from "../actions.ts";
import { Pager, Quiet, RinScreenNav, SectionCard } from "./components.tsx";
import { useActionQuery, useViewerSummary } from "./hooks.ts";
import { AGENT_STATUS, MODULE_STATUS, charterRows, ledAgents } from "./view.ts";

export interface RinCharterParams extends Record<string, unknown> {
  readonly tab?: "rules" | "corrections" | "self-edits" | "about";
  readonly rule?: string;
  readonly edit?: string;
}

interface CharterResponse {
  readonly rules?: RuleView[];
  readonly corrections?: CorrectionItem[];
  readonly countsByStatus: CharterStatusCounts;
  readonly correctionsCount: number;
  readonly nextCursor?: string;
}

interface SelfHistoryResponse {
  readonly mode: SelfEditMode;
  readonly edits?: SelfEditEntry[];
  readonly installed?: InstalledRinPlugin[];
  readonly nextCursor?: string;
}

function CharterRulesPane({ highlightedRule }: { readonly highlightedRule?: string }) {
  const viewer = useViewerSummary();
  const [cursors, setCursors] = useState<string[]>([]);
  const [about, setAbout] = useState("");
  const [text, setText] = useState("");
  const [formError, setFormError] = useState("");
  const cursor = cursors.at(-1);

  const active = useActionQuery<CharterResponse>(
    "rin.charter",
    { detail: "full", limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { liveTopic: "rin.charter.*", extraTopics: ["rin.corrected"] },
  );
  const proposed = useActionQuery<CharterResponse>(
    "rin.charter",
    { status: "proposed", detail: "full", limit: 20 },
    { liveTopic: "rin.charter.*", extraTopics: ["rin.corrected"] },
  );
  const retire = useAction<{ rule: string; reason?: string }, unknown>("rin.charter.retire");
  const propose = useAction<{ about: string; text: string; corrections: string[] }, unknown>(
    "rin.charter.propose",
  );

  const refetchAll = () => {
    void active.refetch(true);
    void proposed.refetch(true);
  };

  const handlePropose = async (e: FormEvent) => {
    e.preventDefault();
    setFormError("");
    const cleanAbout = about.trim().toLowerCase();
    const cleanText = text.trim();
    if (!/^[a-z][a-z0-9.-]{0,63}$/.test(cleanAbout)) {
      setFormError("Тема правила: латинские строчные буквы, цифры, '.' и '-' (например, tone или attention.ci).");
      return;
    }
    if (!cleanText) {
      setFormError("Введите формулировку правила.");
      return;
    }
    try {
      await propose.call({ about: cleanAbout, text: cleanText, corrections: [] });
      setAbout("");
      setText("");
      refetchAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const combined = [...(proposed.data?.rules ?? []), ...(active.data?.rules ?? [])];
  const rows = charterRows(combined);

  return (
    <div className="space-y-4">
      <SectionCard
        title="Правила устава"
        actions={
          active.data ? (
            <span className="text-xs text-muted-foreground">
              Поправок учтено: {active.data.correctionsCount}
            </span>
          ) : null
        }
      >
        {(active.loading && !active.data) || (proposed.loading && !proposed.data) ? (
          <Quiet>Загружаю устав…</Quiet>
        ) : active.error ? (
          <Alert>{active.error.message}</Alert>
        ) : proposed.error ? (
          <Alert>{proposed.error.message}</Alert>
        ) : rows.length === 0 && cursors.length === 0 ? (
          <Quiet>
            В уставе пока нет правил. Учтено поправок: {active.data?.correctionsCount ?? 0}.
          </Quiet>
        ) : (
          <ul className="divide-y rounded-lg border bg-card">
            {rows.map((row) => (
              <li
                key={row.rule}
                data-slot="rin-rule"
                data-status={row.status}
                className={`flex min-w-0 flex-wrap items-start gap-3 px-3 py-3 ${
                  highlightedRule === row.rule ? "bg-accent/30" : ""
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={row.status === "proposed" ? "default" : "secondary"}>
                      {row.label}
                    </Badge>
                    <Badge variant="outline">{row.about}</Badge>
                    <CopyValue value={row.rule} />
                  </div>
                  <p className="break-words text-sm">{row.text}</p>
                  <p className="text-xs text-muted-foreground">поправок: {row.corrections}</p>
                </div>
                {viewer.isOwner &&
                (row.status === "ruled" || row.status === "proposed" || row.status === "learned") ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={retire.pending}
                    onClick={async () => {
                      await retire.call({ rule: row.rule });
                      refetchAll();
                    }}
                  >
                    Снять правило
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {retire.error ? <Alert>{retire.error.message}</Alert> : null}
        <Pager
          hasPrev={cursors.length > 0}
          hasNext={active.data?.nextCursor !== undefined}
          onPrev={() => setCursors((stack) => stack.slice(0, -1))}
          onNext={() => {
            if (active.data?.nextCursor) {
              setCursors((stack) => [...stack, active.data!.nextCursor!]);
            }
          }}
        />
      </SectionCard>

      {viewer.isOwner ? (
        <details className="rounded-lg border bg-card p-4">
          <summary className="cursor-pointer text-sm font-medium">Добавить правило в устав</summary>
          <form className="mt-3 space-y-3" onSubmit={(e) => void handlePropose(e)}>
            <Input
              placeholder="Тема (например: tone, attention.ci)"
              value={about}
              onChange={(e) => setAbout(e.target.value)}
            />
            <Textarea
              placeholder="Одно предложение: как Рин должна действовать"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={2}
            />
            <Button type="submit" size="sm" disabled={propose.pending}>
              Сохранить правило
            </Button>
            {formError ? <Alert>{formError}</Alert> : null}
          </form>
        </details>
      ) : null}
    </div>
  );
}

function CorrectionsPane() {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);

  const corrections = useActionQuery<CharterResponse>(
    "rin.charter",
    { section: "corrections", detail: "full", limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    { liveTopic: "rin.corrected", extraTopics: ["rin.charter.*"] },
  );

  const items = corrections.data?.corrections ?? [];
  return (
    <SectionCard title="Поправки владельца">
      {corrections.loading && !corrections.data ? (
        <Quiet>Загружаю поправки…</Quiet>
      ) : corrections.error ? (
        <Alert>{corrections.error.message}</Alert>
      ) : items.length === 0 ? (
        <Quiet>Поправок пока нет.</Quiet>
      ) : (
        <ul className="divide-y rounded-lg border bg-card px-3">
          {items.map((item) => (
            <li key={item.correction} className="space-y-1 py-2.5">
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <Badge variant="outline">{item.about}</Badge>
                {item.rule ? <Badge variant="secondary">покрыто {item.rule}</Badge> : null}
                <span className="ml-auto">{new Date(item.at).toLocaleString("ru")}</span>
              </div>
              <p className="break-words text-sm">{item.what}</p>
            </li>
          ))}
        </ul>
      )}
      <Pager
        hasPrev={cursors.length > 0}
        hasNext={corrections.data?.nextCursor !== undefined}
        onPrev={() => setCursors((stack) => stack.slice(0, -1))}
        onNext={() => {
          if (corrections.data?.nextCursor) {
            setCursors((stack) => [...stack, corrections.data!.nextCursor!]);
          }
        }}
      />
    </SectionCard>
  );
}

function SelfEditsPane({ highlightedEdit }: { readonly highlightedEdit?: string }) {
  const [installedCursors, setInstalledCursors] = useState<string[]>([]);
  const [editCursors, setEditCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<{ readonly plugin: string; readonly hash: string } | undefined>(
    undefined,
  );
  const installedCursor = installedCursors.at(-1);
  const editCursor = editCursors.at(-1);

  const installedHistory = useActionQuery<SelfHistoryResponse>(
    "rin.self.history",
    {
      section: "installed",
      detail: "full",
      limit: 20,
      ...(installedCursor === undefined ? {} : { cursor: installedCursor }),
    },
    { liveTopic: "rin.self-edit.*", extraTopics: ["niwa.plugin.*"] },
  );
  const editsHistory = useActionQuery<SelfHistoryResponse>(
    "rin.self.history",
    {
      section: "edits",
      detail: "full",
      limit: 20,
      ...(editCursor === undefined ? {} : { cursor: editCursor }),
    },
    { liveTopic: "rin.self-edit.*", extraTopics: ["niwa.plugin.*"] },
  );
  const uninstall = useAction<{ plugin: string; hash: string }, unknown>("plugin.uninstall");

  if ((installedHistory.loading && !installedHistory.data) || (editsHistory.loading && !editsHistory.data)) {
    return <Quiet>Загружаю модули…</Quiet>;
  }
  if (installedHistory.error) return <Alert>{installedHistory.error.message}</Alert>;
  if (editsHistory.error) return <Alert>{editsHistory.error.message}</Alert>;

  const mode = editsHistory.data?.mode ?? "off";
  const installed = installedHistory.data?.installed ?? [];
  const edits = editsHistory.data?.edits ?? [];

  return (
    <div className="space-y-4">
      <SectionCard title="Модули Рин">
        <Quiet>
          {mode === "off"
            ? "Установка модулей отключена."
            : mode === "ask"
              ? "Установка требует вашего подтверждения."
              : "Рин может устанавливать модули самостоятельно."}
        </Quiet>

        {installed.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Установленные модули</h3>
            <ul className="divide-y rounded-lg border bg-card px-3 text-sm">
              {installed.map((entry) => {
                const confirming = selected?.plugin === entry.plugin && selected.hash === entry.hash;
                return (
                  <li key={entry.plugin} className="flex flex-wrap items-center gap-2 py-2.5">
                    <span className="mr-auto font-medium">
                      {entry.plugin} · {entry.version}
                    </span>
                    {confirming ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setSelected(undefined)}
                          disabled={uninstall.pending}
                        >
                          Отмена
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={uninstall.pending}
                          onClick={async () => {
                            await uninstall.call({ plugin: entry.plugin, hash: entry.hash });
                            setSelected(undefined);
                            void installedHistory.refetch(true);
                            void editsHistory.refetch(true);
                          }}
                        >
                          Подтвердить удаление
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={uninstall.pending}
                        onClick={() => setSelected({ plugin: entry.plugin, hash: entry.hash })}
                      >
                        Удалить
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <Pager
              hasPrev={installedCursors.length > 0}
              hasNext={installedHistory.data?.nextCursor !== undefined}
              onPrev={() => setInstalledCursors((stack) => stack.slice(0, -1))}
              onNext={() => {
                if (installedHistory.data?.nextCursor) {
                  setInstalledCursors((stack) => [...stack, installedHistory.data!.nextCursor!]);
                }
              }}
            />
          </div>
        ) : null}

        {uninstall.error ? <Alert>{uninstall.error.message}</Alert> : null}

        <div className="space-y-2">
          <h3 className="text-sm font-medium">История предложений</h3>
          {edits.length === 0 ? (
            <Quiet>Предложений по установке модулей пока нет.</Quiet>
          ) : (
            <ul className="space-y-2 text-sm">
              {edits.map((edit) => (
                <li
                  key={edit.edit}
                  className={`flex flex-col gap-1 rounded-lg border bg-card px-3 py-2.5 ${
                    highlightedEdit === edit.edit ? "bg-accent/30" : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{edit.plugin}</span>
                    <Badge variant={edit.status === "pending" ? "default" : "secondary"}>
                      {MODULE_STATUS[edit.status] ?? edit.status}
                    </Badge>
                    <CopyValue value={edit.edit} />
                  </div>
                  <p className="break-words text-sm">{edit.why}</p>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {edit.module ? <FileRef path={edit.module} /> : null}
                    <CopyValue value={edit.hash} label={edit.hash.slice(0, 12)} />
                  </div>
                  {edit.detail ? <p className="text-xs text-muted-foreground">{edit.detail}</p> : null}
                </li>
              ))}
            </ul>
          )}
          <Pager
            hasPrev={editCursors.length > 0}
            hasNext={editsHistory.data?.nextCursor !== undefined}
            onPrev={() => setEditCursors((stack) => stack.slice(0, -1))}
            onNext={() => {
              if (editsHistory.data?.nextCursor) {
                setEditCursors((stack) => [...stack, editsHistory.data!.nextCursor!]);
              }
            }}
          />
        </div>
      </SectionCard>
    </div>
  );
}

function AboutRinPane() {
  const top = useActionQuery<{ text: string }>("memory.top", { memory: "rin" }, { liveTopic: "memory.*" });
  const agents = useActionQuery<{ items: Array<{ name: string; status: string }> }>(
    "agent.list",
    { limit: 100 },
    { liveTopic: "agent.*" },
  );

  const led = ledAgents(agents.data?.items ?? []);
  const formattedMemory = (top.data?.text ?? "")
    .replace(/^About the owner:\n(?=- )/gm, "**О владельце**\n\n")
    .replace(/^In general:\n(?=- )/gm, "**Общее**\n\n");

  return (
    <div className="space-y-4">
      <SectionCard title="Приоритетная память">
        {top.loading && !top.data ? (
          <Quiet>Загружаю память…</Quiet>
        ) : top.error ? (
          <Alert>{top.error.message}</Alert>
        ) : formattedMemory === "" ? (
          <Quiet>В приоритетной памяти пока пусто.</Quiet>
        ) : (
          <Markdown text={formattedMemory} />
        )}
      </SectionCard>

      <SectionCard title="Агенты Рин">
        {agents.loading && !agents.data ? (
          <Quiet>Загружаю список агентов…</Quiet>
        ) : agents.error ? (
          <Alert>{agents.error.message}</Alert>
        ) : led.length === 0 ? (
          <Quiet>Других агентов пока нет.</Quiet>
        ) : (
          <ul className="flex flex-col gap-1.5 text-sm">
            {led.map((agent) => (
              <li key={agent.name} className="flex items-center gap-2">
                <span className="font-medium">{agent.name}</span>
                <Badge variant="outline">{AGENT_STATUS[agent.status] ?? agent.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

export function RinCharterScreen({ params, layout }: ScreenComponentProps<RinCharterParams>) {
  const viewer = useViewerSummary();
  const defaultTab = params.tab ?? (params.edit ? "self-edits" : "rules");

  return (
    <article className="desk-page space-y-4" data-slot="rin-charter-screen">
      <PageHeading title="Устав и модули Рин" />
      <RinScreenNav active="rin.charter" layout={layout} />

      <Tabs defaultValue={defaultTab}>
        <TabsList aria-label="Разделы устава Рин">
          <TabsTrigger value="rules">Устав</TabsTrigger>
          <TabsTrigger value="corrections">Поправки</TabsTrigger>
          {viewer.isOwner ? <TabsTrigger value="self-edits">Модули</TabsTrigger> : null}
          <TabsTrigger value="about">О Рин</TabsTrigger>
        </TabsList>
        <TabsContent value="rules" keepMounted>
          <CharterRulesPane highlightedRule={params.rule} />
        </TabsContent>
        <TabsContent value="corrections" keepMounted>
          <CorrectionsPane />
        </TabsContent>
        {viewer.isOwner ? (
          <TabsContent value="self-edits" keepMounted>
            <SelfEditsPane highlightedEdit={params.edit} />
          </TabsContent>
        ) : null}
        <TabsContent value="about" keepMounted>
          <AboutRinPane />
        </TabsContent>
      </Tabs>
    </article>
  );
}
