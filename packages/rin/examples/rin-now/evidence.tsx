/** @jsxRuntime classic */
import * as React from "react";
import { host, date, type Dict } from "./shared/visibility/bridge";
import { Icon, type Tone } from "./shared/visibility/visual";
import { cleanText } from "./shared/visibility/text";
import { RawDisclosure, EvidenceDisclosure } from "./shared/visibility/rows";
import { read, label } from "./host";
export function Evidence({ refs = [], caption = "Источник" }: { refs?: string[]; caption?: string }) {
  return (
    <>
      {refs.map((id, i) => (
        <EvidenceDisclosure
          key={id}
          label={caption + (refs.length > 1 ? " " + (i + 1) : "")}
          load={async () => {
            const q = await read("evidence.get", { id });
            if (q.status !== "available" || !q.quote)
              return <small>Цитата недоступна или источник изменился.</small>;
            return (
              <blockquote>
                {q.quote}
                <small>
                  {label(q.actor)} · {date(q.at)}
                </small>
                {q.openSession && host && (
                  <button className="link" onClick={() => host?.ui.openSession(q.openSession)}>
                    К сессии
                  </button>
                )}
              </blockquote>
            );
          }}
        />
      ))}
    </>
  );
}
const styles: Record<string, [string, Tone]> = {
  decision: ["check", "green"],
  evidence: ["file", "blue"],
  rejection: ["cross", "red"],
  loop: ["question", "amber"],
  condition: ["return", "amber"],
  memory: ["moon", "blue"],
  action: ["terminal", "blue"],
  correction: ["edit", "amber"],
};
export function Lines({ items }: { items: Dict[] }) {
  const [limit, more] = React.useState(8);
  return (
    <>
      <div className="surface timeline">
        {items.slice(0, limit).map((p, i) => {
          const [icon, color] = styles[p.kind] || ["pulse", "blue"];
          return (
            <div key={p.id || i} className="moment">
              <span className={"marker " + color}>
                <Icon name={icon} />
              </span>
              <small>{[label(p.kind), label(p.actor), date(p.at)].filter(Boolean).join(" · ")}</small>
              <span className="clamp">{cleanText(p.text)}</span>
              <div className="tags">
                <Evidence refs={p.refs} />
                <RawDisclosure value={p.text} />
              </div>
            </div>
          );
        })}
      </div>
      {items.length > limit && (
        <button className="link more" onClick={() => more((n) => n + 15)}>
          Показать ещё
        </button>
      )}
    </>
  );
}
