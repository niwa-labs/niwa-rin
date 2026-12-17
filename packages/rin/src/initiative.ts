import {
  allowed, initiative, sessionGenerator, sessionObserver,
  type InitiativeOptions, type Duty, type Observer, type GenerationOptions,
} from "@niwa-labs/niwa-initiative";
import type { JournalReader } from "@niwa-labs/niwa/core";
import { plugin, type CallerBinding } from "@niwa-labs/niwa/plugin";
import {
  callRemoteDuty, validateRemoteDutyTools, type RemoteDutyCall, type RemoteDutyTools,
} from "./remote-mcp.ts";
import { CaseTracked, CaseClosed } from "./case-records.ts";
import { CommitmentMade } from "@niwa-labs/niwa-commitments/records";
import { RIN_AGENT } from "./character.ts";
import { ownerConfirmed } from "./generation-consent.ts";
import {
  authorizedDevelopment, developmentSources, isDevelopmentKey, isDevelopmentSource, type DevelopmentTracking,
} from "./development.ts";

export interface PersonalInitiative extends Pick<
  InitiativeOptions,
  "sources" | "rules" | "verify" | "inspect" | "modules" | "observer"
> {
  /** Stable private identity, never taken from an action input. */
  owner: string;
  /** Follow only authorized runs of the host's built-in dev/start. No inbox or transcript access. */
  development?: DevelopmentTracking;
  /** Personal drafts and releases always belong to the owner. */
  generation?: Omit<GenerationOptions, "audience">;
  /** Exact local allowlist. Only a fixed summary and opaque case IDs enter the projection. */
  caseReview?: { subject: string; enabled: () => boolean };
  remote?: {
    call: RemoteDutyCall;
    tools: RemoteDutyTools;
    /** Recheck the owner's explicit assignment, including destination and exact terms. */
    authorized: (duty: Duty) => boolean;
    intervalMs?: number;
  };
}

export interface FullPersonalInitiativeOptions extends Omit<PersonalInitiative, "modules" | "observer" | "development" | "generation"> {
  development: DevelopmentTracking;
  /** A restricted host session adapter with no model tools. */
  session: Parameters<typeof sessionObserver>[0];
  /** Optional narrower evidence policy and budget for the shared observer. */
  observation?: Partial<Omit<Observer, "analyze">>;
  /** Private host services and exact assignment policy. The model never gets these capabilities. */
  generation?: Omit<GenerationOptions, "generate" | "audience">;
}

/** Enable the personal loop with an actual isolated structured-output model. */
export function fullPersonalInitiative(options: FullPersonalInitiativeOptions): PersonalInitiative {
  const { session, observation, generation, ...personal } = options;
  if (!session?.harness?.trim() || !session.cwd?.trim() || typeof session.call !== "function")
    throw new TypeError("Personal initiative requires a configured observer session");
  if (typeof personal.development?.authorize !== "function")
    throw new TypeError("Personal initiative requires a development authorization policy");
  if (generation && (typeof generation.authorize !== "function" || typeof generation.apps !== "function"))
    throw new TypeError("Personal generation requires an authorization policy and Apps service");
  return {
    ...personal,
    modules: { duty: true, attention: true, observation: true, reflection: true },
    generation: generation && { ...generation, generate: sessionGenerator(session) },
    observer: {
      ...observation,
      analyze: sessionObserver(session),
      authorize: observation?.authorize ?? ((_, source) =>
        isDevelopmentSource(source) ||
        (!!personal.caseReview && (source === CaseTracked.name || source === CommitmentMade.name))),
    },
  };
}

export function personalInitiative(bind: CallerBinding, options: PersonalInitiative) {
  if (!options.owner?.trim() || options.owner.length > 128) throw new Error("Personal initiative requires an owner");
  if (options.caseReview && !options.caseReview.subject?.trim()) throw new Error("Case review requires an explicit subject");
  if (options.development && typeof options.development.authorize !== "function")
    throw new TypeError("Personal initiative requires a development authorization policy");
  if (options.remote) validateRemoteDutyTools(options.remote.tools);
  // The reader belongs to this installation. A reused composition must never share a journal
  // or a cache of trusted runs between hosts, including during handover and replay.
  return plugin("initiative", (api) => {
    configuredInitiative(bind, options, () => api.journal?.()).setup(api);
  });
}

function configuredInitiative(bind: CallerBinding, options: PersonalInitiative, journal: () => JournalReader | undefined) {
  const { remote, owner, sources, caseReview, rules, observer, development, generation, ...policy } = options;
  const remoteTools = remote && validateRemoteDutyTools(remote.tools);
  const scope = { namespace: "rin", user: owner };
  const local: NonNullable<InitiativeOptions["sources"]>[number][] = [];
  const configured = [...(rules ?? [])];
  if (caseReview) {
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
  const scopedObserver: Observer | undefined = observer && {
    ...observer,
    authorize: (s, source, topic) =>
      s.namespace === scope.namespace && s.user === owner &&
      (development && isDevelopmentSource(source)
        ? authorizedDevelopment(journal(), development, topic)
        : !local.some((entry) => entry.type === source) || caseReview?.enabled() === true) &&
      observer.authorize(s, source, topic),
  };
  const runs = development ? developmentSources(scope, development, journal, (source, topic) =>
    !!scopedObserver && allowed(scopedObserver, scope, { source, topic })) : [];
  return initiative({
    ...policy,
    generation: generation && {
      ...generation,
      audience: () => ["owner"],
      authorize: (s, request) =>
        s.namespace === scope.namespace && s.user === owner && generation.authorize(s, request),
    },
    observer: scopedObserver,
    authorizeDuty: (s, key, op) => s.namespace === scope.namespace && s.user === owner &&
      (!isDevelopmentKey(key) || ((op === "read" || op === "signal") && authorizedDevelopment(journal(), development, key))),
    rules: configured,
    sources: [...local, ...runs, ...(sources ?? [])].map((source) => ({
      type: source.type,
      map(row) {
        const signal = source.map(row);
        if (signal && !runs.includes(source)) {
          const key = "duty" in signal ? signal.duty.key : "check" in signal ? signal.check.key : undefined;
          if (key && isDevelopmentKey(key)) return;
        }
        return signal?.namespace === scope.namespace && signal.user === owner ? signal : undefined;
      },
    })),
    resolve(caller, action, input) {
      const who = bind(caller);
      if (["initiative.review", "initiative.approve", "initiative.restore"].includes(action)) {
        if (!generation || caller.kind !== "client" || !caller.principal) return;
        if (who?.kind === "owner" && caller.principal.kind === "owner") return scope;
        if (who?.kind === "agent" && who.id === RIN_AGENT && ownerConfirmed(journal(), owner, action, input))
          return scope;
        return;
      }
      if (who?.kind === "owner") return scope;
      if (
        who?.kind === "agent" &&
        who.id === RIN_AGENT &&
        ["initiative.view", "initiative.get", "initiative.delegate", "initiative.refresh",
          "initiative.generate", "initiative.generation", "initiative.preview", "initiative.report", "initiative.dataset"].includes(action)
      )
        return scope;
      return undefined;
    },
    handoff: remote && {
      intervalMs: remote.intervalMs,
      authorize: (s, d) => s.namespace === "rin" && s.user === owner && remote.authorized(d),
      call: (_, op, d, signal) => callRemoteDuty(remote.call, remoteTools!, op, d, signal),
    },
  });
}
