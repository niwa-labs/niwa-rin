/** Cross-repository acceptance. The host composition supplies a fresh apps() plugin with its default policy. */
import assert from "node:assert/strict";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { requestAnswer } from "@niwa-labs/niwa/requests/records";
import { eventually } from "@niwa-labs/niwa/testing";
import {
  initiativeApprove, initiativeDataset, initiativeGenerate, initiativeGeneration, initiativeRestore, initiativeReview,
  type Generation, type GenerationRequest,
} from "@niwa-labs/niwa-initiative/records";
import { rinInitiativeRequest } from "../src/index.ts";
import { generationWorld, job, plan } from "./generation-fixture.ts";

export async function acceptPersonalGeneration(apps: Plugin) {
  const { owner, assistant, stranger, calls, control, close, setAuthorized } = await generationWorld(apps);
  const phase = async (key: string, target: Generation["phase"]) => {
    let item: Generation | undefined;
    await eventually(async () => {
      item = await assistant.call(initiativeGeneration, { key });
      if (item.phase === "blocked") throw new Error(item.reason);
      return item.phase === target;
    }, 20_000);
    return item!;
  };
  const publish = async (request: GenerationRequest) => {
    const { key } = request;
    await assistant.call(initiativeGenerate, request);
    const draft = await phase(key, "draft");
    const input = { key, digest: draft.digest!, allow: true };
    await assert.rejects(assistant.call(initiativeReview, input));
    const ask = await assistant.call(rinInitiativeRequest, { action: "initiative.review", input });
    await owner.call(requestAnswer, { id: ask.request, answer: { ids: ["confirm"] } });
    await assistant.call(initiativeReview, input);
    return draft;
  };
  try {
    const draft = await publish(job);
    const pending = await phase(job.key, "approval");
    const data = { id: pending.id, digest: draft.digest! };
    await assert.rejects(owner.call(initiativeDataset, data));
    await assert.rejects(assistant.call(initiativeDataset, data));
    const input = { key: job.key, version: pending.version!, allow: true };
    await assert.rejects(assistant.call(initiativeApprove, input));
    const ask = await assistant.call(rinInitiativeRequest, { action: "initiative.approve", input });
    await assert.rejects(stranger.call(requestAnswer, { id: ask.request, answer: { ids: ["confirm"] } }));
    await owner.call(requestAnswer, { id: ask.request, answer: { ids: ["confirm"] } });
    await assert.rejects(assistant.call(initiativeApprove, { ...input, version: "0".repeat(64) }));
    await assert.rejects(assistant.call(initiativeApprove, { ...input, allow: false }));
    await assert.rejects(stranger.call(initiativeApprove, input));
    assert(!calls.includes("app.approve"));
    await assistant.call(initiativeApprove, input);
    const active = await phase(job.key, "active");
    assert(active.receipt?.includes(input.version));
    assert.deepEqual((await owner.call(initiativeDataset, data)).rows, [{ status: "PRIVATE ROW" }]);
    assert.deepEqual((await assistant.call(initiativeDataset, data)).rows, [{ status: "PRIVATE ROW" }]);
    await assert.rejects(stranger.call(initiativeDataset, data));
    control.answer = { ...plan, title: "Revised work summary", layout: "groups" };
    const revision = await publish({ ...job, key: "revision", update: { id: active.id, expectedHead: input.version } });
    const next = await phase(revision.key, "active");
    assert.notEqual(next.version, active.version);
    assert.equal(next.previousVersion, active.version);
    const rollback = { key: next.key, version: next.version! };
    await assert.rejects(assistant.call(initiativeRestore, rollback));
    const restore = await assistant.call(rinInitiativeRequest, { action: "initiative.restore", input: rollback });
    await owner.call(requestAnswer, { id: restore.request, answer: { ids: ["confirm"] } });
    await assert.rejects(assistant.call(initiativeRestore, { key: next.key, version: active.version! }));
    await assistant.call(initiativeRestore, rollback);
    const restored = await phase(revision.key, "restored");
    assert(restored.receipt?.includes(input.version));
    assert.equal((await owner.call(initiativeDataset, data)).rows.length, 1);
    setAuthorized(false);
    await assert.rejects(owner.call(initiativeDataset, data));
    await assert.rejects(assistant.call(initiativeDataset, data));
    const effects = calls.filter((name) => ["app.publish", "app.approve", "app.activate"].includes(name));
    assert.deepEqual(effects, ["app.publish", "app.approve", "app.publish", "app.activate"]);
    return { phases: [pending.phase, active.phase, next.phase, restored.phase], effects };
  } finally {
    await close();
  }
}
