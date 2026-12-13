/** @jsxRuntime classic */
import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { date, err, go, host, key, pathId, type Dict } from "./shared/visibility/bridge";
import { Section } from "./shared/visibility/layout";
import { EmptyState, InlineError } from "./shared/visibility/states";
import { WorkList, WorkRow } from "./shared/visibility/rows";
import { DecisionList, DecisionCard } from "./shared/visibility/decisions";
import { SessionMessage } from "./shared/visibility/session-message";
import { Evidence, Lines } from "./evidence";
import { label, read, list, plural, mergeAttention } from "./host";
export function Streams({ items }: { items: Dict[] }) {
  return (
    <WorkList>
      {items.map((w) => (
        <WorkRow
          key={w.id}
          title={w.title}
          detail={w.delta?.text || w.goal}
          status={w.disputed ? "Есть расхождение" : label(w.state)}
          meta={date(w.changedAt)}
          path={"/w/" + pathId(w.id)}
        />
      ))}
    </WorkList>
  );
}
export function Signals({ items }: { items: Dict[] }) {
  return (
    <DecisionList>
      {items.map((x) =>
        x.rev ? (
          <DecisionCard
            key={x.id}
            title={x.title}
            detail={x.why}
            meta={date(x.changedAt)}
            target={{ domain: "continuity", signal: x.id, rev: x.rev }}
          >
            <button className="link" onClick={() => go("/s/" + pathId(x.id))}>
              Посмотреть основания
            </button>
          </DecisionCard>
        ) : (
          <WorkRow
            key={x.id}
            title={x.text}
            meta={date(x.at)}
            path={x.signalId ? "/s/" + pathId(x.signalId) : undefined}
          />
        ),
      )}
    </DecisionList>
  );
}
export function Now({ data }: { data: Dict }) {
  const { personal, board: b } = data;
  const merged = mergeAttention(b?.attention.items ?? [], personal?.items);
  const n = b?.dreams.items.reduce((a: number, r: Dict) => a + r.counts.staged, 0) || 0;
  return (
    <>
      {personal?.brief && <p>{personal.brief}</p>}
      {!b && <small>{data.reason || "Общая доска недоступна"}</small>}
      {b && b.health.status !== "ok" && (
        <small>{b.health.reason || "Часть истории ещё обрабатывается"}</small>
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
          <Signals items={merged.slice(0, 3)} />
        </Section>
      )}
      {!!b?.streams.items.length && (
        <Section
          title="В работе"
          aside={
            b.streams.nextCursor && (
              <button className="link" onClick={() => go("/history")}>
                Все линии
              </button>
            )
          }
        >
          <Streams items={b.streams.items} />
        </Section>
      )}
      {!!b?.changes.items.length && (
        <Section
          title="Изменения"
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
      {n > 0 && (
        <WorkRow title={"Сон · " + plural(n)} detail="Проверить изменения памяти" path="/dreams" />
      )}
      {!n && !merged.length && !b?.streams.items.length && !b?.changes.items.length && (
        <EmptyState>Новых изменений нет</EmptyState>
      )}
    </>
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
    <div className="row">
      <strong>{t.intent}</strong>
      <p>{t.why}</p>
      <small>
        {label(t.state)} {t.expiresAt && " · до " + date(t.expiresAt)}
      </small>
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
  return (
    <>
      <p>{w.goal}</p>
      <small>
        {label(w.state)} · {date(w.changedAt)}
      </small>
      {(
        [
          ["Текущее понимание", w.understanding],
          ["Что изменилось", w.delta ? [w.delta] : []],
          ["Принятые решения", w.decisions],
          ["Отвергнутые варианты", w.rejections],
          ["Открытые вопросы", w.loops],
        ] as [string, Dict[]][]
      ).map(
        ([name, items]) =>
          items.length > 0 && (
            <Section key={name} title={name}>
              <Lines items={items} />
            </Section>
          ),
      )}
      {!!w.triggers.length && (
        <Section title="Когда вернуться">
          {w.triggers.map((t: Dict) => (
            <Trigger key={t.id} item={t} reload={reload} />
          ))}
        </Section>
      )}
      {!!w.capsules.length && (
        <Section title="Капсулы">
          <WorkList>
            {w.capsules.map((c: Dict) => (
              <WorkRow
                key={c.id}
                title={c.headline}
                path={"/c/" + pathId(c.id)}
                meta={date(c.at)}
                status={label(c.quality)}
              />
            ))}
          </WorkList>
        </Section>
      )}
      {!!w.changes.length && (
        <Section title="Хронология">
          <Lines items={w.changes} />
        </Section>
      )}
      {!!w.links.length && (
        <Section title="Связанные материалы">
          {w.links.map((x: Dict) => (
            <WorkRow
              key={x.kind + x.ref}
              title={x.label}
              path={x.kind === "stream" ? "/w/" + pathId(x.ref) : undefined}
            />
          ))}
        </Section>
      )}
      {!!w.sessions.length && (
        <Section title="Сессии">
          {w.sessions.map((s: Dict) => (
            <WorkRow key={s.id} title={s.label} meta={s.harness + " · " + date(s.lastMeaningfulAt)}>
              {s.openSession && host && (
                <button className="link" onClick={() => host?.ui.openSession(s.openSession)}>
                  Открыть сессию
                </button>
              )}
              {s.canMessage && s.openSession && s.messageTarget && (
                <SessionMessage
                  key={s.messageTarget}
                  label={s.label + " · " + s.harness}
                  expected={s.messageTarget}
                  session={s.openSession}
                />
              )}
            </WorkRow>
          ))}
        </Section>
      )}
    </>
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
          {s.label} · {s.harness} · {label(s.origin)} · {label(s.kind)}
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
  return (
    <>
      <Section title="Почему сейчас">
        <p>{s.why}</p>
        <Evidence refs={s.refs} />
      </Section>
      <Section title="Контекст">
        <WorkRow title={s.stream.title} detail={s.stream.goal} path={"/w/" + pathId(s.stream.id)} />
        {s.trigger && <Trigger item={s.trigger} reload={reload} />}
      </Section>
      {note ? (
        <p role="status">{note}</p>
      ) : (
        ["visible", "snoozed"].includes(s.state) && (
          <Section title="Карточка">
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
    </>
  );
}
export function History({ data }: { data: Dict }) {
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
  const cfg = data.settings.config;
  return (
    <>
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
      <Section title="Состояние наблюдения">
        <InlineError error={data.settings.error || data.jobs.error} />
        {cfg && (
          <small>
            {cfg.enabled ? "Автоматическое наблюдение включено" : "Наблюдение выключено"} · пауза по
            умолчанию {cfg.global.afterMs / 1000} с
          </small>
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
      </Section>
    </>
  );
}
