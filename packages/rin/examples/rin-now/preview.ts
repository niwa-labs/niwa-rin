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
    goal: text,
    delta: { text, refs },
    state: i === 1 ? "waiting" : "active",
    changedAt: at - i * 60000,
  }));
  const signal = {
    id: "signal",
    rev: 1,
    stream: "w1",
    title: sampleQuestion,
    why: sampleWork[1][1],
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
    "Использовать проверку после перезапуска.",
    "Сохранять ссылку на результат.",
    "Проверка пройдена на всех версиях.",
  ].map((text, i) => ({
    id: "op" + i,
    kind: i ? "add" : "revise",
    state: i === 2 ? "blocked" : "staged",
    after: image(text),
    before: i ? null : image("Проверять только в работающей сессии."),
    refs,
    counters: [],
    dependsOn: [],
    checks: { sources: "pass", coverage: "pass" },
    reason: i === 2 ? "Не хватает свидетельств" : null,
    why: "Восстановление влияет на доступность недавних сообщений.",
  }));
  const run = {
    id: "night",
    startedAt: at - 36000000,
    rev: 1,
    digest: "preview",
    canApply: true,
    state: "review",
    counts: { staged: 2 },
  };
  const source = {
    id: "src",
    label: sampleProject,
    harness: "Codex",
    openSession: sampleSession,
    messageTarget: "demo",
    canMessage: true,
    lastMeaningfulAt: at,
  };
  fixtures((action, input) => {
    switch (action) {
      case "rin.now":
        return {
          availability: "ready",
          personal: { items: [] },
          board: {
            health: { status: "ok" },
            attention: page(empty || signal.state !== "visible" ? [] : [signal]),
            streams: page(empty ? [] : streams),
            changes: page(empty ? [] : [line]),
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
          understanding: [line],
          decisions: page([line]),
          loops: page([]),
          rejections: page([]),
          links: page([]),
          sessions: page([source]),
        };
      case "continuity.workstream.list":
        return page(
          empty
            ? []
            : streams.filter((w) => !input.q || w.title.toLowerCase().includes(input.q.toLowerCase())),
        );
      case "continuity.trigger.list":
        return page([]);
      case "continuity.capsule.list":
        return page([capsule]);
      case "continuity.capsule.get":
        return capsule;
      case "continuity.changes.list":
        return page([line]);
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
