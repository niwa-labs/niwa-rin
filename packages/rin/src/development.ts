import { recordTypeName, type JournalReader, type Principal, type StoredRecord } from "@niwa-labs/niwa/core";
import { RunFinished, RunId, RunRequested, WorkflowRegistered } from "@niwa-labs/niwa/workflow/records";
import type { Check, InitiativeOptions, Scope } from "@niwa-labs/niwa-initiative";
import { z } from "zod";

/** Explicit, revocable trust in the person or session asking for a dev/start run. */
export interface DevelopmentTracking {
  authorize(principal: Principal, run: string): boolean;
  /** Optionally require the executor's reference to exist in a separate trusted receipt store. */
  verify?(result: { run: string; receipt: string; evidence: readonly string[]; record: string }): boolean;
}

const prefix = "dev:run-";
export const isDevelopmentKey = (key: string) => key.startsWith(prefix);
export const isDevelopmentSource = (name: string) => name === RunRequested.name || name === RunFinished.name;
const accepted = recordTypeName("dev.accepted");
// Only an explicitly provided short public label is copied into the private duty.
// The workflow's default label may contain a request excerpt and is never used.
const SafeLabel = z.object({ task: z.object({ title: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/) }) });
const Reference = z.object({ ref: z.string().min(1).max(160).regex(/^[^/]+$/) });
const Admission = Reference.extend({ builtin: z.object({ id: z.string(), version: z.string() }) });

// Only the workflow module can issue RunRequested. Validate its immutable registration at
// that sequence as well: neither a file, an argument nor a display label names a built-in.
export function authorizedDevelopment(
  journal: JournalReader | undefined,
  policy: DevelopmentTracking | undefined,
  key: string,
): boolean {
  if (!journal || !policy || !isDevelopmentKey(key)) return false;
  const run = RunId.safeParse(key.slice("dev:".length));
  if (!run.success) return false;
  const requests = journal.find({ type: RunRequested.name, field: "run", equals: run.data });
  if (requests.length !== 1) return false;
  const request = requests[0];
  if (!request || request.actor.kind !== "client" || !request.actor.principal || request.actor.issuedBy !== "workflow")
    return false;
  const asked = RunRequested.schema.parse(request.data);
  if (!asked.workflow || !asked.version || asked.hash !== asked.version || asked.parent || asked.installation ||
    asked.resumedFrom || asked.continuedFrom) return false;
  // Calling workflow.start directly with the right built-in and even an existing ref
  // must not impersonate dev.start. Only its admitted operation owns this request.
  const reference = Reference.safeParse(asked.args);
  if (!reference.success || request.id !== "dev/" + reference.data.ref + "/start/emit/1") return false;
  const admissions = journal.find({ type: accepted, field: "ref", equals: reference.data.ref });
  const admission = admissions[0];
  if (admissions.length !== 1 || !admission || admission.seq >= request.seq || admission.actor.issuedBy !== "dev" ||
    admission.actor.kind !== "client" || admission.actor.principal?.kind !== request.actor.principal.kind ||
    admission.actor.principal.id !== request.actor.principal.id) return false;
  const { builtin: pin } = Admission.parse(admission.data);
  if (pin.id !== asked.workflow || pin.version !== asked.version) return false;
  const registered = journal.find({ type: WorkflowRegistered.name, field: "workflow", equals: asked.workflow });
  const builtin = registered.some((entry) => {
    if (entry.seq >= request.seq || entry.actor.kind !== "handler" || entry.actor.handler !== "workflow/builtins") return false;
    const declaration = WorkflowRegistered.schema.parse(entry.data);
    return declaration.version === asked.version && declaration.contract === asked.contract &&
      declaration.builtin?.plugin === "dev" && declaration.builtin.name === "start";
  });
  return builtin && policy.authorize(request.actor.principal, run.data) === true;
}

const Delivery = z.object({
  status: z.enum(["done", "blocked", "failed"]),
  receipt: z.string().trim().min(1).max(1024).optional(),
  evidence: z.array(z.string()).optional(),
});

function resultCheck(row: StoredRecord, policy: DevelopmentTracking): Check {
  const { run, outcome } = RunFinished.schema.parse(row.data);
  const key = "dev:" + run;
  if (outcome.status === "cancelled" || outcome.status === "superseded") return { key, status: "cancelled" };
  if (outcome.status === "failed") return { key, status: "attention" };
  const result = Delivery.safeParse(outcome.result);
  if (!result.success) return { key, status: "unknown" };
  if (result.data.status !== "done") return { key, status: "attention" };
  const { receipt, evidence = [] } = result.data;
  if (!receipt) return { key, status: "unknown" };
  if (policy.verify) {
    try {
      if (policy.verify({ run, receipt, evidence, record: row.id }) !== true) return { key, status: "unknown" };
    } catch {
      console.error("rin: could not verify the development receipt for " + run + ". Check the proof store.");
      return { key, status: "unknown" };
    }
  }
  // Keep the actual proof and its immutable provenance. No narrative, cwd, arguments or session text.
  return { key, status: "done", receipt: receipt + " · " + row.id };
}

export function developmentSources(
  scope: Scope,
  policy: DevelopmentTracking,
  journal: () => JournalReader | undefined,
  observe: (source: string, topic: string) => boolean,
): NonNullable<InitiativeOptions["sources"]> {
  return [
    {
      type: RunRequested.name,
      map(row) {
        const { run, args } = RunRequested.schema.parse(row.data);
        const key = "dev:" + run;
        if (!authorizedDevelopment(journal(), policy, key)) return;
        return {
          ...scope,
          duty: { key, subject: SafeLabel.safeParse(args).data?.task.title ?? "Разработка · " + run, expected: "Проверить результат запуска " + run + " и подтверждение выполнения." },
          ...(observe(row.type, key) && {
            fact: { topic: key, request: true, evidence: "Запрошена разработка " + run },
          }),
        };
      },
    },
    {
      type: RunFinished.name,
      map(row) {
        const { run } = RunFinished.schema.parse(row.data);
        const key = "dev:" + run;
        if (!authorizedDevelopment(journal(), policy, key)) return;
        const check = resultCheck(row, policy);
        return {
          ...scope,
          check,
          onlyIfPresent: true,
          ...(observe(row.type, key) && {
            fact: { topic: key, resolved: true, evidence: "Завершён запуск разработки " + run },
          }),
        };
      },
    },
  ];
}
