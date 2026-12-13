import { cleanText } from "./shared/visibility/text";
import { all, call, code, denied, err, type Dict } from "./shared/visibility/bridge";
export const read = (name: string, args: Dict = {}) => call("continuity." + name, args);
export const list = (name: string, args: Dict = {}, first?: Dict) =>
  all("continuity." + name, args, "items", first);
export function mergeAttention(signals: Dict[], personal: Dict[] = []) {
  const merged = [...signals];
  for (const p of personal)
    if (!merged.some((x) => (x.signalId || x.id) === (p.signalId || p.id))) merged.push(p);
  return merged;
}
async function now() {
  let response: Dict;
  try {
    response = await call("rin.now", { limit: 6 });
  } catch (e: any) {
    if (
      denied(e) ||
      !(
        e.status === 404 ||
        ["NOT_FOUND", "UNAVAILABLE", "UNKNOWN_ACTION"].includes(code(e)) ||
        /unknown action|not registered|нет такого действия|action not found|недоступн/i.test(err(e))
      )
    )
      throw e;
    response = { board: await read("overview", { limit: 6 }) };
  }
  const board = response.board;
  if (!board) return response;
  if (board.dreams.nextCursor)
    board.dreams.items = await list("dream.list", { reviewOnly: true, limit: 6 }, board.dreams);
  return response;
}
export async function load(page: string, id: string): Promise<Dict> {
  if (!page) return now();
  const [data, observation] = await Promise.all([
    loadDetail(page, id),
    read("overview", { limit: 1 })
      .then((b) => b.health?.status)
      .catch(() => "limited"),
  ]);
  return { ...data, observation };
}
async function loadDetail(page: string, id: string): Promise<Dict> {
  switch (page) {
    case "w": {
      const w = await read("workstream.get", { id });
      const [decisions, rejections, loops, links, sessions, triggers, capsules, changes] =
        await Promise.all([
          ...["decision", "rejection", "loop"].map((kind) =>
            list("workstream.points", { id, kind }, w[kind + "s"]),
          ),
          list("workstream.links", { id }, w.links),
          list("workstream.sessions", { id }, w.sessions),
          list("trigger.list", { stream: id }),
          list("capsule.list", { stream: id }),
          list("changes.list", { stream: id, since: 0 }),
        ]);
      return { ...w, decisions, rejections, loops, links, sessions, triggers, capsules, changes };
    }
    case "s": {
      const signal = await read("signal.get", { id });
      const [stream, trigger] = await Promise.all([
        read("workstream.get", { id: signal.stream }),
        signal.trigger ? read("trigger.get", { id: signal.trigger }) : null,
      ]);
      return { ...signal, stream, trigger };
    }
    case "c":
      return read("capsule.get", { id });
    case "attention": {
      const d = await now(),
        items: Dict[] = d.board ? await list("signal.list", { state: "visible" }) : [];
      return { items: mergeAttention(items, d.personal?.items) };
    }
    case "changes":
      return { items: await list("changes.list", { since: 0 }) };
    case "dreams": {
      if (!id) return { items: await list("dream.list") };
      const run = await read("dream.status", { id });
      if (!run.digest) return { run, ops: [] };
      const ops: Dict[] = [],
        seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const diff = await read("dream.diff", { id, rev: run.rev, limit: 20, cursor });
        if (diff.run.id !== run.id || diff.run.rev !== run.rev || diff.run.digest !== run.digest)
          throw Error("Версия изменилась. Перечитайте предложения.");
        for (const op of diff.operations.items) {
          if (seen.has(op.id)) throw Error("Повтор операции");
          seen.add(op.id);
          ops.push(op);
        }
        const prev = cursor;
        cursor = diff.operations.nextCursor;
        if (cursor && (!diff.operations.items.length || prev === cursor || ops.length > 30))
          throw Error("Не удалось получить все страницы");
      } while (cursor);
      if (ops.filter((o) => o.state === "staged").length !== run.counts.staged)
        throw Error("Получен неполный набор. Обновите предложения.");
      return { run, ops };
    }
    case "lines":
      return {};
    case "history": {
      const [jobs, settings, recent] = await Promise.all(
        [
          read("distill.list", { limit: 10 }),
          read("distill.config"),
          read("changes.list", { since: 0, limit: 5 }),
        ].map((p) =>
          p.catch((e) => {
            if (denied(e)) throw e;
            return { error: err(e) };
          }),
        ),
      );
      return { jobs, settings, recent };
    }
    default:
      return now();
  }
}
export const labels: Record<string, string> = {
  memory: "Память",
  status: "Статус",
  active: "В работе",
  waiting: "Ожидает",
  done: "Завершено",
  archived: "Архив",
  provisional: "Предварительно",
  candidate: "Предложено",
  armed: "Следим",
  matched: "Есть совпадение",
  fired: "Условие выполнено",
  resolved: "Закрыто",
  cancelled: "Отменено",
  expired: "Истекло",
  owner: "Владелец",
  assistant: "Ассистент",
  tool: "Инструмент",
  system: "Система",
  external: "Внешний источник",
  unknown: "Неизвестно",
  intent: "Цель",
  decision: "Решение",
  action: "Действие",
  rejection: "Отказ",
  discovery: "Наблюдение",
  evidence: "Подтверждение",
  loop: "Открытый вопрос",
  condition: "Условие",
  correction: "Уточнение",
  limited: "Частичный охват",
  verified: "Источники проверены",
  withdrawn: "Отозвано",
  observer: "Отдельное чтение",
  warm: "Тёплый кэш",
  receipt: "Результат шага",
  scheduled: "Запланировано",
  leased: "В очереди",
  reading: "Чтение",
  verifying: "Проверка",
  failed: "Ошибка",
  skipped: "Пропущено",
  superseded: "Заменено",
  light: "Сбор эпизодов",
  rem: "Сопоставление",
  deep: "Проверка",
  review: "На рассмотрении",
  complete: "Завершено",
  applying: "Применение",
  queued: "В очереди",
  staged: "Предложено",
  blocked: "Заблокировано",
  stale: "Устарело",
  applied: "Принято",
  rejected: "Отклонено",
  add: "Новая заметка",
  revise: "Исправление",
  supersede: "Замена",
  link: "На страницу",
  unlink: "Убрать со страницы",
  human: "Человек",
  subagent: "Дочерний агент",
  agent: "Агент",
  ephemeral: "Временный процесс",
  workflow: "Рабочий процесс",
  managed: "Под управлением Niwa",
};
export const label = (s: string) => (Object.hasOwn(labels, s) ? labels[s] : cleanText(s, 28));
export const plural = (n: number) =>
  n +
  " " +
  (n % 10 === 1 && n % 100 !== 11
    ? "предложение"
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
      ? "предложения"
      : "предложений");
