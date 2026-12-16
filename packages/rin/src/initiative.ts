import { initiative, type InitiativeOptions, type Duty } from "@niwa-labs/niwa-initiative";
import type { CallerBinding } from "@niwa-labs/niwa/plugin";
import { callAstra, type AstraCall } from "./astra-mcp.ts";
import { CaseTracked, CaseClosed } from "./case-records.ts";
import { CommitmentMade } from "@niwa-labs/niwa-commitments/records";
import { RIN_AGENT } from "./character.ts";

export interface PersonalInitiative extends Pick<
  InitiativeOptions,
  "sources" | "rules" | "verify" | "inspect" | "modules" | "observer"
> {
  /** Stable private identity, never taken from an action input. */
  owner: string;
  /** Exact local allowlist. Only a fixed summary and opaque case IDs enter the projection. */
  caseReview?: { subject: string; enabled: () => boolean };
  astra?: {
    call: AstraCall;
    /** Recheck the owner's explicit assignment, including destination and exact terms. */
    authorized: (duty: Duty) => boolean;
    intervalMs?: number;
  };
}

export function personalInitiative(bind: CallerBinding, options: PersonalInitiative) {
  const { astra, owner, sources, caseReview, rules, observer, ...policy } = options;
  if (!owner.trim() || owner.length > 128) throw new Error("Personal initiative requires an owner");
  const scope = { namespace: "rin", user: owner };
  const local: NonNullable<InitiativeOptions["sources"]>[number][] = [];
  const configured = [...(rules ?? [])];
  if (caseReview) {
    if (!caseReview.subject.trim()) throw new Error("Case review requires an explicit subject");
    const rule = "case-review:" + new Bun.CryptoHasher("sha256").update(caseReview.subject).digest("hex");
    const title = "Фиксировать закрытие повторяющихся дел";
    configured.push({ key: rule, title, authorize: () => caseReview.enabled() });
    local.push(
      {
        type: CaseTracked.name,
        map(row) {
          const event = CaseTracked.schema.parse(row.data);
          if (!caseReview.enabled() || event.by.kind !== "owner" || event.subject !== caseReview.subject) return;
          return {
            ...scope,
            rule,
            fact: { topic: rule, request: true, evidence: "Открыто дело " + event.case },
            duty: { key: "closure:" + event.case, subject: title, expected: "Запись о закрытии " + event.case },
          };
        },
      },
      {
        type: CommitmentMade.name,
        map(row) {
          const event = CommitmentMade.schema.parse(row.data);
          if (
            !caseReview.enabled() ||
            event.by.kind !== "owner" ||
            event.to !== RIN_AGENT ||
            event.text !== caseReview.subject
          )
            return;
          return { ...scope, fact: { topic: rule, evidence: "Есть связанное обещание " + event.id } };
        },
      },
      {
        type: CaseClosed.name,
        map(row) {
          const event = CaseClosed.schema.parse(row.data);
          if (!caseReview.enabled()) return;
          return {
            ...scope,
            onlyIfPresent: true,
            check: { key: "closure:" + event.case, status: "done", receipt: String(row.id) },
          };
        },
      },
    );
  }
  return initiative({
    ...policy,
    observer: observer && {
      ...observer,
      authorize: (s, source, topic) =>
        s.namespace === scope.namespace &&
        s.user === owner &&
        (!local.some((entry) => entry.type === source) || caseReview?.enabled() === true) &&
        observer.authorize(s, source, topic),
    },
    rules: configured,
    sources: [...local, ...(sources ?? [])].map((source) => ({
      type: source.type,
      map(row) {
        const signal = source.map(row);
        return signal?.namespace === scope.namespace && signal.user === owner ? signal : undefined;
      },
    })),
    resolve(caller, action) {
      const who = bind(caller);
      if (who?.kind === "owner") return scope;
      if (
        who?.kind === "agent" &&
        who.id === RIN_AGENT &&
        ["initiative.view", "initiative.get", "initiative.delegate", "initiative.refresh"].includes(action)
      )
        return scope;
      return undefined;
    },
    handoff: astra && {
      intervalMs: astra.intervalMs,
      authorize: (s, d) => s.namespace === "rin" && s.user === owner && astra.authorized(d),
      call: (_, op, d, signal) => callAstra(astra.call, op === "get" ? "astra_duty_get" : "astra_duty_submit", d, signal),
    },
  });
}
