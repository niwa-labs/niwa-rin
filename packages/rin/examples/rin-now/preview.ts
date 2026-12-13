import { fixtures, preview, type Dict } from "./shared/visibility/bridge";
import {
  sampleWork,
  sampleTime as at,
  sampleSession,
  sampleProject,
  sampleQuestion,
  previewSession,
} from "./shared/visibility/fixtures";
if (preview) {
  const empty = preview === "empty",
    page = (items: any[]) => ({ items, nextCursor: null, at: 1 });
  const refs = ["e1"],
    line = { text: sampleWork[0][1], refs };
  const streams = sampleWork.map(([title, text], i) => ({
    id: "w" + i,
    title,
    scope: ["niwa-labs", "Atlas", "niwa-labs", "Relay"][i],
    sessionCount: [3, 2, 4, 1][i],
    openLoops: [1, 2, 0, 0][i],
    goal: i === 0 ? "Сохранить результат поиска и позицию чтения при перезапуске приложения." : text,
    delta: { text, refs },
    state: i === 1 ? "waiting" : "active",
    changedAt: at - i * 60000,
  }));
  const signal = {
    id: "signal",
    rev: 1,
    stream: "w1",
    title: "Версии формата экспорта расходятся",
    why: "Два клиента по-прежнему читают прежний формат. В плане выпуска уже указан новый.",
    refs: ["e1", "e2"],
    state: "visible",
    changedAt: at,
    detector: "contradiction",
  };
  const capsule = {
    id: "cap",
    at,
    lo: 1,
    hi: 15,
    headline: "Проверка восстановления",
    summary: "После перезапуска вернулись запрос и выбранное сообщение.",
    path: "observer",
    quality: "verified",
    classification: { label: sampleProject, harness: "Codex", origin: "external", kind: "human" },
    handoff: { goal: line, verified: [line] },
    points: [{ ...line, actor: "tool", at, kind: "evidence" }],
  };
  const image = (text: string) => ({
    text,
    placements: [{ page: "search", title: "Поиск по истории" }],
    fact: { validFrom: at, context: "Приложение" },
  });
  const ops: Dict[] = [
    "При изменении поиска проверять, что запрос и позиция чтения сохраняются после перезапуска.",
    "Сохранять ссылку на исходное сообщение вместе с результатом поиска.",
    "Проверять восстановление на копии рабочего журнала.",
    "Проверка пройдена на всех версиях.",
  ].map((text, i) => ({
    id: "op" + i,
    discoveredAt: at - 36000000,
    kind: i === 2 ? "supersede" : i ? "add" : "revise",
    state: i === 3 ? "blocked" : "staged",
    after: image(text),
    before:
      i === 2
        ? image("Проверять на пустой базе.")
        : i
          ? null
          : image("Проверять только в работающей сессии."),
    refs,
    counters: [],
    dependsOn: [],
    checks: {
      sources: i === 3 ? "fail" : "pass",
      coverage: "pass",
      preservation: "pass",
      faithfulness: "pass",
    },
    reason: i === 3 ? "Не хватает свидетельств" : null,
    why: [
      "Старая проверка пропускала потерю позиции чтения.",
      "При повторном поиске важно сразу перейти к оригиналу.",
      "Пустая база не воспроизводит ошибку миграции.",
      "Данные получены только для одной версии.",
    ][i],
  }));
  const run = {
    id: "night",
    startedAt: at - 36000000,
    rev: 1,
    digest: "preview",
    canApply: true,
    state: "review",
    counts: { staged: 3 },
  };
  const source = {
    id: "src",
    label: "Восстановление позиции чтения",
    harness: "Codex",
    openSession: sampleSession,
    messageTarget: "demo",
    canMessage: true,
    lastMeaningfulAt: at,
  };
  const history = [
    { kind: "decision", at, text: "Для восстановления поиска выбран идентификатор сообщения.", refs },
    { kind: "evidence", at: at - 1200000, text: "Миграция журнала прошла на тестовой копии.", refs },
    {
      kind: "condition",
      at: at - 2400000,
      text: "Для экспорта нужна проверка прежнего формата.",
      refs,
    },
  ];
  const trigger = {
    id: "t",
    rev: 1,
    intent: "Вернуться к проверке после миграции",
    state: "candidate",
    why: "Нужен успешный прогон на прежнем формате журнала.",
    condition: {
      all: [
        { label: "Миграция", truth: "true" },
        { label: "Старая версия", truth: "unknown" },
      ],
    },
  };
  fixtures((action, input) => {
    switch (action) {
      case "continuity.overview":
        return { health: { status: "ok" } };
      case "rin.now":
        return {
          availability: "ready",
          personal: { items: [] },
          board: {
            health: { status: "ok" },
            attention: page(empty || signal.state !== "visible" ? [] : [signal]),
            streams: page(empty ? [] : streams),
            changes: page(empty ? [] : history),
            dreams: page(empty ? [] : [run]),
          },
        };
      case "continuity.signal.get":
        return signal;
      case "continuity.signal.close":
        signal.state = "closed";
        return signal;
      case "continuity.signal.snooze":
        signal.state = "snoozed";
        return signal;
      case "continuity.evidence.get":
        return {
          actor: "owner",
          at,
          status: "available",
          quote:
            input.id === "e1"
              ? "Сначала проверим совместимость."
              : "Важно сохранить работу прежних клиентов.",
        };
      case "continuity.workstream.get":
        return {
          ...streams.find((w) => w.id === input.id),
          understanding: [
            { text: "История доступна сразу после запуска, без повторной индексации." },
            { text: "Осталось проверить восстановление на старой версии журнала." },
          ],
          decisions: page([
            {
              text: "Привязать позицию к идентификатору сообщения. Он сохраняется при сортировке.",
              refs,
            },
          ]),
          loops: page([{ text: "Что показать, если исходное сообщение удалено?", refs }]),
          rejections: page([
            {
              text: "Хранить номер строки не подходит. При добавлении новых записей позиция смещается.",
              refs: ["e2"],
            },
          ]),
          links: page([
            { kind: "task", ref: "t", label: "Тест восстановления" },
            { kind: "artifact", ref: "a", label: "Результаты проверки" },
            { kind: "page", ref: "p", label: "Память поиска" },
          ]),
          sessions: page([
            source,
            {
              ...source,
              id: "s2",
              label: "Ревью изменений",
              harness: "Claude",
              canMessage: false,
              lastMeaningfulAt: at - 1000000,
            },
            {
              ...source,
              id: "s3",
              label: "Сравнение журналов",
              harness: "agy",
              canMessage: false,
              lastMeaningfulAt: at - 3600000,
            },
          ]),
        };
      case "continuity.workstream.list":
        return page(
          empty
            ? []
            : streams.filter((w) => !input.q || w.title.toLowerCase().includes(input.q.toLowerCase())),
        );
      case "continuity.trigger.list":
        return page([trigger]);
      case "continuity.trigger.arm":
        trigger.state = "armed";
        return trigger;
      case "continuity.capsule.list":
        return page([
          capsule,
          {
            ...capsule,
            id: "c2",
            path: "warm",
            at: at - 3600000,
            headline: "Стабильный идентификатор",
            summary: "Сравнили три способа сохранения позиции.",
          },
        ]);
      case "continuity.capsule.get":
        return capsule;
      case "continuity.changes.list":
        return page(empty ? [] : history);
      case "continuity.dream.list":
        return page(empty ? [] : [run]);
      case "continuity.dream.status":
        return { ...run };
      case "continuity.dream.diff":
        return { run: { ...run }, operations: page(ops) };
      case "continuity.dream.apply":
      case "continuity.dream.reject": {
        const state = action.endsWith("apply") ? "applied" : "rejected";
        ops.forEach((o) => {
          if (input.ops.includes(o.id)) o.state = state;
        });
        run.counts.staged -= input.ops.length;
        run.rev++;
        return { state, receipt: "demo" };
      }
      case "continuity.distill.list":
        return page([]);
      case "continuity.distill.config":
        return { config: { enabled: true, global: { afterMs: 240000 } } };
      default:
        return previewSession(action);
    }
  });
}
