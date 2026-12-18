/**
 * Working day: one full real-stack day with two human sessions, a short lookup subagent and a child
 * coder both spawned by the main session, a real promise signal, a real stuck/triage anomaly, real
 * swarm completion/cancellation/failure/decision/incident closures, quiet hours, a hard host
 * restart, and the owner's return the next morning. Default policy is `next-contact`: everything
 * waits, nothing is sent or wakes Rin at night, and the next contact actually delivers.
 */

import { expect, test } from "bun:test";

import type { ActorFunction, ScoreboardSnapshot } from "@niwa-labs/niwa/testing";
import { Scoreboard } from "@niwa-labs/niwa/testing";
import {
  ACTIVE_HEADER,
  HOUR,
  INTERRUPTED_HEADER,
  MINUTE,
  SIGNALS_HEADER,
  TimelineWorld,
  assertStrictScoreboardRegression,
  countOccurrences,
  localMoment,
  occasionNotice,
  sectionText,
} from "./support.ts";

const WORKSTREAM_TITLE = "Atlas release notes";
const SUBAGENT_TITLE = "Quick version lookup";
const CHILD_CODER_TITLE = "Atlas release coder";
const DAY_ONE_COMMITMENT = "Send the Atlas release notes";
const NIGHT_COMMITMENT = "Review the Atlas release notes before morning";
/** Another agent in the shared scope: its commitment produces a real promise signal Rin never saw as a fact. */
const OTHER_AGENT = "atlas-bot";

const WORKING_CASES = [
  "continuity-workstream-active",
  "child-subagent-lineage-real",
  "continuity-promise-signal-visible",
  "default-next-contact-holds-without-send",
  "watch-stuck-triage-real",
  "watch-recovered-real",
  "swarm-completion-and-failure-real",
  "quiet-hours-zero-night-send",
  "restart-interrupted-workstream-briefing",
  "restart-personal-workstream-link",
  "restart-agent-briefing-inherits",
  "restart-idempotent-no-duplicates",
  "quiet-end-does-not-deliver-next-contact",
  "owner-contact-delivers-held",
  "subagent-no-micro-workstream",
] as const;

const workingBaseline: ScoreboardSnapshot = {
  label: "working-day-baseline",
  cases: WORKING_CASES.map((id) => ({ id, suite: "working" as const, outcome: "pass" as const })),
};

function actors(): {
  readonly roles: { readonly main: ActorFunction; readonly reviewer: ActorFunction; readonly stalled: ActorFunction };
  readonly ran: { lookup: number; coder: number };
} {
  const ran = { lookup: 0, coder: 0 };
  const main: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "edit" });
    if (ctx.turnIndex === 1 && ctx.promptText.trim() === WORKSTREAM_TITLE) {
      await ctx.spawnSubagent({
        prompt: SUBAGENT_TITLE,
        title: SUBAGENT_TITLE,
        role: "lookup",
        actor: async (sub) => {
          ran.lookup += 1;
          sub.emit({ kind: "activity", tool: "read" });
          return { text: "Found the version references" };
        },
      });
      await ctx.spawnSubagent({
        prompt: CHILD_CODER_TITLE,
        title: CHILD_CODER_TITLE,
        role: "coder",
        actor: async (sub) => {
          ran.coder += 1;
          sub.emit({ kind: "activity", tool: "shell" });
          return { text: "Checked the Atlas release checklist" };
        },
      });
    }
    return { text: "Drafted the Atlas release notes" };
  };
  const reviewer: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "shell" });
    return { text: "Reviewed the Atlas release checklist" };
  };
  const stalled: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "shell" });
    await ctx.sleep(2 * HOUR);
    return { text: "Preview deploy became ready" };
  };
  return { roles: { main, reviewer, stalled }, ran };
}

/** Rin deciding through her real `rin.attend` action; anything that is not an occasion notice is simply kept. */
function rinDecider(): ActorFunction {
  return async (ctx) => {
    const notice = occasionNotice(ctx.promptText);
    if (notice !== undefined) {
      const line = notice.text.split("\n")[0]?.slice(0, 200) ?? "An update.";
      await ctx.callTool("rin.attend", {
        subject: { kind: "occasion", occasion: notice.occasion },
        decision: "now",
        text: line,
      });
      return { text: "Told the owner." };
    }
    return { text: "Noted." };
  };
}

