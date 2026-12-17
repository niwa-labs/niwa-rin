import { expect, test } from "bun:test";
import { requestAnswer, requestOpen } from "@niwa-labs/niwa/requests/records";
import { eventually } from "@niwa-labs/niwa/testing";
import {
  initiativeApprove, initiativeGenerate, initiativeGeneration, initiativePreview, initiativeReport, initiativeRestore, initiativeReview,
} from "@niwa-labs/niwa-initiative/records";
import { rinInitiativeRequest } from "../src/index.ts";
import { generationWorld, job } from "./generation-fixture.ts";

test("Rin can prepare a private draft, but only an exact owner answer can authorize her decision", async () => {
  const { owner, assistant, stranger, calls, control, host, hands, close, setAuthorized } = await generationWorld();
  try {
    expect(hands).toContain("rin.initiative.request");
    expect(hands).toContain("initiative.approve");
    expect(hands).not.toContain("app.approve");
    expect(hands).not.toContain("app.publish");
    expect(hands).not.toContain("request.answer");
    await expect(stranger.call(initiativeGenerate, job)).rejects.toThrow();
    await expect(assistant.call(initiativeGenerate, { ...job, expected: "Other data" })).rejects.toThrow();
    await assistant.call(initiativeGenerate, job);
    await eventually(async () => (await assistant.call(initiativeGeneration, { key: job.key })).phase === "draft", 15000);
    const draft = await assistant.call(initiativePreview, { key: job.key });
    expect(draft.audience).toEqual(["owner"]);
    expect(draft.rows).toBe(1);
    expect(JSON.stringify(draft)).not.toContain("PRIVATE ROW");
    expect(control.asked[0]).not.toContain("PRIVATE ROW");
    expect(calls).toEqual(["session.start", "session.ask", "session.end"]);
    const input = { key: job.key, digest: draft.generation.digest!, allow: false };
    const intent = { action: "initiative.review", input } as const;
    await expect(assistant.call(initiativeReview, input)).rejects.toThrow();
    await expect(stranger.call(rinInitiativeRequest, intent)).rejects.toThrow();
    await expect(assistant.call(rinInitiativeRequest, {
      ...intent, input: { ...input, digest: "0".repeat(64) },
    })).rejects.toThrow();
    const { request } = await assistant.call(rinInitiativeRequest, intent);
    expect(await assistant.call(rinInitiativeRequest, intent)).toEqual({ request });
    const open = (await owner.call(requestOpen, { to: { kind: "owner" }, includeInput: true })).requests;
    expect(open).toHaveLength(1);
    expect(open[0]?.answerPolicy).toBe("owner-only");
    expect(open[0]?.title).toContain(input.digest);
    expect(open[0]?.input?.detail).toContain("initiative.dataset");
    await expect(assistant.call(requestAnswer, { id: request, answer: { ids: ["confirm"] } })).rejects.toThrow();
    await expect(assistant.call(initiativeReview, input)).rejects.toThrow();
    await owner.call(requestAnswer, { id: request, answer: { ids: ["confirm"] } });
    await expect(assistant.call(initiativeReview, { ...input, allow: true })).rejects.toThrow();
    await expect(assistant.call(initiativeReview, { ...input, digest: "0".repeat(64) })).rejects.toThrow();
    await expect(assistant.call(initiativeApprove, { key: job.key, version: input.digest, allow: false })).rejects.toThrow();
    await expect(assistant.call(initiativeRestore, { key: job.key, version: input.digest })).rejects.toThrow();
    await expect(stranger.call(initiativeReview, input)).rejects.toThrow();
    setAuthorized(false);
    await expect(assistant.call(initiativeReview, input)).rejects.toThrow();
    setAuthorized(true);
    expect((await assistant.call(initiativeReview, input)).phase).toBe("declined");
    expect(calls).toHaveLength(3);
    expect((await host.records.read()).filter((r) => r.type === "rin.initiative.requested")).toHaveLength(1);
  } finally {
    await close();
  }
}, 45000);

test("Rin reads an owner-authorized live draft report without publishing or changing permissions", async () => {
  const { assistant, stranger, calls, control, host, close, setAuthorized } = await generationWorld();
  try {
    const key = "summary";
    await assistant.call(initiativeGenerate, { ...job, key, kind: "report" });
    await eventually(async () => (await assistant.call(initiativeGeneration, { key })).phase === "draft", 15000);
    const { digest } = await assistant.call(initiativeGeneration, { key });
    const input = { key, digest: digest! };
    expect(await assistant.call(initiativeReport, input)).toEqual({ rows: [{ status: "PRIVATE ROW" }], truncated: false });
    await expect(stranger.call(initiativeReport, input)).rejects.toThrow();
    await expect(assistant.call(initiativeReport, { key, digest: "0".repeat(64) })).rejects.toThrow();
    setAuthorized(false);
    await expect(assistant.call(initiativeReport, input)).rejects.toThrow();
    expect(control.asked[0]).not.toContain("PRIVATE ROW");
    expect(calls).toEqual(["session.start", "session.ask", "session.end"]);
    expect((await host.records.read()).filter((r) =>
      ["initiative.attention", "rin.occasion.opened", "agent.turn.queued"].includes(r.type))).toHaveLength(0);
  } finally {
    await close();
  }
}, 45000);
