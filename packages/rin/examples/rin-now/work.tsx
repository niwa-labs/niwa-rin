/** @jsxRuntime classic */
import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { date, err, go, host, key, pathId, type Dict } from "./shared/visibility/bridge";
import { Section } from "./shared/visibility/layout";
import { EmptyState, InlineError } from "./shared/visibility/states";
import { WorkList, WorkRow } from "./shared/visibility/rows";
import { DecisionList, DecisionCard } from "./shared/visibility/decisions";

import { Evidence, Lines } from "./evidence";
import { label, read, list, plural, mergeAttention } from "./host";
import { Tile, Chip, Status, Project, SessionPanel, Icon, type Tone } from "./shared/visibility/visual";
import { cleanText, technical } from "./shared/visibility/text";
import { RawDisclosure } from "./shared/visibility/rows";
export function streamTitle(w: Dict) {
  const headline = [w.title, w.goal, w.delta?.text].find((x) => x && !technical(x));
  if (headline) return cleanText(headline, 115);
  return cleanText(w.goal || w.delta?.text || w.title, 115, "Линия работы");
}
const state = (w: Dict) =>
  w.disputed
    ? "Есть спор"
    : w.state === "waiting"
      ? "Ожидает"
      : w.state === "done"
        ? "Готово"
        : w.state === "archived"
          ? "Архив"
          : "В работе";
