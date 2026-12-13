/** @jsxRuntime classic */
import * as React from "react";
import { useEffect } from "react";
import "./preview";
import { go, preview, useRoute, useSnapshot } from "./shared/visibility/bridge";
import { PageFrame } from "./shared/visibility/layout";
import { load } from "./host";
import { Now, Stream, Signal, Signals, History, Capsule } from "./work";
import { Lines } from "./evidence";
import { Review, Dreams } from "./dreams";
const titles: Record<string, string> = {
  "": "Сейчас",
  w: "Линия работы",
  c: "Капсула",
  s: "Сигнал",
  dreams: "Сон",
  history: "История",
  changes: "Изменения",
  attention: "Внимание",
};
function Screen({ page, id }: { page: string; id: string }) {
  const snap = useSnapshot(() => load(page, id), ["continuity.view.changed", "rin.now.changed"]);
  const d = snap.data;
  const title = d?.title || d?.headline || titles[page] || titles[""];
  return (
    <PageFrame
      title={title}
      wide={page === "dreams" && !!id}
      back={page ? "/" : undefined}
      snapshot={snap}
      nav={
        !page ? (
          <button className="link" onClick={() => go("/history")}>
            История
          </button>
        ) : page === "history" ? (
          <button className="link" onClick={() => go("/dreams")}>
            История сна
          </button>
        ) : undefined
      }
    >
      {d &&
        (page === "w" ? (
          <Stream data={d} reload={snap.reload} />
        ) : page === "s" ? (
          <Signal data={d} reload={snap.reload} />
        ) : page === "c" ? (
          <Capsule data={d} />
        ) : page === "dreams" ? (
          id ? (
            <Review data={d} reload={snap.reload} stale={snap.stale || !!snap.error} />
          ) : (
            <Dreams items={d.items} />
          )
        ) : page === "history" ? (
          <History data={d} />
        ) : page === "attention" ? (
          <Signals items={d.items} />
        ) : page === "changes" ? (
          <Lines items={d.items} />
        ) : (
          <Now data={d} />
        ))}
    </PageFrame>
  );
}
export default function App() {
  const { page, id, path } = useRoute();
  const demo = !page && !location.hash && preview;
  useEffect(() => {
    if (!Object.hasOwn(titles, page)) go("/");
  }, [page]);
  return (
    <Screen
      key={path}
      page={demo === "dream-review" ? "dreams" : demo === "editing" ? "w" : page}
      id={demo === "dream-review" ? "night" : demo === "editing" ? "w0" : id}
    />
  );
}
