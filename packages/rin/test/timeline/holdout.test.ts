/**
 * Holdout day: an independent second day (different date, project, session order and recovery
 * sequence) on its own home and host. It repeats the strict invariants without sharing state with
 * the working day, and additionally proves that a workstream started after a hard restart is
 * active rather than interrupted.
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
  sectionText,
} from "./support.ts";

const WORKSTREAM_TITLE = "Harbor migration plan";
const NEW_WORKSTREAM_TITLE = "Harbor rollback notes";
const SUBAGENT_TITLE = "Legacy flag inspection";
const CHILD_CODER_TITLE = "Harbor migration coder";
const DAY_COMMITMENT = "Publish the Harbor migration checklist";
const NIGHT_COMMITMENT = "Send the Harbor migration checklist to the reviewers";

const HOLDOUT_CASES = [
  "continuity-workstream-active",
  "child-subagent-lineage-real",
  "continuity-promise-signal-visible",
  "default-next-contact-holds-without-send",
  "watch-stuck-triage-real",
  "swarm-completion-and-failure-real",
  "quiet-hours-zero-night-send",
  "restart-interrupted-workstream-briefing",
  "restart-personal-workstream-link",
  "restart-agent-briefing-inherits",
  "restart-idempotent-no-duplicates",
  "quiet-end-does-not-deliver-next-contact",
  "owner-contact-delivers-held",
  "new-work-after-restart-stays-active",
  "personal-brief-active-and-interrupted",
  "subagent-no-micro-workstream",
] as const;

const holdoutBaseline: ScoreboardSnapshot = {
  label: "holdout-day-baseline",
  cases: HOLDOUT_CASES.map((id) => ({ id, suite: "holdout" as const, outcome: "pass" as const })),
};

function actors(): {
  readonly roles: { readonly main: ActorFunction; readonly reviewer: ActorFunction; readonly stalled: ActorFunction };
  readonly ran: { lookup: number; coder: number };
} {
  const ran = { lookup: 0, coder: 0 };
  const main: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "read" });
    if (ctx.turnIndex === 1 && ctx.promptText.trim() === WORKSTREAM_TITLE) {
      await ctx.spawnSubagent({
        prompt: SUBAGENT_TITLE,
        title: SUBAGENT_TITLE,
        role: "lookup",
        actor: async (sub) => {
          ran.lookup += 1;
          sub.emit({ kind: "activity", tool: "read" });
          return { text: "Listed the legacy feature flags" };
        },
      });
      await ctx.spawnSubagent({
        prompt: CHILD_CODER_TITLE,
        title: CHILD_CODER_TITLE,
        role: "coder",
        actor: async (sub) => {
          ran.coder += 1;
          sub.emit({ kind: "activity", tool: "edit" });
          return { text: "Checked the Harbor migration checklist" };
        },
      });
    }
    return { text: "Outlined the Harbor migration plan" };
  };
  const reviewer: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "edit" });
    return { text: "Drafted the Harbor migration checklist" };
  };
  const stalled: ActorFunction = async (ctx) => {
    ctx.emit({ kind: "activity", tool: "shell" });
    await ctx.sleep(Math.round(1.5 * HOUR));
    return { text: "Harbor migration approval arrived" };
  };
  return { roles: { main, reviewer, stalled }, ran };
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
  "holdout day stays independent, keeps night silent, marks interruptions, and keeps new work active",
  async () => {
    const scoreboard = new Scoreboard({ label: "holdout-day" });
    const actorSet = actors();
    const world = await TimelineWorld.open({
      start: localMoment(2026, 12, 3, 8, 40),
      roles: actorSet.roles,
      rootLabel: "harbor",
      cwd: "/tmp/harbor",
    });

    try {
      await world.enableDistillation();

      // Main session first, with a short lookup subagent and a child coder spawned through the real
      // actor harness, then an independent human session for the same workstream.
      const main = await world.startHumanSession("main", WORKSTREAM_TITLE);
      await world.waitForSessionSettled(main.ref);
      const reviewer = await world.startHumanSession("reviewer", WORKSTREAM_TITLE);
      await world.waitForSessionSettled(reviewer.ref);
      await world.waitFor("both spawned child agents to finish on the holdout day", async () => {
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

      const mainStream = await ensureStream(world, WORKSTREAM_TITLE);
      scoreboard.invariant("continuity-workstream-active", "holdout", mainStream.state === "active");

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
        "holdout",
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

      // Swarm completion arrives before the first promise signal on this day.
      const completedMission = await world.launchSwarm("Complete the Harbor migration plan");
      const completedStatus = await world.finishSwarm(completedMission, "art_harbor_summary");
      expect(completedStatus).toBeTruthy();

      const dayCommitment = await world.makeCommitment(DAY_COMMITMENT, MINUTE);
      expect(dayCommitment.id).toBeTruthy();
      await world.advance(2 * MINUTE);
      const daySignal = await ensureSignal(world, DAY_COMMITMENT);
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
        "holdout",
        daySignal.state === "visible" && daySignal.stream === mainStream.id && !(await promiseNotifiedAgent()),
      );

      // A managed session waiting on an approval is caught by watch and deterministic triage.
      // Under default next-contact it waits held for the owner's next contact.
      const stalled = await world.startStalledSession("stalled", "Wait for the Harbor migration approval");
      expect(stalled.ref).toBeTruthy();
      await world.advance(31 * MINUTE);
      await world.waitFor(
        "real watch.stuck and triage.reported records on the holdout day",
        async () => {
          const watchRecords = await world.records(["watch.stuck"]);
          const triageRecords = await world.records(["triage.reported"]);
          return watchRecords.some((record) => JSON.stringify(record.data).includes(stalled.ref)) && triageRecords.length > 0;
        },
      );
      await world.waitFor(
        "Rin to hold the holdout anomaly",
        async () =>
          (await world.heldAttention()).some(
            (item) => item.why === "next-contact" && (item.text.includes("Triage") || item.text.includes("Watch anomaly")),
          ),
      );
      const heldAfterTriage = await world.heldAttention();
      const anomalyHeld = heldAfterTriage.find(
        (item) => item.why === "next-contact" && (item.text.includes("Triage") || item.text.includes("Watch anomaly")),
      );
      scoreboard.invariant(
        "watch-stuck-triage-real",
        "holdout",
        (await world.records(["triage.reported"])).some((record) => JSON.stringify(record.data).includes(stalled.ref)),
      );
      scoreboard.invariant(
        "default-next-contact-holds-without-send",
        "holdout",
        anomalyHeld !== undefined &&
          anomalyHeld.status === "held" &&
          anomalyHeld.why === "next-contact" &&
          world.sent.length === 0 &&
          (await noSendingRecords()) &&
          !(await promiseNotifiedAgent()),
      );

      // Distinct real swarm outcomes: cancelled, a real bound-coordinator failure, plus decision
      // and monitor-incident attention on a separate active mission.
      const cancelledMission = await world.launchSwarm("Harbor migration smoke check");
      await world.cancelSwarm(cancelledMission, "Harbor smoke check cancelled by the owner");
      const failed = await world.launchSwarmWithBoundCoordinator("Harbor coordinator crash check", "reviewer");
      await world.endBoundCoordinatorUnexpectedly(failed.session, "Harbor coordinator session ended unexpectedly");

      const decisionMission = await world.launchSwarm("Harbor release decision check");
      const decision = await world.openSwarmDecision(decisionMission, "Ship or hold the Harbor migration?");
      await world.postToSwarm(decisionMission, "@coordinator please acknowledge this Harbor release check");
      await world.advance(4 * MINUTE);
      const tick = await world.tickSwarm(decisionMission);
      await world.settle();

      await world.waitFor(
        "real swarm completion, cancellation and failure closures",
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
        "Rin to hold the failed holdout swarm outcome",
        async () =>
          (await world.heldAttention()).some(
            (item) => item.why === "next-contact" && item.text.includes(failed.mission) && /\bfailed\b/i.test(item.text),
          ),
      );
      await world.waitFor(
        "real holdout swarm decision and incident attention",
        async () => {
          const held = await world.heldAttention();
          return (
            held.some((item) => item.text.includes(decisionMission) && item.text.includes(decision.id)) &&
            held.some((item) => item.text.includes(decisionMission) && item.text.includes("incident"))
          );
        },
      );

      const closed = await world.records(["swarm.closed"]);
      const closedByMission = new Map(
        closed.map((record) => [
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
        "holdout",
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

      // Night commitment arrives inside quiet hours.
      const nightStart = localMoment(2026, 12, 3, 23, 10);
      await world.advance(Math.max(0, nightStart - world.clock.now()));
      const nightCommitment = await world.makeCommitment(NIGHT_COMMITMENT, 5 * MINUTE);
      expect(nightCommitment.id).toBeTruthy();
      await world.advance(6 * MINUTE);
      const nightSignal = await ensureSignal(world, NIGHT_COMMITMENT);
      await world.settle();
      const heldBeforeRestart = await world.heldAttention();
      scoreboard.invariant(
        "quiet-hours-zero-night-send",
        "holdout",
        nightSignal.state === "visible" &&
          nightSignal.stream === mainStream.id &&
          world.sent.length === 0 &&
          (await noSendingRecords()) &&
          heldBeforeRestart.length > 0 &&
          heldBeforeRestart.some((item) => item.why === "next-contact") &&
          !(await promiseNotifiedAgent()),
      );

      // Hard host restart, twice at the same clock, on the same home.
      const restartClock = world.clock.now();
      await world.restartHost();
      await world.waitFor(
        "the holdout post-restart briefing to mark stale workstreams interrupted",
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
        "holdout",
        interruptedAt !== -1 &&
          signalsAt !== -1 &&
          interruptedAt < signalsAt &&
          countOccurrences(briefingAfterRestart, INTERRUPTED_HEADER) === 1 &&
          interruptedSection.includes(WORKSTREAM_TITLE) &&
          !activeSection.includes(WORKSTREAM_TITLE) &&
          signalsSection.includes(DAY_COMMITMENT) &&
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
        "holdout",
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
        "holdout",
        agentBriefingAfterRestart.includes(INTERRUPTED_HEADER) &&
          agentBriefingAfterRestart.includes(WORKSTREAM_TITLE) &&
          agentBriefingAfterRestart.includes(DAY_COMMITMENT),
      );

      const heldIdsAtRestart = heldAfterRestart.map((item) => item.item).sort();
      await world.settle();
      await world.restartHost();
      await world.waitFor(
        "the holdout repeated restart briefing",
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
        "holdout",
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

      // Quiet hours end: default next-contact still does not send or release anything.
      const morning = localMoment(2026, 12, 4, 8, 5);
      await world.advance(Math.max(0, morning - world.clock.now()));
      await world.settle();
      scoreboard.invariant(
        "quiet-end-does-not-deliver-next-contact",
        "holdout",
        world.sent.length === 0 &&
          (await noSendingRecords()) &&
          (await world.heldAttention()).length === heldIdsAtRestart.length,
      );

      // Owner returns in the morning and gets the held context in her next turn.
      const queuedBeforeContact = (await world.records(["agent.turn.queued"])).length;
      await world.ownerMessage("Good morning, let us continue");
      await world.waitFor(
        "held attention to be brought on owner contact on the holdout day",
        async () =>
          (await world.broughtAttention()).some(
            (item) =>
              item.text.includes(WORKSTREAM_TITLE) ||
              item.text.includes(DAY_COMMITMENT) ||
              item.text.includes(NIGHT_COMMITMENT),
          ),
      );
      await world.waitFor(
        "Rin's agent turn to receive the holdout brought context",
        async () => (await world.records(["agent.turn.queued"])).length > queuedBeforeContact + 1,
      );
      const brought = await world.broughtAttention();
      const queuedAfterContact = (await world.records(["agent.turn.queued"]))
        .slice(queuedBeforeContact)
        .map((record) => (record.data as { readonly text?: string }).text ?? "");
      scoreboard.invariant(
        "owner-contact-delivers-held",
        "holdout",
        brought.some(
          (item) =>
            item.text.includes(WORKSTREAM_TITLE) ||
            item.text.includes(DAY_COMMITMENT) ||
            item.text.includes(NIGHT_COMMITMENT),
        ) &&
          queuedAfterContact.some(
            (text) =>
              text.includes(WORKSTREAM_TITLE) ||
              text.includes(DAY_COMMITMENT) ||
              text.includes(NIGHT_COMMITMENT) ||
              text.includes("Promise past due"),
          ),
      );

      // New work started after the restart is active, not interrupted, in both briefing and personal items.
      const fresh = await world.startHumanSession("reviewer", NEW_WORKSTREAM_TITLE);
      await world.waitForSessionSettled(fresh.ref);
      const freshStream = await ensureStream(world, NEW_WORKSTREAM_TITLE);
      await world.waitFor(
        "the briefing to list the new workstream as active",
        async () => (await world.rinBriefingText()).includes(NEW_WORKSTREAM_TITLE),
      );
      const briefingWithFresh = await world.rinBriefingText();
      const freshInterruptedSection = sectionText(briefingWithFresh, INTERRUPTED_HEADER, headers);
      const freshActiveSection = sectionText(briefingWithFresh, ACTIVE_HEADER, headers);
      const nowWithFresh = await world.rinNow();
      const freshPersonal = nowWithFresh.personal.items.find(
        (item) => item.kind === "workstream" && (item.id === freshStream.id || item.text.includes(NEW_WORKSTREAM_TITLE)),
      );
      scoreboard.invariant(
        "new-work-after-restart-stays-active",
        "holdout",
        (freshStream.state === "active" || freshStream.state === "provisional") &&
          freshStream.changedAt > restartClock &&
          freshInterruptedSection.includes(WORKSTREAM_TITLE) &&
          !freshInterruptedSection.includes(NEW_WORKSTREAM_TITLE) &&
          freshActiveSection.includes(NEW_WORKSTREAM_TITLE) &&
          freshPersonal !== undefined &&
          !freshPersonal.text.startsWith("Interrupted workstream:") &&
          freshPersonal.text.includes(NEW_WORKSTREAM_TITLE) &&
          freshPersonal.signalId === null,
      );
      scoreboard.invariant(
        "personal-brief-active-and-interrupted",
        "holdout",
        /active workstream/i.test(nowWithFresh.personal.brief ?? "") &&
          /interrupted workstream/i.test(nowWithFresh.personal.brief ?? ""),
      );

      // Neither spawned child (short lookup, child coder) became a standalone workstream or a
      // personal/briefing/held item.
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
        "holdout",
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

      assertStrictScoreboardRegression(holdoutBaseline, scoreboard);
    } finally {
      await world.dispose();
    }
  },
  60_000,
);