async function ensureStream(world: TimelineWorld, title: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const streams = await world.continuityStreams();
    const found = streams.find((stream) => stream.title === title);
    if (found !== undefined) return found;
    await world.pumpContinuity(2);
  }
  throw new Error(`no real Continuity workstream titled "${title}" appeared`);
}

async function ensureSignal(world: TimelineWorld, text: string) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const signals = await world.continuitySignals();
    const found = signals.find((signal) => signal.detector === "promise" && signal.title.includes(text));
    if (found !== undefined) return found;
    await world.pumpContinuity(1);
  }
  throw new Error(`no real Continuity promise signal for "${text}" appeared`);
}

test(
  "working day keeps default next-contact, survives a hard restart, and delivers on return",
  async () => {
    const scoreboard = new Scoreboard({ label: "working-day" });
    const actorSet = actors();
    const world = await TimelineWorld.open({
      start: localMoment(2026, 11, 24, 9, 0),
      roles: actorSet.roles,
      rootLabel: "atlas",
      cwd: "/tmp/atlas",
    });

    try {
      await world.enableDistillation();

      // Two independent human sessions for the same workstream; the main one spawns a short lookup
      // subagent and a child coder both through the real actor harness.
      const main = await world.startHumanSession("main", WORKSTREAM_TITLE);
      await world.waitForSessionSettled(main.ref);
      const reviewer = await world.startHumanSession("reviewer", WORKSTREAM_TITLE);
      await world.waitForSessionSettled(reviewer.ref);
      await world.waitFor("both spawned child agents to finish", async () => {
        const records = await world.records(["session.subagent"]);
        return (["lookup", "coder"] as const).every((role) =>
          records.some((record) => {
            const data = record.data as {
              readonly session?: string;
              readonly role?: string;
              readonly phase?: string;
              readonly status?: string;
            };
            return data.session === main.ref && data.role === role && data.phase === "finished" && data.status === "completed";
          }),
        );
      });
      expect(await world.continuityStreams()).toBeDefined();

      const mainStream = await ensureStream(world, WORKSTREAM_TITLE);
      scoreboard.invariant("continuity-workstream-active", "working", mainStream.state === "active");

      const subagents = (await world.records(["session.subagent"])).map(
        (record) =>
          record.data as {
            readonly session?: string;
            readonly childId?: string;
            readonly phase?: string;
            readonly role?: string;
            readonly status?: string;
          },
      );
      const parentLineage = subagents.filter((entry) => entry.session === main.ref);
      const startedLookup = parentLineage.find((entry) => entry.phase === "started" && entry.role === "lookup");
      const startedCoder = parentLineage.find((entry) => entry.phase === "started" && entry.role === "coder");
      const finishedLookup = parentLineage.find(
        (entry) => entry.phase === "finished" && entry.role === "lookup" && entry.status === "completed",
      );
      const finishedCoder = parentLineage.find(
        (entry) => entry.phase === "finished" && entry.role === "coder" && entry.status === "completed",
      );
      const parentNative = main.ref.slice(main.ref.indexOf(" ") + 1);
      scoreboard.invariant(
        "child-subagent-lineage-real",
        "working",
        actorSet.ran.lookup === 1 &&
          actorSet.ran.coder === 1 &&
          startedLookup !== undefined &&
          startedCoder !== undefined &&
          finishedLookup !== undefined &&
          finishedCoder !== undefined &&
          startedLookup.childId === finishedLookup.childId &&
          startedCoder.childId === finishedCoder.childId &&
          startedLookup.childId !== startedCoder.childId &&
          startedLookup.childId?.startsWith(`${parentNative}.`) === true &&
          startedCoder.childId?.startsWith(`${parentNative}.`) === true &&
          new Set([SUBAGENT_TITLE, CHILD_CODER_TITLE, WORKSTREAM_TITLE]).size === 3,
      );

      // A real commitment becomes a real promise signal in the same scope and stream.
      const dayCommitment = await world.makeCommitment(DAY_ONE_COMMITMENT, 2 * MINUTE);
      expect(dayCommitment.id).toBeTruthy();
      await world.advance(2 * MINUTE + 5_000);
      const daySignal = await ensureSignal(world, DAY_ONE_COMMITMENT);
      await world.settle();
      const noSendingRecords = async (): Promise<boolean> => {
        const records = await world.records(["rin.attention.sending", "rin.attention.said"]);
        return records.length === 0;
      };
      const promiseNotifiedAgent = async (): Promise<boolean> =>
        (await world.records(["agent.turn.queued"])).some(
          (record) => (record.data as { readonly text?: string }).text?.includes("Promise past due") === true,
        );
      scoreboard.invariant(
        "continuity-promise-signal-visible",
        "working",
        daySignal.state === "visible" && daySignal.stream === mainStream.id && !(await promiseNotifiedAgent()),
      );

      // A real stalled managed session is caught by real watch and analyzed by deterministic triage.
      // Under the default policy the anomaly waits held for the owner's next contact: no agent turn,
      // no send, no proactive channel use.
      const stalled = await world.startStalledSession("stalled", "Wait for the preview deploy");
      expect(stalled.ref).toBeTruthy();
      await world.advance(31 * MINUTE);
      await world.waitFor(
        "real watch.stuck and triage.reported records",
        async () => {
          const watchRecords = await world.records(["watch.stuck"]);
          const triageRecords = await world.records(["triage.reported"]);
          return watchRecords.some((record) => JSON.stringify(record.data).includes(stalled.ref)) && triageRecords.length > 0;
        },
      );
      await world.waitFor(
        "Rin to hold the anomaly for next contact",
        async () =>
          (await world.heldAttention()).some(
            (item) => item.why === "next-contact" && (item.text.includes("Triage") || item.text.includes("Watch anomaly")),
          ),
      );
      const heldAfterTriage = await world.heldAttention();
      const anomalyHeld = heldAfterTriage.find(
        (item) => item.why === "next-contact" && (item.text.includes("Triage") || item.text.includes("Watch anomaly")),
      );
      const triageRecords = await world.records(["triage.reported"]);
      scoreboard.invariant(
        "watch-stuck-triage-real",
        "working",
        triageRecords.some((record) => JSON.stringify(record.data).includes(stalled.ref)),
      );
      scoreboard.invariant(
        "default-next-contact-holds-without-send",
        "working",
        anomalyHeld !== undefined &&
          anomalyHeld.status === "held" &&
          anomalyHeld.why === "next-contact" &&
          world.sent.length === 0 &&
          (await noSendingRecords()) &&
          !(await promiseNotifiedAgent()),
      );

      // Real swarm closures, each outcome distinct: completed, cancelled, and a real failure caused
      // by the bound coordinator session of a separate active mission ending unexpectedly.
      const completedMission = await world.launchSwarm("Ship the Atlas release notes");
      const finishStatus = await world.finishSwarm(completedMission);
      const cancelledMission = await world.launchSwarm("Atlas release smoke check");
      await world.cancelSwarm(cancelledMission, "Smoke check cancelled by the owner");
      const failed = await world.launchSwarmWithBoundCoordinator("Atlas coordinator crash check", "reviewer");
      await world.endBoundCoordinatorUnexpectedly(failed.session, "Coordinator session ended unexpectedly in the timeline");

      await world.waitFor(
        "real swarm closed records for completed, cancelled and failed missions",
        async () => {
          const closed = await world.records(["swarm.closed"]);
          const outcomes = new Map(
            closed.map((record) => [
              (record.data as { readonly mission?: string }).mission,
              (record.data as { readonly outcome?: string }).outcome,
            ]),
          );
          return (
            outcomes.get(completedMission) === "completed" &&
            outcomes.get(cancelledMission) === "cancelled" &&
            outcomes.get(failed.mission) === "failed"
          );
        },
      );
      await world.waitFor(
        "Rin to hold the failed swarm outcome for next contact",
        async () =>
          (await world.heldAttention()).some(
            (item) => item.why === "next-contact" && item.text.includes(failed.mission) && /\bfailed\b/i.test(item.text),
          ),
      );

      // A real human decision and a real monitor incident on a separate active mission reach Rin too.
      const decisionMission = await world.launchSwarm("Atlas release decision check");
      const decision = await world.openSwarmDecision(decisionMission, "Ship or hold the Atlas release?");
      await world.postToSwarm(decisionMission, "@coordinator please acknowledge this release check");
      await world.advance(4 * MINUTE);
      const tick = await world.tickSwarm(decisionMission);
      await world.settle();
      await world.waitFor(
        "real swarm decision and incident attention",
        async () => {
          const held = await world.heldAttention();
          return (
            held.some((item) => item.text.includes(decisionMission) && item.text.includes(decision.id)) &&
            held.some((item) => item.text.includes(decisionMission) && item.text.includes("incident"))
          );
        },
      );

      const closedRecords = await world.records(["swarm.closed"]);
      const closedByMission = new Map(
        closedRecords.map((record) => [
          (record.data as { readonly mission?: string }).mission,
          (record.data as { readonly outcome?: string }).outcome,
        ]),
      );
      const decisionRecords = await world.records(["swarm.decision-changed"]);
      const incidentRecords = await world.records(["swarm.incident-changed"]);
      const heldAfterSwarm = await world.heldAttention();
      const failedAttention = heldAfterSwarm.find(
        (item) => item.text.includes(failed.mission) && /\bfailed\b/i.test(item.text),
      );
      const completedAttention = heldAfterSwarm.find(
        (item) => item.text.includes(completedMission) && /\bcompleted\b/i.test(item.text),
      );
      const cancelledAttention = heldAfterSwarm.find(
        (item) => item.text.includes(cancelledMission) && /\bcancelled\b/i.test(item.text),
      );
      const decisionHeld = heldAfterSwarm.find(
        (item) => item.text.includes(decisionMission) && item.text.includes(decision.id),
      );
      const incidentHeld = heldAfterSwarm.find(
        (item) => item.text.includes(decisionMission) && item.text.includes("incident"),
      );
      scoreboard.invariant(
        "swarm-completion-and-failure-real",
        "working",
        finishStatus === "completed" &&
          closedByMission.get(completedMission) === "completed" &&
          closedByMission.get(cancelledMission) === "cancelled" &&
          closedByMission.get(failed.mission) === "failed" &&
          failedAttention !== undefined &&
          failedAttention.why === "next-contact" &&
          completedAttention !== undefined &&
          cancelledAttention !== undefined &&
          decisionHeld !== undefined &&
          decisionHeld.kind === "decision" &&
          incidentHeld !== undefined &&
          tick.incidentsOpened >= 1 &&
          decisionRecords.some(
            (record) =>
              (record.data as { readonly state?: string }).state === "open" &&
              (record.data as { readonly id?: string }).id === decision.id,
          ) &&
          incidentRecords.some((record) => (record.data as { readonly state?: string }).state === "opened"),
      );

      // Night: quiet hours start, and another real promise becomes due at 23:36.
      const nightStart = localMoment(2026, 11, 24, 23, 30);
      await world.advance(Math.max(0, nightStart - world.clock.now()));
      const nightCommitment = await world.makeCommitment(NIGHT_COMMITMENT, 5 * MINUTE);
      expect(nightCommitment.id).toBeTruthy();
      await world.advance(6 * MINUTE);
      const nightSignal = await ensureSignal(world, NIGHT_COMMITMENT);
      await world.settle();
      const heldBeforeRestart = await world.heldAttention();
      scoreboard.invariant(
        "quiet-hours-zero-night-send",
        "working",
        nightSignal.state === "visible" &&
          nightSignal.stream === mainStream.id &&
          world.sent.length === 0 &&
          (await noSendingRecords()) &&
          heldBeforeRestart.length > 0 &&
          heldBeforeRestart.some((item) => item.why === "next-contact") &&
          !(await promiseNotifiedAgent()),
      );
      // The stuck session recovered hours ago and real watch recorded the recovery.
      scoreboard.invariant(
        "watch-recovered-real",
        "working",
        (await world.records(["watch.recovered"])).some((record) => JSON.stringify(record.data).includes(stalled.ref)),
      );

      // Hard host restart at the same home and clock: stale workstreams are interrupted, not active.
      const restartClock = world.clock.now();
      await world.restartHost();
      await world.waitFor(
        "the post-restart briefing to mark stale workstreams interrupted",
        async () => (await world.rinBriefingText()).includes(INTERRUPTED_HEADER),
      );
      await world.settle();
      const briefingAfterRestart = await world.rinBriefingText();
      const headers = [INTERRUPTED_HEADER, ACTIVE_HEADER, SIGNALS_HEADER];
      const interruptedAt = briefingAfterRestart.indexOf(INTERRUPTED_HEADER);
      const signalsAt = briefingAfterRestart.indexOf(SIGNALS_HEADER);
      const interruptedSection = sectionText(briefingAfterRestart, INTERRUPTED_HEADER, headers);
      const activeSection = sectionText(briefingAfterRestart, ACTIVE_HEADER, headers);
      const signalsSection = sectionText(briefingAfterRestart, SIGNALS_HEADER, headers);
      const heldAfterRestart = await world.heldAttention();
      const interruptionHeld = heldAfterRestart.find(
        (item) =>
          item.why === "next-contact" &&
          item.text.startsWith("Interrupted Continuity workstream:") &&
          item.text.includes(WORKSTREAM_TITLE),
      );
      scoreboard.invariant(
        "restart-interrupted-workstream-briefing",
        "working",
        interruptedAt !== -1 &&
          signalsAt !== -1 &&
          interruptedAt < signalsAt &&
          countOccurrences(briefingAfterRestart, INTERRUPTED_HEADER) === 1 &&
          interruptedSection.includes(WORKSTREAM_TITLE) &&
          !activeSection.includes(WORKSTREAM_TITLE) &&
          signalsSection.includes(DAY_ONE_COMMITMENT) &&
          signalsSection.includes(NIGHT_COMMITMENT) &&
          mainStream.changedAt < restartClock &&
          interruptionHeld !== undefined,
      );

      const nowAfterRestart = await world.rinNow();
      const workstreamItems = nowAfterRestart.personal.items.filter((item) => item.kind === "workstream");
      const interruptedItem = workstreamItems.find(
        (item) => item.id === mainStream.id || item.text.includes(WORKSTREAM_TITLE),
      );
      const visibleSignalIds = new Set(
        (nowAfterRestart.board?.attention.items ?? [])
          .filter((signal) => signal.stream === mainStream.id)
          .map((signal) => signal.id),
      );
      scoreboard.invariant(
        "restart-personal-workstream-link",
        "working",
        interruptedItem !== undefined &&
          interruptedItem.text.startsWith("Interrupted workstream:") &&
          interruptedItem.text.includes(WORKSTREAM_TITLE) &&
          interruptedItem.signalId !== null &&
          visibleSignalIds.has(interruptedItem.signalId) &&
          (nowAfterRestart.personal.brief ?? "").toLowerCase().includes("interrupted workstream") &&
          nowAfterRestart.board !== null &&
          nowAfterRestart.board.streams.items.some((stream) => stream.id === mainStream.id),
      );

      const agentBriefingAfterRestart = await world.agentBriefingText();
      scoreboard.invariant(
        "restart-agent-briefing-inherits",
        "working",
        agentBriefingAfterRestart.includes(INTERRUPTED_HEADER) &&
          agentBriefingAfterRestart.includes(WORKSTREAM_TITLE) &&
          agentBriefingAfterRestart.includes(DAY_ONE_COMMITMENT),
      );

      // Same-clock restart twice: startup seeds must be idempotent and duplicate nothing.
      const heldIdsAtRestart = heldAfterRestart.map((item) => item.item).sort();
      await world.settle();
      await world.restartHost();
      await world.waitFor(
        "the repeated restart briefing",
        async () => (await world.rinBriefingText()).includes(INTERRUPTED_HEADER),
      );
      await world.reconcile();
      await world.tick();
      await world.settle();
      const briefingAfterSecondRestart = await world.rinBriefingText();
      const heldAfterSecondRestart = await world.heldAttention();
      const heldIdsAfterSecondRestart = heldAfterSecondRestart.map((item) => item.item).sort();
      const personalAfterSecondRestart = await world.rinNow();
      const workstreamItemsAfter = personalAfterSecondRestart.personal.items.filter((item) => item.kind === "workstream");
      const workstreamIds = workstreamItemsAfter.map((item) => item.id);
      scoreboard.invariant(
        "restart-idempotent-no-duplicates",
        "working",
          heldIdsAfterSecondRestart.length === heldIdsAtRestart.length &&
          heldIdsAfterSecondRestart.every((id, index) => id === heldIdsAtRestart[index]) &&
          heldAfterSecondRestart.filter(
            (item) =>
              item.text.startsWith("Interrupted Continuity workstream:") && item.text.includes(WORKSTREAM_TITLE),
          ).length === 1 &&
          countOccurrences(briefingAfterSecondRestart, INTERRUPTED_HEADER) === 1 &&
          sectionText(briefingAfterSecondRestart, INTERRUPTED_HEADER, headers).includes(WORKSTREAM_TITLE) &&
          new Set(workstreamIds).size === workstreamIds.length &&
          workstreamItemsAfter.filter((item) => item.id === mainStream.id).length === 1 &&
          world.sent.length === 0,
      );

      // Quiet hours end next morning; default next-contact still waits and never sends by itself.
      const morning = localMoment(2026, 11, 25, 8, 5);
      await world.advance(Math.max(0, morning - world.clock.now()));
      await world.settle();
      const heldAfterQuietEnd = await world.heldAttention();
      scoreboard.invariant(
        "quiet-end-does-not-deliver-next-contact",
        "working",
        world.sent.length === 0 && (await noSendingRecords()) && heldAfterQuietEnd.length === heldIdsAtRestart.length,
      );

      // The owner returns; held attention is actually brought into Rin's next agent turn.
      const queuedBeforeContact = (await world.records(["agent.turn.queued"])).length;
      await world.ownerMessage("I am back at the desk");
      await world.waitFor(
        "held attention to be brought on owner contact",
        async () => {
          const brought = await world.broughtAttention();
          return brought.some(
            (item) =>
              item.text.includes(DAY_ONE_COMMITMENT) ||
              item.text.includes(NIGHT_COMMITMENT) ||
              item.text.includes(WORKSTREAM_TITLE),
          );
        },
      );
      await world.waitFor(
        "Rin's agent turn to receive the brought context",
        async () => (await world.records(["agent.turn.queued"])).length > queuedBeforeContact + 1,
      );
      const brought = await world.broughtAttention();
      const queuedAfterContact = (await world.records(["agent.turn.queued"]))
        .slice(queuedBeforeContact)
        .map((record) => (record.data as { readonly text?: string }).text ?? "");
      scoreboard.invariant(
        "owner-contact-delivers-held",
        "working",
        brought.some((item) => item.text.includes(WORKSTREAM_TITLE) || item.text.includes(DAY_ONE_COMMITMENT)) &&
          queuedAfterContact.some(
            (text) =>
              text.includes(WORKSTREAM_TITLE) ||
              text.includes(DAY_ONE_COMMITMENT) ||
              text.includes(NIGHT_COMMITMENT) ||
              text.includes("Promise past due"),
          ),
      );

      // Neither spawned child (short lookup, child coder) leaks as a standalone workstream anywhere
      // Rin or Continuity reads.
      const finalStreams = await world.continuityStreams();
      const finalNow = await world.rinNow();
      const finalBriefing = await world.rinBriefingText();
      const finalAgentBriefing = await world.agentBriefingText();
      const finalHeld = await world.heldAttention();
      const childTitles = [SUBAGENT_TITLE, CHILD_CODER_TITLE].map((title) => title.toLowerCase());
      const leaks = (texts: readonly string[]): boolean =>
        texts.some((text) => childTitles.some((title) => text.toLowerCase().includes(title)));
      const streamTexts = finalStreams.flatMap((stream) => [stream.title, stream.goal]);
      const boardTexts = (finalNow.board?.streams.items ?? []).flatMap((stream) => [
        stream.title,
        stream.goal,
        stream.delta?.text ?? "",
      ]);
      const boardAttentionTexts = (finalNow.board?.attention.items ?? []).flatMap((signal) => [signal.title, signal.why]);
      const boardChangeTexts = (finalNow.board?.changes.items ?? []).map((change) => change.text);
      const personalTexts = [
        ...finalNow.personal.items.map((item) => item.text),
        finalNow.personal.brief ?? "",
      ];
      scoreboard.invariant(
        "subagent-no-micro-workstream",
        "working",
        actorSet.ran.lookup === 1 &&
          actorSet.ran.coder === 1 &&
          !leaks(streamTexts) &&
          !leaks(boardTexts) &&
          !leaks(boardAttentionTexts) &&
          !leaks(boardChangeTexts) &&
          !leaks(personalTexts) &&
          !leaks([finalBriefing]) &&
          !leaks([finalAgentBriefing]) &&
          !leaks(finalHeld.map((item) => item.text)),
      );

      assertStrictScoreboardRegression(workingBaseline, scoreboard);
    } finally {
      await world.dispose();
    }
  },
  60_000,
);

