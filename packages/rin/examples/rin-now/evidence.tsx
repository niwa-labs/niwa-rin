/** @jsxRuntime classic */
import * as React from "react";
import { host, date, type Dict } from "./shared/visibility/bridge";
import { EvidenceDisclosure } from "./shared/visibility/rows";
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
export function Lines({ items }: { items: Dict[] }) {
  return (
    <>
      {items.map((p, i) => (
        <div className="row" key={p.id || i}>
          <p>{p.text}</p>
          {p.actor && (
            <small>
              {label(p.kind)} · {label(p.actor)} · {date(p.at)}
            </small>
          )}
          <Evidence refs={p.refs} />
        </div>
      ))}
    </>
  );
}
