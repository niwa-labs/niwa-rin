import {
  action, actionRef, DeniedError, OptionIdSchema, owner, record, stableJson,
  type Caller, type JournalReader,
} from "@niwa-labs/niwa/core";
import {
  initiativeApprove, initiativePreview, initiativeRestore, initiativeReview,
} from "@niwa-labs/niwa-initiative/records";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { question, RequestAnswered, requestCreate, RequestId } from "@niwa-labs/niwa/requests/records";
import { z } from "zod";

const Intent = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("initiative.review"), input: initiativeReview.input }),
  z.strictObject({ action: z.literal("initiative.approve"), input: initiativeApprove.input }),
  z.strictObject({ action: z.literal("initiative.restore"), input: initiativeRestore.input }),
]);
type Intent = z.infer<typeof Intent>;
const Confirm = OptionIdSchema.parse("confirm");

export const rinInitiativeRequest = actionRef("rin.initiative.request", {
  description: "Ask the owner once about this exact generated draft, Apps version or rollback. Grants nothing until confirmed.",
  input: Intent,
  output: z.strictObject({ request: RequestId }),
});

// Only this plugin emits the association. An agent's own request.ask, even with an identical
// question title, cannot authorize a release. Include the decision and the owner in the digest.
const Asked = record("rin.initiative.requested", z.strictObject({
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  request: RequestId,
}), { providerOnly: "rin" });

const binding = (user: string, intent: Intent) =>
  new Bun.CryptoHasher("sha256").update(stableJson({ user, intent })).digest("hex");

function asked(journal: JournalReader, digest: string) {
  const row = journal.find({ type: Asked.name, field: "binding", equals: digest })[0];
  return row && Asked.schema.parse(row.data).request;
}

export function ownerConfirmed(journal: JournalReader | undefined, user: string, action: string, input: unknown): boolean {
  const intent = Intent.safeParse({ action, input });
  if (!journal || !intent.success) return false;
  const request = asked(journal, binding(user, intent.data));
  if (!request) return false;
  const row = journal.find({ type: RequestAnswered.name, field: "id", equals: request })[0];
  if (!row || row.actor.kind !== "client" || row.actor.principal?.kind !== "owner") return false;
  const { by, answer } = RequestAnswered.schema.parse(row.data);
  return by?.kind === "owner" && "ids" in answer && answer.ids.length === 1 && answer.ids[0] === Confirm;
}

export function installGenerationConsent(
  api: PluginApi,
  user: string,
  approve: boolean,
  whoIs: (caller: Caller) => "rin" | "owner" | "other",
  serially: <T>(work: () => Promise<T>) => Promise<T>,
) {
  api.declare(Asked);
  api.action(action(rinInitiativeRequest, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(intent, ctx) {
      const caller = ctx.caller;
      if (caller.kind !== "client" || !caller.principal || whoIs(caller) === "other")
        throw new DeniedError("Only Rin and her owner can request a release decision");
      const { key } = intent.input;
      const preview = await ctx.step(initiativePreview, { key }, { as: caller.principal });
      const { generation, permissions, audience, source } = preview;
      let operation: string;
      if (intent.action === "initiative.review") {
        if (generation.phase !== "draft" || generation.digest !== intent.input.digest)
          throw new DeniedError("No matching draft");
        operation = intent.input.allow ? "Передать проверенный черновик на публикацию" : "Отклонить черновик";
      } else if (intent.action === "initiative.approve") {
        if (!approve || generation.phase !== "approval" || generation.version !== intent.input.version)
          throw new DeniedError("No matching version awaiting approval");
        operation = intent.input.allow ? "Разрешить указанной версии доступ к данным" : "Отклонить запрошенный доступ";
      } else {
        if (generation.phase !== "active" || !generation.current || !generation.previousVersion ||
          generation.version !== intent.input.version)
          throw new DeniedError("No matching active version with a predecessor");
        operation = "Восстановить предыдущую версию " + generation.previousVersion;
      }
      const pin = "digest" in intent.input ? intent.input.digest : intent.input.version;
      const digest = binding(user, intent);
      return serially(async () => {
        const journal = api.journal?.();
        if (!journal) throw new Error("Missing journal for release authorization");
        const prior = asked(journal, digest);
        if (prior) return { request: prior };
        const { id } = await ctx.step(requestCreate, {
          to: owner,
          answerPolicy: "owner-only",
          ...question("rin.initiative.confirm", {
            kind: "choice",
            title: operation + "? " + generation.id + " · " + key + " · " + pin,
            detail: [
              "Источник данных — " + source,
              "Права — " + permissions.join(", "),
              "Аудитория — " + (audience.join(", ") || "владелец"),
            ].join("\n"),
            options: [
              { id: Confirm, label: "Подтвердить", flavor: "plain" },
              { id: OptionIdSchema.parse("decline"), label: "Отказать", flavor: "plain" },
            ],
          }),
        });
        await ctx.emit(Asked, { binding: digest, request: id });
        return { request: id };
      });
    },
  }));
}
