/** @jsxRuntime classic */
import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { date, key, pathId, code, err, type Dict } from "./shared/visibility/bridge";
import { Section } from "./shared/visibility/layout";
import { WorkList, WorkRow } from "./shared/visibility/rows";
import { DecisionList, DecisionCard } from "./shared/visibility/decisions";
import { InlineError, EmptyState, PendingReceipt } from "./shared/visibility/states";
import { Chip, Icon, Status } from "./shared/visibility/visual";
import { cleanText } from "./shared/visibility/text";
import { RawDisclosure } from "./shared/visibility/rows";
import { Evidence } from "./evidence";
import { label, plural, read } from "./host";

export function Dreams({ items }: { items: Dict[] }) {
  return (
    <Section title="Изменения памяти">
      {items.length ? (
        <WorkList>
          {items.map((r) => (
            <WorkRow
              key={r.id}
              title={
                date(r.startedAt) +
                (r.cause === "manual"
                  ? " · вручную"
                  : r.cause === "scheduled"
                    ? " · по расписанию"
                    : "")
              }
              detail={plural(r.counts.staged)}
              status={label(r.state)}
              path={"/dreams/" + pathId(r.id)}
            />
          ))}
        </WorkList>
      ) : (
        <EmptyState>Пока нет запусков сна</EmptyState>
      )}
    </Section>
  );
}
function Image({ image, title }: { image: Dict | null; title: string }) {
  const fact = image?.fact;
  return (
    <div>
      <strong>
        <Icon name={title === "Было" ? "minus" : "plus"} />
        {title}
      </strong>
      <p className="clamp">{cleanText(image?.text, 400, "Заметки не было")}</p>
      <RawDisclosure value={image?.text} caption="Полный текст" limit={110} />
      {image && (
        <small>
          {image.about === "owner" ? "Личное" : "Работа"} ·{" "}
          {image.placements
            .map(
              (x: Dict) => cleanText(x.title, 36) + (x.context ? " — " + cleanText(x.context, 48) : ""),
            )
            .join(", ") || "Без страницы"}
        </small>
      )}
      {fact && (
        <small>
          Действует с {date(fact.validFrom) || "неизвестной даты"}
          {fact.validTo ? " до " + date(fact.validTo) : ""} · {cleanText(fact.context)}
        </small>
      )}
    </div>
  );
}
function pages(o: Dict): Dict[] {
  return [...(o.before?.placements ?? []), ...(o.after?.placements ?? [])];
}
const checks: Record<string, string> = {
  coverage: "Полнота",
  preservation: "Сохранность",
  faithfulness: "Точность",
  sources: "Источники",
};
type Verb = "apply" | "reject";
type Plan = { verb: Verb; ids: string[]; rev: number; digest: string; requestKey: string };
export function Review({ data, reload, stale }: { data: Dict; reload: () => void; stale: boolean }) {
  const run: Dict = data.run,
    ops: Dict[] = data.ops;
  const [selection, choose] = useState<string[]>([]),
    [plan, confirm] = useState<Plan>(),
    [error, fail] = useState(""),
    [note, setNote] = useState("");
  const [busy, wait] = useState(false),
    [pending, track] = useState(""),
    [invalid, block] = useState(false),
    [retryId, retry] = useState("");
  const lock = useRef(false),
    snapshot = useRef(run.rev);
  const ready = ops.filter((o) => o.state === "staged");
  const selected = selection.length ? ready.filter((o) => selection.includes(o.id)) : ready;
  const missing = Array.from(new Set<string>(selected.flatMap((o) => o.dependsOn))).filter(
    (id) =>
      !selected.some((o) => o.id === id) && !ops.some((o) => o.id === id && o.state === "applied"),
  );
  const frozen = invalid || busy || !!pending || stale || run.state !== "review" || !run.digest;
  useEffect(() => {
    if (snapshot.current === run.rev) return;
    snapshot.current = run.rev;
    choose([]);
    confirm(undefined);
    block(false);
  }, [run.rev]);
  function conflict(e: any) {
    const c = code(e) + " " + err(e);
    confirm(undefined);
    if (/STALE|REVISION|устарел|изменил/i.test(c) || (e.status === 409 && !/DEPENDENCY/.test(c))) {
      choose([]);
      block(true);
      fail("Основания изменились. Выбор сброшен. Загрузите актуальную версию и проверьте её снова.");
    } else if (c.includes("DEPENDENCY")) fail("Проверьте зависимые предложения. " + err(e));
    else fail(err(e));
  }
  function finish(r: Dict) {
    if (r.state === "pending") {
      if (!r.id) throw Error("Нет номера решения");
      track(r.id);
      return;
    }
    if (r.state === "stale") {
      conflict({ code: "STALE" });
      return;
    }
    if (r.state === "applied" && !r.receipt)
      throw Error("Нет подтверждения записи. Проверьте историю.");
    if (!["rejected", "applied"].includes(r.state)) throw Error("Нет подтверждения решения.");
    setNote(
      r.state === "applied" ? "Память обновлена. Запись подтверждена." : "Предложения отклонены.",
    );
    choose([]);
    confirm(undefined);
    block(true);
    reload();
  }
  const latest = useRef(finish);
  latest.current = finish;
  useEffect(() => {
    if (!pending) return;
    let active = true,
      timer = 0;
    const poll = async () => {
      try {
        const r = await read("dream.decision", { id: pending });
        if (!active) return;
        if (r.id !== pending || r.run.id !== run.id) throw Error("Решение относится к другому набору.");
        if (r.state === "pending") {
          timer = window.setTimeout(poll, 1500);
          return;
        }
        track("");
        latest.current(r);
      } catch (e) {
        if (active) {
          track("");
          retry(pending);
          block(true);
          fail("Не удалось подтвердить решение. Сверьте результат перед продолжением. " + err(e));
        }
      }
    };
    timer = window.setTimeout(poll, 700);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending, run.id]);
  function propose(verb: Verb) {
    if (frozen || !selected.length || (verb === "apply" && (!run.canApply || missing.length))) return;
    fail("");
    setNote("");
    confirm({
      verb,
      ids: selected.map((o) => o.id),
      rev: run.rev,
      digest: run.digest,
      requestKey: key(),
    });
  }
  async function submit() {
    if (!plan || lock.current || frozen || plan.digest !== run.digest || plan.rev !== run.rev) return;
    lock.current = true;
    wait(true);
    try {
      const r = await read("dream." + plan.verb, {
        id: run.id,
        rev: plan.rev,
        digest: plan.digest,
        ops: plan.ids,
        key: plan.requestKey,
      });
      confirm(undefined);
      finish(r);
    } catch (e: any) {
      if ((!e.status || e.status >= 500) && !code(e) && !/STALE|REVISION|DEPENDENCY/.test(err(e))) {
        block(true);
        fail("Подтверждение не получено. Проверьте состояние сна.");
        confirm(undefined);
      } else conflict(e);
    } finally {
      lock.current = false;
      wait(false);
    }
  }
  const groups = new Map<string, Dict[]>();
  for (const o of ops) {
    const group =
      o.state === "staged"
        ? Array.from(new Set(pages(o).map((p) => p.title))).join(" · ") || "Без страницы"
        : ["blocked", "stale"].includes(o.state)
          ? "Недоступные предложения"
          : "История решений";
    const groupOps = groups.get(group) ?? [];
    groupOps.push(o);
    groups.set(group, groupOps);
  }
  return (
    <div data-protect={true}>
      <div className="tags">
        <Status value={label(run.state)} />
        <Chip icon="clock">{date(run.startedAt)}</Chip>
        <Chip icon="moon" color="blue">
          {plural(ready.length)}
        </Chip>
      </div>
      {run.reason && <small>{cleanText(run.reason)}</small>}
      {!ops.length && <EmptyState>Нет доступных изменений</EmptyState>}
      {[...groups]
        .sort(
          ([a], [b]) =>
            Number(a === "Недоступные предложения") - Number(b === "Недоступные предложения"),
        )
        .map(([group, items]) => (
          <Section key={group} title={group}>
            <DecisionList>
              {items.map((o) => (
                <DecisionCard
                  key={o.id}
                  target={{
                    domain: "memory-review",
                    dream: run.id,
                    rev: run.rev,
                    digest: run.digest,
                    ops: [o.id],
                  }}
                  icon={
                    ["blocked", "stale"].includes(o.state)
                      ? "lock"
                      : o.kind === "add"
                        ? "plus"
                        : o.kind === "revise"
                          ? "edit"
                          : o.kind === "supersede"
                            ? "swap"
                            : "link"
                  }
                  color={
                    ["blocked", "stale"].includes(o.state)
                      ? "gray"
                      : o.kind === "add"
                        ? "green"
                        : o.kind === "supersede"
                          ? "amber"
                          : "blue"
                  }
                  title={o.kind === "revise" ? "Уточнение" : label(o.kind)}
                  detail={o.why}
                  meta={
                    o.discoveredAt
                      ? "Обнаружено " + date(o.discoveredAt)
                      : "Время обнаружения не указано · сон от " + date(run.startedAt)
                  }
                >
                  <div className="compare">
                    <Image title="Было" image={o.before} />
                    <Image title="Станет" image={o.after} />
                  </div>
                  <Evidence refs={o.refs} />
                  <Evidence refs={o.counters} caption="Встречное свидетельство" />
                  <div className="tags">
                    {Object.entries(o.checks).map(([k, v]) => (
                      <Chip
                        key={k}
                        icon={v === "pass" ? "check" : v === "fail" ? "cross" : "question"}
                        color={v === "pass" ? "green" : v === "fail" ? "red" : "gray"}
                      >
                        {checks[k] || cleanText(k)}
                      </Chip>
                    ))}
                  </div>
                  {o.state === "staged" ? (
                    <label>
                      <input
                        type="checkbox"
                        disabled={frozen || !!plan}
                        checked={selection.includes(o.id)}
                        onChange={(e) =>
                          choose(
                            e.target.checked
                              ? [...selection, o.id]
                              : selection.filter((x) => x !== o.id),
                          )
                        }
                      />
                      Выбрать изменение {ops.indexOf(o) + 1}
                    </label>
                  ) : (
                    <p>
                      {label(o.state)} ·{" "}
                      {cleanText(o.reason) ||
                        (["blocked", "stale"].includes(o.state)
                          ? "Требуется повторная проверка"
                          : "Решение зафиксировано")}
                    </p>
                  )}
                </DecisionCard>
              ))}
            </DecisionList>
          </Section>
        ))}
      <div className="tray">
        {note && <p role="status">{note}</p>}
        <InlineError
          error={error}
          retry={
            retryId
              ? () => {
                  track(retryId);
                  retry("");
                  fail("");
                }
              : invalid
                ? reload
                : undefined
          }
        />
        {pending || busy ? (
          <PendingReceipt>Ждём подтверждения решения…</PendingReceipt>
        ) : stale ? (
          <button
            onClick={() => {
              choose([]);
              confirm(undefined);
              reload();
            }}
          >
            Перечитать версию перед решением
          </button>
        ) : (
          !!ready.length &&
          run.state === "review" && (
            <>
              {!run.canApply && <small>Запись в память недоступна.</small>}
              {!!missing.length && (
                <p>
                  Для принятия выберите также изменения{" "}
                  {missing
                    .map((id) => ops.findIndex((o) => o.id === id) + 1 || "без доступа")
                    .join(", ")}
                  .
                </p>
              )}
              {plan ? (
                <>
                  <p>
                    {plan.verb === "apply" ? "Принять" : "Отклонить"} изменения{" "}
                    {plan.ids.map((id) => ops.findIndex((o) => o.id === id) + 1).join(", ")}?
                  </p>
                  <small>
                    Страниц · {new Set(selected.flatMap(pages).map((p) => p.page)).size} · Замен ·{" "}
                    {selected.filter((o) => o.kind === "supersede" || o.kind === "revise").length} · Вне
                    выбора · {ops.length - selected.length}
                  </small>
                  <div className="actions">
                    <button className="primary" disabled={frozen} onClick={submit}>
                      Подтвердить решение
                    </button>
                    <button onClick={() => confirm(undefined)}>Назад</button>
                  </div>
                </>
              ) : (
                <div className="actions">
                  <button
                    className="primary"
                    disabled={frozen || !run.canApply || !!missing.length}
                    onClick={() => propose("apply")}
                  >
                    Принять {selection.length ? "выбранные" : "все доступные"} ({selected.length})
                  </button>
                  <button disabled={frozen} onClick={() => propose("reject")}>
                    Отклонить {selection.length ? "выбранные" : "все доступные"} ({selected.length})
                  </button>
                </div>
              )}
            </>
          )
        )}
      </div>
    </div>
  );
}