export function Streams({ items }: { items: Dict[] }) {
  return (
    <div className="tiles">
      {items.map((w) => (
        <Tile
          key={w.id}
          item={w}
          title={streamTitle(w)}
          summary={w.delta?.text || w.goal}
          status={state(w)}
          at={w.changedAt}
          path={"/w/" + pathId(w.id)}
        >
          {Number.isInteger(w.sessionCount) && <Chip icon="terminal">Сессии · {w.sessionCount}</Chip>}
          {Number.isInteger(w.openLoops) && (
            <Chip icon="question" color={w.openLoops ? "amber" : "gray"}>
              Вопросы · {w.openLoops}
            </Chip>
          )}
          {technical(w.title) && <Chip icon="code">Событие</Chip>}
        </Tile>
      ))}
    </div>
  );
}
const detector: Record<string, [string, Tone, string]> = {
  return: ["return", "green", "Условие выполнено"],
  contradiction: ["warn", "amber", "Противоречие"],
  promise: ["clock", "amber", "Обещание"],
  unverified: ["question", "amber", "Нужна проверка"],
  overlap: ["branch", "red", "Пересечение"],
};
export function Signals({ items, streams = [] }: { items: Dict[]; streams?: Dict[] }) {
  return (
    <DecisionList>
      {items.map((x) => {
        const [icon, color, caption] = detector[x.detector] || ["bell", "blue", "От Рин"];
        const stream = streams.find((w) => w.id === x.stream);
        const id = x.signalId || (x.rev ? x.id : null);
        return (
          <DecisionCard
            key={x.id}
            title={x.title || x.text}
            detail={x.why}
            icon={icon}
            color={color}
            tag={
              <>
                <Chip color={color}>{caption}</Chip>
                {(stream || x.scope || x.project) && <Project item={stream || x} />}
                <span className="stamp">{date(x.changedAt || x.at)}</span>
              </>
            }
            target={{ domain: "continuity", signal: id || x.id, rev: x.rev }}
          >
            <div className="actions">
              {id && (
                <button className="soft" onClick={() => go("/s/" + pathId(id))}>
                  <Icon name="search" />
                  Посмотреть основания
                </button>
              )}
              {x.stream && (
                <button className="link" onClick={() => go("/w/" + pathId(x.stream))}>
                  К линии <Icon name="arrow" />
                </button>
              )}
            </div>
          </DecisionCard>
        );
      })}
    </DecisionList>
  );
}
function DreamInvite({ runs }: { runs: Dict[] }) {
  const pending = runs.filter((r) => r.counts.staged > 0);
  const n = pending.reduce((sum, r) => sum + r.counts.staged, 0);
  const [stats, set] = useState<Dict>();
  useEffect(() => {
    let alive = true;
    set(undefined);
    if (!n || pending.length > 4) return;
    // Counts only. Never carry the partial diff into the review or approve it here.
    Promise.all(
      pending.map(async (r) => {
        const response = await read("dream.diff", { id: r.id, rev: r.rev, limit: 30 });
        if (response.run.rev !== r.rev || response.operations.nextCursor) throw Error();
        return response.operations.items.filter((o: Dict) => o.state === "staged");
      }),
    )
      .then((parts) => {
        const ops = parts.flat();
        if (!alive || ops.length !== n) return;
        const counts: Dict = {};
        for (const op of ops) counts[op.kind] = (counts[op.kind] || 0) + 1;
        set(counts);
      })
      .catch(() => {
        if (alive) set(undefined);
      });
    return () => {
      alive = false;
    };
  }, [runs, n]);
  if (!n) return null;
  return (
    <div className="dreamBanner surface">
      <span className="lunar">
        <Icon name="moon" size={27} />
      </span>
      <div className="grow">
        <h3>Сон · {plural(n)} к ревью</h3>
        <div className="tags">
          {stats ? (
            Object.entries({
              add: "Новые",
              revise: "Уточнения",
              supersede: "Замены",
              link: "Связи",
              unlink: "Снятие связей",
            })
              .filter(([k]) => stats[k])
              .map(([k, t]) => (
                <Chip
                  key={k}
                  icon={
                    k === "add" ? "plus" : k === "revise" ? "edit" : k === "supersede" ? "swap" : "link"
                  }
                  color={k === "add" ? "green" : "blue"}
                >
                  {t} · {stats[k]}
                </Chip>
              ))
          ) : (
            <small>Проверьте изменения перед записью в память</small>
          )}
        </div>
      </div>
      <button
        className="soft"
        onClick={() => go(pending.length === 1 ? "/dreams/" + pathId(pending[0].id) : "/dreams")}
      >
        Открыть ревью <Icon name="arrow" />
      </button>
    </div>
  );
}
export function Now({ data }: { data: Dict }) {
  const { personal, board: b } = data;
  const merged = mergeAttention(b?.attention.items ?? [], personal?.items);
  return (
    <>
      {personal?.brief && <p className="brief clamp">{cleanText(personal.brief)}</p>}
      {!b && <small>{cleanText(data.reason) || "Общая доска недоступна"}</small>}
      {b && b.health.status !== "ok" && (
        <small>{cleanText(b.health.reason) || "Часть истории ещё обрабатывается"}</small>
      )}
      {!!merged.length && (
        <Section
          title="Внимание"
          aside={
            (merged.length > 3 || b?.attention.nextCursor) && (
              <button className="link" onClick={() => go("/attention")}>
                Все поводы
              </button>
            )
          }
        >
          <Signals items={merged.slice(0, 3)} streams={b?.streams.items} />
        </Section>
      )}
      {!!b?.streams.items.length && (
        <Section
          title="В работе"
          aside={
            <button className="link" onClick={() => go("/lines")}>
              Все линии <Icon name="arrow" />
            </button>
          }
        >
          <Streams items={b.streams.items} />
        </Section>
      )}
      {b && <DreamInvite runs={b.dreams.items} />}
      {!!b?.changes.items.length && (
        <Section
          title="Последние изменения"
          icon="history"
          aside={
            b.changes.nextCursor && (
              <button className="link" onClick={() => go("/changes")}>
                Ещё
              </button>
            )
          }
        >
          <Lines items={b.changes.items} />
        </Section>
      )}
      {!b?.dreams.items.length &&
        !merged.length &&
        !b?.streams.items.length &&
        !b?.changes.items.length && <EmptyState>Новых изменений нет</EmptyState>}
    </>
  );
}
function Atoms({ item: t }: { item: Dict }) {
  const atoms: Dict[] = t.condition?.all || t.condition?.any || [];
  return (
    <div className="tags">
      {atoms.map((a, i) => {
        const v =
          t.atomResults?.[i]?.truth ??
          a.truth ??
          (atoms.length === 1 ||
          (t.condition.all && t.truth === "true") ||
          (t.condition.any && t.truth === "false")
            ? t.truth
            : "unknown");
        const yes = v === true || v === "true",
          no = v === false || v === "false";
        return (
          <Chip
            key={i}
            color={yes ? "green" : no ? "red" : "amber"}
            icon={yes ? "check" : no ? "cross" : "clock"}
          >
            {cleanText(a.label || a.key || a.criterion || a.ref || date(a.at) || a.kind, 32)} ·{" "}
            {yes ? "выполнено" : no ? "нет" : "ждём"}
          </Chip>
        );
      })}
    </div>
  );
}
function Trigger({ item: t, reload }: { item: Dict; reload: () => void }) {
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function act() {
    wait(true);
    fail("");
    try {
      const confirm = t.state === "matched";
      await read(confirm ? "trigger.confirm" : "trigger.arm", {
        id: t.id,
        rev: t.rev,
        key: key(),
        ...(confirm ? { matchRefs: t.matchRefs } : {}),
      });
      reload();
    } catch (e) {
      fail(err(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="surface panel">
      <div className="bar">
        <strong className="clamp">{cleanText(t.intent)}</strong>
        <Status value={label(t.state)} />
      </div>
      <p className="clamp">{cleanText(t.why)}</p>
      <Atoms item={t} />
      {t.expiresAt && <small>До {date(t.expiresAt)}</small>}
      <Evidence refs={t.refs} />
      <Evidence refs={t.matchRefs} caption="Совпадение" />
      {(t.state === "candidate" || (t.state === "matched" && t.needsConfirmation)) && (
        <button disabled={busy} onClick={act}>
          {t.state === "candidate" ? "Следить" : "Подтвердить совпадение"}
        </button>
      )}
      <InlineError error={error} />
    </div>
  );
}
export function Stream({ data: w, reload }: { data: Dict; reload: () => void }) {
  const goal = cleanText(w.goal),
    delta = cleanText(w.delta?.text);
  const title = streamTitle(w);
  const [capCount, moreCaps] = useState(6);
  const [seatCount, moreSeats] = useState(6);
  const understanding = w.understanding.filter(
    (v: Dict) => ![goal, delta, title].includes(cleanText(v.text)),
  );
  return (
    <div className="board">
      <div>
        <div className="surface panel lead">
          <div className="bar">
            <Project item={w} />
            <Status value={state(w)} />
          </div>
          {goal && goal !== title && <p className="clamp">{goal}</p>}
          {delta && delta !== goal && delta !== title && <p className="detail clamp">{delta}</p>}
          <RawDisclosure value={w.goal} caption="Исходная цель" />
          {w.title !== w.goal && <RawDisclosure value={w.title} caption="Исходный заголовок" />}
          {!!understanding.length && (
            <>
              <h3>
                <Icon name="spark" />
                Текущее понимание
              </h3>
              <ul className="insights">
                {understanding.map((p: Dict, i: number) => (
                  <li key={i}>
                    <span className="clamp">{cleanText(p.text)}</span>
                    <Evidence refs={p.refs} />
                    <RawDisclosure value={p.text} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {w.changedAt && <small>Обновлено {date(w.changedAt)}</small>}
        </div>
        {w.decisions.length + w.rejections.length > 0 && (
          <Section title="Решения и альтернативы">
            <div className="stack">
              {[...w.decisions.map((x: Dict) => ({ ...x, positive: true })), ...w.rejections].map(
                (x, i) => (
                  <div className="surface panel choice" key={x.id || i}>
                    <Chip color={x.positive ? "green" : "red"} icon={x.positive ? "check" : "cross"}>
                      {x.positive ? "Принято" : "Отклонено"}
                    </Chip>
                    <strong className="clamp">{cleanText(x.text)}</strong>
                    {x.reason && <p className="detail">{cleanText(x.reason)}</p>}
                    <Evidence refs={x.refs} />
                    <RawDisclosure value={x.text} />
                  </div>
                ),
              )}
            </div>
          </Section>
        )}
        {!!(w.loops.length + w.triggers.length) && (
          <Section title="Когда вернуться">
            <div className="stack">
              {w.triggers.map((t: Dict) => (
                <Trigger key={t.id} item={t} reload={reload} />
              ))}
              {w.loops.map((x: Dict, i: number) => (
                <div className="surface panel" key={x.id || i}>
                  <Chip color="amber" icon="question">
                    Открытый вопрос
                  </Chip>
                  <p className="clamp">{cleanText(x.text)}</p>
                  <Evidence refs={x.refs} />
                </div>
              ))}
            </div>
          </Section>
        )}
        {!!w.capsules.length && (
          <Section title="Капсулы">
            <div className="surface timeline">
              {w.capsules.slice(0, capCount).map((c: Dict) => (
                <button key={c.id} className="moment" onClick={() => go("/c/" + pathId(c.id))}>
                  <span className="marker blue">
                    <Icon name="capsule" />
                  </span>
                  <span className="tags">
                    <span className="stamp">{date(c.at)}</span>
                    <Chip color="blue">{c.path}</Chip>
                  </span>
                  <strong className="clamp">{cleanText(c.headline)}</strong>
                  <span className="detail one">
                    {cleanText(
                      c.summary?.text || c.summary || c.handoff?.state?.text || label(c.quality),
                    )}
                  </span>
                </button>
              ))}
            </div>
            {w.capsules.length > capCount && (
              <button className="link more" onClick={() => moreCaps((n) => n + 10)}>
                Ещё капсулы
              </button>
            )}
          </Section>
        )}
        {!!w.changes.length && (
          <Section title="Хронология">
            <Lines items={w.changes} />
          </Section>
        )}
      </div>
      <aside>
        <Section title="Сессии">
          <div className="surface panel">
            {w.sessions.length ? (
              w.sessions
                .slice(0, seatCount)
                .map((s: Dict) => (
                  <SessionPanel
                    key={s.id}
                    item={s}
                    session={s.openSession}
                    enabled={s.canMessage && !!s.messageTarget}
                  />
                ))
            ) : (
              <small>Нет доступных сессий</small>
            )}
            {w.sessions.length > seatCount && (
              <button className="link more" onClick={() => moreSeats((n) => n + 10)}>
                Ещё сессии
              </button>
            )}
          </div>
        </Section>
        {(() => {
          const externalLinks = (w.links || []).filter(
            (x: Dict) => x.kind !== "point" && x.kind !== "session",
          );
          if (!externalLinks.length) return null;
          return (
            <Section title="Связанное" icon="link">
              <div className="surface panel refs">
                {externalLinks.map((x: Dict) => {
                  const content = (
                    <Chip
                      icon={
                        x.kind === "commitment"
                          ? "clock"
                          : x.kind === "task"
                            ? "decision"
                            : x.kind === "artifact"
                              ? "file"
                              : "link"
                      }
                    >
                      {cleanText(x.label, 50)}
                    </Chip>
                  );
                  return x.kind === "stream" || (x.kind === "run" && host) ? (
                    <button
                      key={x.kind + x.ref}
                      className="link"
                      onClick={() =>
                        x.kind === "run" ? host?.ui.openRun(x.ref) : go("/w/" + pathId(x.ref))
                      }
                    >
                      {content}
                    </button>
                  ) : (
                    <span key={x.kind + x.ref}>{content}</span>
                  );
                })}
              </div>
            </Section>
          );
        })()}
      </aside>
    </div>
  );
}
export function Capsule({ data: c }: { data: Dict }) {
  const s = c.classification;
  return (
    <>
      {Object.entries({
        goal: "Цель",
        state: "Состояние",
        verified: "Проверено",
        limits: "Ограничения",
        remaining: "Осталось проверить",
        next: "Следующий шаг",
      }).map(([k, title]) => {
        const line = c.handoff[k],
          items = Array.isArray(line) ? line : line ? [line] : [];
        return (
          items.length > 0 && (
            <Section key={k} title={title}>
              <Lines items={items} />
            </Section>
          )
        );
      })}
      <Section title="Ход работы">
        <Lines items={c.points} />
      </Section>
      <Section title="Происхождение">
        <p>
          {cleanText(s.label)} · {cleanText(s.harness)} · {label(s.origin)} · {label(s.kind)}
        </p>
        <small>
          {date(c.at)} · записи [{c.lo}, {c.hi}) · {label(c.path)} · {label(c.quality)}
        </small>
        {s.openSession && host && (
          <button className="link" onClick={() => host?.ui.openSession(s.openSession)}>
            К сессии
          </button>
        )}
      </Section>
    </>
  );
}
function tomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export function Signal({ data: s, reload }: { data: Dict; reload: () => void }) {
  const [until, change] = useState(tomorrow),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [note, set] = useState("");
  const lock = useRef(false);
  async function act(kind: "close" | "snooze") {
    if (lock.current) return;
    const ms = +new Date(until);
    if (kind === "snooze" && !(ms > Date.now())) {
      fail("Укажите время в будущем.");
      return;
    }
    lock.current = true;
    wait(true);
    fail("");
    try {
      await read("signal." + kind, {
        id: s.id,
        rev: s.rev,
        key: key(),
        ...(kind === "snooze" ? { until: ms } : {}),
      });
      set(kind === "close" ? "Карточка закрыта" : "Отложено до " + date(ms));
      reload();
    } catch (e) {
      fail(err(e));
    } finally {
      wait(false);
      lock.current = false;
    }
  }
  const [icon, color, caption] = detector[s.detector] || ["bell", "blue", "От Рин"];
  return (
    <div className="board">
      <div>
        <DecisionCard
          title="Почему сейчас"
          detail={s.why}
          color={color}
          icon={icon}
          target={{ domain: "continuity", signal: s.id, rev: s.rev }}
          tag={
            <>
              <Chip color={color}>{caption}</Chip>
              <Project item={s.stream} />
              <span className="stamp">{date(s.changedAt)}</span>
            </>
          }
        >
          <RawDisclosure value={s.why} caption="Полное обоснование" limit={100} />
          <div className="tags">
            <Evidence refs={s.refs} />
          </div>
        </DecisionCard>
        <Section title="Контекст" icon="branch">
          <WorkRow title={s.stream.title} detail={s.stream.goal} path={"/w/" + pathId(s.stream.id)} />
          {s.trigger && <Trigger item={s.trigger} reload={reload} />}
        </Section>
      </div>
      <aside className="surface panel">
        {note ? (
          <p role="status">{note}</p>
        ) : (
          ["visible", "snoozed"].includes(s.state) && (
            <Section title="Напоминание" icon="clock">
              <details>
                <summary>Отложить</summary>
                <label>
                  До{" "}
                  <input type="datetime-local" value={until} onChange={(e) => change(e.target.value)} />
                </label>
                <small>
                  {Intl.DateTimeFormat().resolvedOptions().timeZone} · {date(+new Date(until))}
                </small>
                <div className="actions">
                  <button className="link" onClick={() => change(tomorrow())}>
                    Завтра утром
                  </button>
                  <button disabled={busy} onClick={() => act("snooze")}>
                    Отложить до выбранного времени
                  </button>
                </div>
              </details>
              <small>
                {s.trigger
                  ? "Закрытие завершит одноразовое ожидание."
                  : "Закрытие уберёт этот повод. Исходные факты сохранятся."}
              </small>
              <button className="link" disabled={busy} onClick={() => act("close")}>
                Закрыть
              </button>
              <InlineError error={error} />
            </Section>
          )
        )}
      </aside>
    </div>
  );
}
export function History({ data, onlyLines }: { data: Dict; onlyLines: boolean }) {
  const [q, set] = useState(""),
    [ended, toggle] = useState(false),
    [rows, show] = useState<Dict[]>(),
    [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    const t = setTimeout(() => {
      fail("");
      list("workstream.list", { q: q.trim() || undefined, ...(!ended ? { current: true } : {}) }).then(
        (x) => {
          if (active) show(x);
        },
        (e) => {
          if (active) {
            show(undefined);
            fail(err(e));
          }
        },
      );
    }, 250);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [q, ended, data]);
  const cfg = data.settings?.config;
  return (
    <>
      {!onlyLines && !!data.recent.items?.length && (
        <Section
          title="Последние события"
          icon="history"
          aside={
            data.recent.nextCursor && (
              <button className="link" onClick={() => go("/changes")}>
                Вся история
              </button>
            )
          }
        >
          <Lines items={data.recent.items} />
        </Section>
      )}
      <Section title="Линии работы">
        <input
          type="search"
          placeholder="Найти линию работы"
          aria-label="Поиск по линиям"
          value={q}
          onChange={(e) => set(e.target.value)}
        />
        <label>
          <input type="checkbox" checked={ended} onChange={(e) => toggle(e.target.checked)} />
          Показывать завершённые
        </label>
        <InlineError error={error} />
        {rows && (rows.length ? <Streams items={rows} /> : <EmptyState>Ничего не найдено</EmptyState>)}
      </Section>
      {!onlyLines && (
        <Section title="Состояние наблюдения">
          <div className="surface panel stack">
            <InlineError error={data.settings.error || data.jobs.error || data.recent.error} />
            {cfg && (
              <div className="tags">
                <Status
                  value={cfg.enabled ? "Наблюдение включено" : "Наблюдение выключено"}
                  color={cfg.enabled ? "green" : "gray"}
                />
                <Chip icon="clock">Пауза · {cfg.global.afterMs / 1000} с</Chip>
              </div>
            )}
            {data.jobs.items?.map((j: Dict) => (
              <WorkRow
                key={j.id}
                title={label(j.state)}
                detail={j.reason || label(j.path)}
                meta={date(j.updatedAt)}
                path={j.capsule ? "/c/" + pathId(j.capsule) : undefined}
              />
            ))}
          </div>
        </Section>
      )}
    </>
  );
}