test(
  "opt-in now delivers during the day and quiet hours still hold until quiet end",
  async () => {
    const world = await TimelineWorld.open({
      start: localMoment(2026, 11, 26, 10, 0),
      roles: { main: rinDecider(), reviewer: actors().roles.reviewer },
      rootLabel: "atlas",
      cwd: "/tmp/atlas",
      rin: { continuity: { proactiveDelivery: "now" } },
    });

    try {
      await world.enableDistillation();
      const main = await world.startHumanSession("main", "Atlas follow-up notes");
      await world.waitForSessionSettled(main.ref);
      const reviewer = await world.startHumanSession("reviewer", "Atlas follow-up notes");
      await world.waitForSessionSettled(reviewer.ref);
      await ensureStream(world, "Atlas follow-up notes");

      // A commitment held by another agent in the shared scope produces a real promise signal that
      // is not deduplicated by a commitment fact in Rin's own inbox.
      const daytimeCommitment = "Publish the Atlas follow-up notes";
      await world.makeCommitment(daytimeCommitment, MINUTE, OTHER_AGENT);
      await world.advance(2 * MINUTE);
      await ensureSignal(world, daytimeCommitment);
      await world.waitFor(
        "actual daytime delivery through the configured say action",
        async () => world.sent.some((text) => text.includes(daytimeCommitment) || text.includes("Promise past due")),
      );
      expect(world.sent).toHaveLength(1);
      expect((await world.records(["rin.attention.said"])).length).toBeGreaterThanOrEqual(1);

      // Night: the same now policy must respect quiet hours and deliver only when they end.
      const nightStart = localMoment(2026, 11, 26, 23, 30);
      await world.advance(Math.max(0, nightStart - world.clock.now()));
      const nightCommitment = "Publish the Atlas follow-up notes in the morning";
      await world.makeCommitment(nightCommitment, 5 * MINUTE, OTHER_AGENT);
      await world.advance(6 * MINUTE);
      await ensureSignal(world, nightCommitment);
      await world.waitFor(
        "the night signal to be held for quiet hours",
        async () =>
          (await world.heldAttention()).some((item) => item.why === "quiet-hours" && item.text.includes(nightCommitment)),
      );
      expect(world.sent).toHaveLength(1);

      const morning = localMoment(2026, 11, 27, 8, 5);
      await world.advance(Math.max(0, morning - world.clock.now()));
      await world.waitFor("quiet-hour delivery at quiet end", async () => world.sent.length >= 2, 10_000);
      expect(world.sent.some((text) => text.includes(nightCommitment) || text.includes("Promise past due"))).toBe(true);
      expect(world.sent).toHaveLength(2);
    } finally {
      await world.dispose();
    }
  },
  60_000,
);
