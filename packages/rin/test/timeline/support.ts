/**
 * Shared support for the full-stack Rin + real Continuity timeline suites.
 *
 * Every day runs on a real Niwa host: sessions, history, agents, memory, commitments, delegate,
 * watch, triage, swarm, the real Continuity plugin and Rin. Only the model side is an actor
 * harness (deterministic, virtual time through the host clock). No paid calls are made by default.
 *
 * Optional plugins are loaded through a test-only dynamic loader so the repository boundary map
 * and package manifests stay unchanged; a missing package fails loudly instead of skipping.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "bun:test";
import { z } from "zod";

import { OWNER, action, actionName, principalOf } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import { agents } from "@niwa-labs/niwa/agent";
import { history } from "@niwa-labs/niwa/history";
import { messageSendRef } from "@niwa-labs/niwa/messages/records";
import { commitments } from "@niwa-labs/niwa-commitments";
import { delegate } from "@niwa-labs/niwa-delegate";
import { memory } from "@niwa-labs/niwa-memory";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, Plugin } from "@niwa-labs/niwa/plugin";
import {
  TimelineRunner,
  createNiwa,
  diffScoreboards,
  eventually,
  hybridHarnessRouter,
  messages,
  openBoxes,
  renderScoreboardJson,
  renderScoreboardMarkdown,
  requests,
  sessions,
  tasks,
  tempHome,
  testClock,
  timers,
  workflow,
} from "@niwa-labs/niwa/testing";
import type {
  ActorFunction,
  Host,
  HybridRole,
  Scoreboard,
  ScoreboardDiff,
  ScoreboardSnapshot,
  TestClock,
} from "@niwa-labs/niwa/testing";

import { RIN_AGENT, addressingOf, rinPlugin } from "../../src/index.ts";

export const HOUR = 3_600_000;
export const MINUTE = 60_000;

/** Local wall-clock moment of an anonymized day, independent of the machine time zone offset. */
export function localMoment(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

// ---- Optional real plugins: loaded dynamically, never declared as compile-time dependencies ------

export type PluginFactory = (options?: Record<string, unknown>) => Plugin;

export interface OptionalPluginSet {
  readonly watch: PluginFactory;
  readonly triage: PluginFactory;
  readonly swarm: PluginFactory;
  readonly continuity: PluginFactory;
}

const optionalPackage = (name: string): string => ["@niwa-labs", name].join("/");

async function loadFactory(packageName: string, exportName: string): Promise<PluginFactory> {
  const specifier = optionalPackage(packageName);
  let module: unknown;
  try {
    module = await import(specifier);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`the timeline suite needs the real ${specifier} package (${exportName}): ${reason}`);
  }
  const factory = (module as Record<string, unknown>)[exportName];
  if (typeof factory !== "function") {
    throw new Error(`${specifier} does not export the ${exportName} plugin factory`);
  }
  return factory as PluginFactory;
}

export async function loadOptionalPlugins(): Promise<OptionalPluginSet> {
  const [continuity, watch, triage, swarm] = await Promise.all([
    loadFactory("niwa-continuity", "continuityPlugin"),
    loadFactory("niwa-watch", "watch"),
    loadFactory("niwa-triage", "triage"),
    loadFactory("niwa-swarm", "swarm"),
  ]);
  return { continuity, watch, triage, swarm };
}

type SwarmExternalGrant = (db: unknown, params: Record<string, unknown>) => void;

async function loadSwarmExternalGrant(): Promise<SwarmExternalGrant> {
  const specifier = optionalPackage("niwa-swarm");
  const module = (await import(specifier)) as Record<string, unknown>;
  const grant = module.grantExternalAccess;
  if (typeof grant !== "function") {
    throw new Error(`${specifier} does not export grantExternalAccess`);
  }
  return grant as SwarmExternalGrant;
}

// ---- Local contracts for optional plugin shapes read through real actions --------------------------

export interface ContinuityController {
  reconcile(opts?: { readonly isInitialScan?: boolean }): Promise<{ scanned: number; updatedSourceIds: string[] }>;
  tick(): Promise<{ processedJobs: number; capsuleIds: string[] }>;
  flushOutbox?(): Promise<number>;
}

export interface BoardSignal {
  readonly id: string;
  readonly rev: number;
  readonly stream: string;
  readonly detector: string;
  readonly title: string;
  readonly why: string;
  readonly state: string;
  readonly changedAt: number;
}

export interface BoardWorkstream {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly goal: string;
  readonly state: string;
  readonly rev: number;
  readonly changedAt: number;
  readonly delta?: { readonly text: string } | null;
  readonly sessionCount: number;
}

export interface ContinuityBoardView {
  readonly v: number;
  readonly at: number;
  readonly asOf: number;
  readonly attention: { readonly items: readonly BoardSignal[] };
  readonly streams: { readonly items: readonly BoardWorkstream[] };
  readonly changes: { readonly items: readonly { readonly text: string }[] };
  readonly health: { readonly status: string; readonly pending: number; readonly delayed: number };
}

export interface PersonalItemView {
  readonly kind: string;
  readonly id: string;
  readonly text: string;
  readonly signalId: string | null;
  readonly at: number;
}

export interface RinNowView {
  readonly availability: "ready" | "personal-only";
  readonly personal: {
    readonly asOf: number;
    readonly brief: string | null;
    readonly items: readonly PersonalItemView[];
  };
  readonly board: ContinuityBoardView | null;
  readonly reason?: string;
}

export interface AttentionItemView {
  readonly item: string;
  readonly text: string;
  readonly status: string;
  readonly why?: string;
  readonly kind?: string;
  readonly at: number;
}

export interface BriefingView {
  readonly text: string;
}

export interface AttentionListView {
  readonly items?: readonly AttentionItemView[];
}

export interface RinContextView {
  readonly counts?: { readonly working: number; readonly charter: number; readonly occasions: number; readonly held: number };
  readonly quiet?: { readonly now: boolean; readonly from: string; readonly to: string; readonly ends?: number };
}

export interface SessionStarted {
  readonly session: string;
  readonly ref: string;
}

export interface LaunchResult {
  readonly mission: string;
  readonly state?: string;
  readonly rev?: number;
}

export interface MissionStatusView {
  readonly mission: string;
  readonly rev: number;
  readonly state: string;
}

export interface PlanGetView {
  readonly planRev: number;
}

export interface SupervisorCommandView {
  readonly id: string;
  readonly kind: string;
  readonly fence: number;
  readonly gen: number | null;
  readonly payload: Record<string, unknown>;
}

export interface DrainedCommandsView {
  readonly commands: readonly SupervisorCommandView[];
}

// ---- Delivery channel stand-in: a recording action, never a real network channel ------------------

export interface DeliveryLog {
  readonly sent: string[];
}

function deliveryPlugin(log: DeliveryLog): Plugin {
  return plugin("timeline-delivery", (api) => {
    api.action(
      action("timeline.say", {
        description: "Record a proactive message delivered by Rin in this timeline test.",
        input: z.object({ text: z.string() }),
        output: z.object({ messageId: z.number().int().positive() }),
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: (input) => {
          log.sent.push(input.text);
          return { messageId: log.sent.length };
        },
      }),
    );
  });
}

// ---- Deterministic watch clock over the test clock --------------------------------------------------

function watchClock(clock: TestClock): { now(): number; sleep(ms: number, signal: AbortSignal): Promise<void> } {
  return {
    now: () => clock.now(),
    sleep: (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        let cancel = (): void => {};
        const finish = (): void => {
          signal.removeEventListener("abort", onAbort);
          cancel();
          resolve();
        };
        const onAbort = (): void => finish();
        cancel = clock.schedule(clock.now() + Math.max(0, ms), finish);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
  };
}

// ---- The world: a full stack host that can be restarted at the same home and clock -----------------

export interface TimelineWorldOptions {
  readonly start: number;
  /** Actor roles by installation id, mounted through `hybridHarnessRouter`. */
  readonly roles: Readonly<Record<string, ActorFunction | HybridRole>>;
  /**
   * Live harness bindings injected for hybrid live mode. Only honored when `NIWA_LIVE === "1"`;
   * never used by the default deterministic suite.
   */
  readonly liveBindings?: Readonly<Record<string, HybridRole>>;
  /** Extra Rin plugin options. When `continuity` is omitted the runtime default policy applies. */
  readonly rin?: Readonly<Record<string, unknown>>;
  /** Extra Continuity plugin options beyond the deterministic test defaults. */
  readonly continuity?: Readonly<Record<string, unknown>>;
  /** Root label for the real Swarm plugin's resolved root (anonymized project name). */
  readonly rootLabel: string;
  /** Working directory the human sessions pretend to run in (also selects the Continuity scope). */
  readonly cwd: string;
}

export type OwnerScope = ReturnType<Host["scope"]>;

/** Mutable slot holding the live host, so actor bindings can reach it before it is created. */
interface HostSlot {
  current: Host | undefined;
}

/** A host view for `actorHarness({ host })`: the actor calls run through the host currently open. */
function hostProxyOf(slot: HostSlot): Host {
  const liveHost = (): Host => {
    if (slot.current === undefined) throw new Error("the timeline host is not open");
    return slot.current;
  };
  return {
    get records(): Host["records"] {
      return liveHost().records;
    },
    scope: (...args: Parameters<Host["scope"]>): ReturnType<Host["scope"]> => liveHost().scope(...args),
  } as Host;
}

/** Bound on settle rounds: a host that never becomes quiet is a failure, not a spin. */
const SETTLE_MAX_ROUNDS = 500;

/** Consecutive quiet host rounds required before settle returns. */
const SETTLE_QUIET_ROUNDS = 2;

/** Yield one full microtask checkpoint without depending on wall-clock time. */
function microtaskCheckpoint(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function hybridLiveEnabled(): boolean {
  return process.env.NIWA_LIVE === "1";
}

/** A live binding injected for hybrid live mode (set by a preload or a dedicated runner). */
const injectedLive = new Map<string, HybridRole>();

export function injectLiveBinding(role: string, binding: HybridRole): void {
  injectedLive.set(role, binding);
}

export function clearInjectedLiveBindings(): void {
  injectedLive.clear();
}

export function injectedLiveBindings(): Readonly<Record<string, HybridRole>> {
  return Object.fromEntries(injectedLive);
}

export class TimelineWorld {
  readonly home: { readonly path: string; cleanup(): Promise<void> };
  readonly clock: TestClock;
  readonly timeline: TimelineRunner;
  readonly router: ReturnType<typeof hybridHarnessRouter>;
  readonly sent: string[] = [];
  readonly rootLabel: string;
  readonly cwd: string;
  readonly swarmRoot: string;
  readonly options: TimelineWorldOptions;
  readonly primaryRole: string;
  private readonly optional: OptionalPluginSet;
  private hostRef: Host | undefined;
  private ownerRef: OwnerScope | undefined;
  private controllerRef: ContinuityController | undefined;
  private readonly liveUsed: boolean;
  private readonly hostSlot: HostSlot;

  private constructor(
    options: TimelineWorldOptions,
    home: { readonly path: string; cleanup(): Promise<void> },
    clock: TestClock,
    optional: OptionalPluginSet,
    router: ReturnType<typeof hybridHarnessRouter>,
    liveUsed: boolean,
    swarmRoot: string,
    hostSlot: HostSlot,
  ) {
    this.options = options;
    this.home = home;
    this.clock = clock;
    this.optional = optional;
    this.router = router;
    this.hostSlot = hostSlot;
    this.rootLabel = options.rootLabel;
    this.cwd = options.cwd;
    this.swarmRoot = swarmRoot;
    this.primaryRole = Object.keys(options.roles)[0] ?? "main";
    this.liveUsed = liveUsed;
    this.timeline = new TimelineRunner({
      clock,
      host: {
        stop: () => this.closeHost(),
        start: () => this.openHost(),
      },
    });
  }

  static async open(options: TimelineWorldOptions): Promise<TimelineWorld> {
    const home = await tempHome();
    const clock = testClock(options.start);
    const optional = await loadOptionalPlugins();
    const live = hybridLiveEnabled() ? (options.liveBindings ?? injectedLiveBindings()) : {};
    const hostSlot: HostSlot = { current: undefined };
    const hostProxy = hostProxyOf(hostSlot);
    const roles: Record<string, HybridRole> = {};
    for (const [role, actor] of Object.entries(options.roles)) {
      const binding = (live as Record<string, HybridRole | undefined>)[role];
      if (binding !== undefined) {
        roles[role] = binding;
      } else if (typeof actor === "function") {
        // `host` lets `ctx.callTool` run through the host's own authorization in process, both for
        // real-socket runs and for harnesses where the socket cannot be bound.
        roles[role] = { actor, clock, home: home.path, host: hostProxy };
      } else {
        roles[role] = actor;
      }
    }
    const router = hybridHarnessRouter({ clock, home: home.path, roles });
    const swarmRoot = join(home.path, "swarm-root");
    mkdirSync(swarmRoot, { recursive: true });
    const world = new TimelineWorld(options, home, clock, optional, router, Object.keys(live).length > 0, swarmRoot, hostSlot);
    await world.openHost();
    return world;
  }

  get host(): Host {
    if (this.hostRef === undefined) throw new Error("the timeline host is not open");
    return this.hostRef;
  }

  get owner(): OwnerScope {
    if (this.ownerRef === undefined) throw new Error("the timeline owner scope is not open");
    return this.ownerRef;
  }

  get controller(): ContinuityController {
    if (this.controllerRef === undefined) throw new Error("the real Continuity controller has not started");
    return this.controllerRef;
  }

  get generation(): number {
    return this.timeline.hostGeneration();
  }

  get usingLiveBinding(): boolean {
    return this.liveUsed;
  }

  private buildPlugins(): Plugin[] {
    const sessionsModule = sessions({
      harnesses: this.router.bindings,
      sandbox: openBoxes(),
      niwaMcp: { command: process.execPath, args: ["-e", ""] },
    });
    const agentsModule = agents({ default: RIN_AGENT });
    const actualBind: CallerBinding = addressingOf([sessionsModule, agentsModule]);
    const self = this;
    return [
      messages({ bind: actualBind }),
      requests({ bind: actualBind }),
      tasks({ messages: { bind: actualBind } }),
      timers([]),
      sessionsModule,
      history({ harnesses: this.router.bindings, clock: watchClock(this.clock) }),
      agentsModule,
      workflow(),
      memory({ bind: actualBind }),
      commitments({ messages: { bind: actualBind } }),
      delegate({ agent: RIN_AGENT, messages: { bind: actualBind } }),
      this.optional.watch({ tick: 30 * MINUTE }),
      this.optional.triage({ auto: true }),
      this.optional.swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin: { readonly id: string; readonly rev: number }) => ({
          id: pin.id,
          rev: pin.rev,
          label: self.rootLabel,
          local: self.swarmRoot,
          base: "base00000000000000000000000000000000000000",
        }),
      }),
      this.optional.continuity({
        defaultScope: "default",
        // The composition grants Rin's handlers the default scope; Continuity itself stays fail-closed.
        allowedScopes: ["default"],
        reconcileIntervalMs: 0,
        ...(this.options.continuity ?? {}),
        onReady: (controller: ContinuityController) => {
          this.controllerRef = controller;
        },
      }),
      deliveryPlugin({ sent: this.sent }),
      rinPlugin({
        bind: actualBind,
        harness: this.primaryRole,
        say: "timeline.say",
        ...(this.options.rin ?? {}),
      } as never),
    ];
  }

  async openHost(): Promise<void> {
    this.controllerRef = undefined;
    const host = createNiwa({ home: this.home.path, clock: this.clock });
    host.use(...this.buildPlugins());
    await host.serve();
    this.hostRef = host;
    this.hostSlot.current = host;
    this.ownerRef = host.scope(OWNER, () => ["*"]);
    if (this.controllerRef === undefined) {
      throw new Error("the real Continuity plugin did not expose its controller on startup");
    }
  }

  async closeHost(): Promise<void> {
    const host = this.hostRef;
    this.hostRef = undefined;
    this.hostSlot.current = undefined;
    this.ownerRef = undefined;
    this.controllerRef = undefined;
    if (host !== undefined) await host.close();
  }

  /** TimelineRunner restart: stop the current host and open a fresh one on the same home and clock. */
  async restartHost(): Promise<void> {
    await this.timeline.restartHost();
  }

  async dispose(): Promise<void> {
    await this.closeHost().catch(() => undefined);
    await this.router.dispose().catch(() => undefined);
    await this.home.cleanup().catch(() => undefined);
  }

  // ---- Owner calls and observed facts ---------------------------------------------------------------

  async ownerCall<Output>(name: string, input: unknown = {}): Promise<Output> {
    return (await this.owner.call(actionName(name), input)) as Output;
  }

  async ownerMessage(text: string): Promise<void> {
    await this.owner.call(messageSendRef, { to: { kind: "agent", id: RIN_AGENT }, body: { type: "update", text } });
  }

  async records(types?: readonly string[]): Promise<StoredRecord[]> {
    return await this.host.records.read(types === undefined ? undefined : { types: types as never });
  }

  async waitFor(description: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
    await eventually(predicate, timeoutMs, `the timeline waited for ${description}`);
  }

  async advance(ms: number): Promise<void> {
    await this.advanceClock(Math.max(0, ms));
  }

  /** Advance the virtual clock and propagate any clock callback failure it recorded. */
  private async advanceClock(ms: number): Promise<void> {
    const before = this.clock.failures().length;
    await this.clock.advance(ms);
    const failures = this.clock.failures();
    if (failures.length > before) throw failures[before]!;
  }

  /** Highest committed journal sequence, read through the host's public records surface. */
  private async lastRecordSeq(): Promise<number> {
    const records = await this.host.records.read();
    const last = records.at(-1);
    return last === undefined ? 0 : Number(last.seq);
  }

  /**
   * Deterministic host flush: run zero-delay clock work, drain the microtask checkpoint, and wait
   * until the committed journal sequence stops growing across consecutive host round trips.
   */
  async settle(): Promise<void> {
    let previous = await this.lastRecordSeq();
    let quiet = 0;
    for (let round = 0; round < SETTLE_MAX_ROUNDS; round += 1) {
      await microtaskCheckpoint();
      await this.advanceClock(0);
      const current = await this.lastRecordSeq();
      if (current === previous) {
        quiet += 1;
        if (quiet >= SETTLE_QUIET_ROUNDS) return;
      } else {
        quiet = 0;
        previous = current;
      }
    }
    throw new Error(`the timeline host did not settle after ${String(SETTLE_MAX_ROUNDS)} rounds`);
  }

  // ---- Rin reads -------------------------------------------------------------------------------------

  async rinNow(): Promise<RinNowView> {
    return await this.ownerCall<RinNowView>("rin.now", { limit: 10 });
  }

  async rinBriefingText(): Promise<string> {
    const briefing = await this.ownerCall<BriefingView>("rin.briefing", { agent: RIN_AGENT });
    return briefing.text;
  }

  async agentBriefingText(): Promise<string> {
    const briefing = await this.ownerCall<BriefingView>("agent.briefing", { agent: RIN_AGENT });
    return briefing.text;
  }

  async heldAttention(): Promise<readonly AttentionItemView[]> {
    const list = await this.ownerCall<AttentionListView>("rin.attention.list", {
      status: "held",
      detail: "full",
      limit: 100,
    });
    return list.items ?? [];
  }

  async broughtAttention(): Promise<readonly AttentionItemView[]> {
    const list = await this.ownerCall<AttentionListView>("rin.attention.list", {
      status: "brought",
      detail: "full",
      limit: 100,
    });
    return list.items ?? [];
  }

  async continuityOverview(scope?: string): Promise<ContinuityBoardView> {
    return await this.ownerCall<ContinuityBoardView>(
      "continuity.overview",
      limitForOverview(scope === undefined ? {} : { scope }),
    );
  }

  // ---- Real Continuity drive -------------------------------------------------------------------------

  async enableDistillation(): Promise<void> {
    const view = await this.ownerCall<{ rev: number; config: Record<string, unknown> }>("continuity.distill.config", {});
    await this.ownerCall("continuity.distill.configure", {
      scope: "@host",
      key: randomUUID(),
      rev: view.rev,
      config: {
        ...view.config,
        enabled: true,
        minQuietMs: 1_000,
        global: { ttlMs: null, afterMs: 1_000, leadMs: 0 },
      },
    });
  }

  async reconcile(): Promise<{ scanned: number; updatedSourceIds: string[] }> {
    return await this.controller.reconcile({ isInitialScan: false });
  }

  async tick(): Promise<{ processedJobs: number; capsuleIds: string[] }> {
    const result = await this.controller.tick();
    if (typeof this.controller.flushOutbox === "function") {
      await this.controller.flushOutbox();
    }
    await this.advanceClock(0);
    return result;
  }

  async continuityCycle(): Promise<void> {
    await this.reconcile();
    await this.advanceClock(0);
    await this.tick();
  }

  async pumpContinuity(cycles = 4): Promise<void> {
    for (let index = 0; index < cycles; index += 1) {
      await this.advanceClock(6_000);
      await this.reconcile();
      await this.tick();
    }
    await this.settle();
  }

  // ---- Real sessions and agents ----------------------------------------------------------------------

  async startHumanSession(role: string, prompt: string): Promise<SessionStarted> {
    const started = await this.ownerCall<SessionStarted>("session.start", {
      harness: role,
      prompt,
      cwd: this.cwd,
      context: "owner",
    });
    await this.ownerCall("session.belong", { session: started.ref, to: { kind: "owner" }, source: "explicit" });
    return started;
  }

  async waitForSessionSettled(ref: string): Promise<void> {
    await this.waitFor(
      `the session ${ref} to settle its first turn`,
      async () => {
        const ended = await this.records(["session.turn-ended"]);
        return ended.some((record) => {
          const data = record.data as { readonly session?: unknown };
          return data.session === ref || (typeof data.session === "object" && data.session !== null && JSON.stringify(data.session).includes(ref));
        });
      },
    );
  }

  async startStalledSession(role: string, prompt: string): Promise<SessionStarted> {
    const started = await this.ownerCall<SessionStarted>("session.start", {
      harness: role,
      prompt,
      cwd: this.cwd,
      context: "isolated",
    });
    await this.waitFor(
      `the stalled session ${started.ref} to start`,
      async () => (await this.records(["session.started"])).some((record) => JSON.stringify(record.data).includes(started.ref)),
    );
    return started;
  }

  async makeCommitment(
    text: string,
    dueInMs: number,
    to: string = RIN_AGENT,
  ): Promise<{ readonly id: string }> {
    const due = this.clock.now() + dueInMs;
    return await this.ownerCall<{ readonly id: string }>("commitment.make", {
      text,
      to,
      due,
    });
  }

  // ---- Real Swarm ------------------------------------------------------------------------------------

  async launchSwarm(goal: string): Promise<string> {
    const launched = await this.ownerCall<LaunchResult>("swarm.launch", {
      rootPin: { id: `root-${this.rootLabel}`, rev: 1 },
      profile: "standard",
      goal,
      key: randomUUID(),
    });
    return launched.mission;
  }

  async finishSwarm(mission: string, summaryRef = "art_timeline_summary"): Promise<string> {
    const plan = await this.ownerCall<PlanGetView>("swarm.plan.get", { mission });
    const finished = await this.ownerCall<{ readonly status: string }>("swarm.finish", {
      mission,
      key: randomUUID(),
      summaryRef,
      evidence: ["ev:timeline"],
      planRev: plan.planRev,
    });
    return finished.status;
  }

  async cancelSwarm(mission: string, reason: string): Promise<void> {
    const status = await this.ownerCall<MissionStatusView>("swarm.status", { mission });
    await this.ownerCall("swarm.cancel", {
      mission,
      key: randomUUID(),
      expectedRev: status.rev,
      reason,
    });
  }

  /** Open a real human decision request on an active mission; emits `swarm.decision-changed`. */
  async openSwarmDecision(
    mission: string,
    question: string,
  ): Promise<{ readonly mission: string; readonly rev: number; readonly id: string }> {
    return await this.ownerCall<{ readonly mission: string; readonly rev: number; readonly id: string }>(
      "swarm.decision",
      {
        mission,
        key: randomUUID(),
        question,
        choices: [
          { id: "go-ahead", label: "Go ahead" },
          { id: "hold", label: "Hold" },
        ],
      },
    );
  }

  /** Post a message on the mission board as the owner. */
  async postToSwarm(mission: string, body: string): Promise<void> {
    await this.ownerCall("swarm.post", { mission, key: randomUUID(), channel: "main", body });
  }

  /** Run the real deterministic swarm monitor tick as the host owner. */
  async tickSwarm(mission: string): Promise<{ readonly incidentsOpened: number; readonly incidentsEscalated: number }> {
    return await this.ownerCall<{ readonly incidentsOpened: number; readonly incidentsEscalated: number }>(
      "swarm.tick",
      { mission, epoch: 1, due: this.clock.now() },
    );
  }

  /** Start a non-human isolated session in the pinned Swarm root so it can act as a bound coordinator. */
  async startCoordinatorSession(role = "coder", prompt = "Coordinate the release smoke mission"): Promise<SessionStarted> {
    const started = await this.ownerCall<SessionStarted>("session.start", {
      harness: role,
      prompt,
      cwd: this.swarmRoot,
      context: "isolated",
      visible: { actions: ["swarm.*"] },
    });
    await this.waitFor(
      `the coordinator session ${started.ref} to start`,
      async () => (await this.records(["session.started"])).some((record) => JSON.stringify(record.data).includes(started.ref)),
    );
    return started;
  }

  private async sessionMarkOf(ref: string): Promise<string> {
    const marked = (await this.records(["session.marked"])).findLast(
      (record) => (record.data as { readonly session?: string }).session === ref,
    );
    const mark = (marked?.data as { readonly mark?: string } | undefined)?.mark;
    if (mark === undefined) throw new Error(`no session.marked record with a mark for ${ref}`);
    return mark;
  }

  private async sessionScopeOf(ref: string): Promise<OwnerScope> {
    const mark = await this.sessionMarkOf(ref);
    return this.host.scope(principalOf("session", mark), () => ["*"]);
  }

  private async sessionIdOf(ref: string): Promise<string> {
    const started = (await this.records(["session.started"])).findLast(
      (record) => (record.data as { readonly session?: string }).session === ref,
    );
    const id = (started?.data as { readonly id?: string } | undefined)?.id;
    if (id === undefined) throw new Error(`no session.started record with id for ${ref}`);
    return id;
  }

  /**
   * Start a real active Swarm mission whose coordinator generation is bound to a real live session
   * through the public internal command path (launch autoStartCoordinator, drain, bind-session).
   * Ending that bound coordinator session unexpectedly makes the real projector fail the mission.
   */
  async launchSwarmWithBoundCoordinator(
    goal: string,
    role = "coder",
  ): Promise<{ readonly mission: string; readonly session: SessionStarted; readonly sessionId: string }> {
    const session = await this.startCoordinatorSession(role, "Coordinate the release smoke mission");
    const mark = await this.sessionMarkOf(session.ref);
    const grant = await loadSwarmExternalGrant();
    // The launch grant is global (`m = "*"`), which the table's mission foreign key cannot hold;
    // grant it on the test database connection with foreign keys briefly off, then restore them.
    this.host.db.sqlite.exec("PRAGMA foreign_keys = OFF");
    try {
      grant(this.host.db, { principal: `session:${mark}`, mission: "*", verbs: ["launch"], channel: "*" });
    } finally {
      this.host.db.sqlite.exec("PRAGMA foreign_keys = ON");
    }
    const sessionScope = await this.sessionScopeOf(session.ref);
    const launched = (await sessionScope.call(actionName("swarm.launch"), {
      rootPin: { id: `root-${this.rootLabel}`, rev: 1 },
      profile: "standard",
      goal,
      key: randomUUID(),
      coordinator: "current",
    })) as LaunchResult;
    const sessionId = await this.sessionIdOf(session.ref);
    return { mission: launched.mission, session, sessionId };
  }

  /** End a bound coordinator session unexpectedly; the real projector must fail the mission. */
  async endBoundCoordinatorUnexpectedly(session: SessionStarted, reason: string): Promise<void> {
    await this.ownerCall("session.end", { session: session.ref, reason });
  }

  // ---- Small record helpers ----------------------------------------------------------------------------

  async continuitySignals(): Promise<readonly BoardSignal[]> {
    const board = await this.continuityOverview();
    return board.attention.items;
  }

  async continuityStreams(): Promise<readonly BoardWorkstream[]> {
    const board = await this.continuityOverview();
    return board.streams.items;
  }
}

function limitForOverview(extra: Record<string, unknown>): Record<string, unknown> {
  return { limit: 10, ...extra };
}

// ---- Rin agent notification parsing --------------------------------------------------------------------

export interface OccasionNotice {
  readonly occasion: string;
  readonly kind: string;
  readonly text: string;
}

/**
 * Parse the real `rin.attend` notification Rin's plugin sends when a new occasion opens.
 * Returns undefined for any other agent turn (a held commitment fact, a brought summary, ...).
 */
export function occasionNotice(promptText: string): OccasionNotice | undefined {
  const header = /Something happened \(occasion ([^,\s]+), ([^)\s]+)\): /.exec(promptText);
  if (header === null) return undefined;
  if (!/Decide with rin\.attend on \{ kind: "occasion", occasion: "/.test(promptText)) return undefined;
  const rest = promptText.slice(header.index + header[0].length);
  const end = rest.indexOf("\n\n");
  return {
    occasion: header[1]!,
    kind: header[2]!,
    text: (end === -1 ? rest : rest.slice(0, end)).trim(),
  };
}

// ---- Section parsing for rin.briefing ----------------------------------------------------------------

export const INTERRUPTED_HEADER = "Interrupted Continuity workstreams:";
export const ACTIVE_HEADER = "Active Continuity workstreams:";
export const SIGNALS_HEADER = "Visible Continuity signals:";

export function sectionText(briefing: string, header: string, allHeaders: readonly string[]): string {
  const start = briefing.indexOf(header);
  if (start === -1) return "";
  const from = start + header.length;
  let end = briefing.length;
  for (const other of allHeaders) {
    if (other === header) continue;
    const at = briefing.indexOf(other, from);
    if (at !== -1 && at < end) end = at;
  }
  return briefing.slice(from, end);
}

export function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + Math.max(1, needle.length);
  }
}

// ---- Strict Scoreboard regression controls -------------------------------------------------------------

/**
 * Assert that the actual snapshot matches the baseline exactly (no regressions, removals, or
 * added failures) and prove the strict diff detects injected regressions, removals, and new
 * failures while staying byte-stable in JSON and Markdown.
 */
export function assertStrictScoreboardRegression(
  baseline: ScoreboardSnapshot,
  scoreboard: Scoreboard,
): ScoreboardDiff {
  const actual = scoreboard.snapshot();
  const clean = diffScoreboards(baseline, actual);
  expect(clean.verdict.reasons).toEqual([]);
  expect(clean.verdict.ok).toBe(true);
  expect(clean.counts.regressed).toBe(0);
  expect(clean.counts.removed).toBe(0);
  expect(clean.counts.improved).toBe(0);
  expect(clean.counts.added).toBe(0);
  expect(clean.counts.unchanged).toBe(baseline.cases.length);

  const first = actual.cases[0];
  if (first === undefined) throw new Error("the scoreboard recorded no cases");

  // Negative control 1: one passing case regresses.
  const regressed: ScoreboardSnapshot = {
    ...actual,
    cases: actual.cases.map((entry) =>
      entry.id === first.id && entry.suite === first.suite ? { ...entry, outcome: "fail" as const } : entry,
    ),
  };
  const regressedDiff = diffScoreboards(baseline, regressed);
  expect(regressedDiff.verdict.ok).toBe(false);
  expect(regressedDiff.counts.regressed).toBe(1);
  expect(regressedDiff.verdict.regressions.map((entry) => entry.id)).toEqual([first.id]);
  expect(regressedDiff.verdict.reasons.some((reason) => reason.startsWith(`regressed: ${first.suite}/${first.id}`))).toBe(true);

  // Negative control 2: a baseline case disappears.
  const removed: ScoreboardSnapshot = {
    ...actual,
    cases: actual.cases.filter((entry) => !(entry.id === first.id && entry.suite === first.suite)),
  };
  const removedDiff = diffScoreboards(baseline, removed);
  expect(removedDiff.verdict.ok).toBe(false);
  expect(removedDiff.counts.removed).toBe(1);
  expect(removedDiff.verdict.reasons.some((reason) => reason.startsWith(`removed: ${first.suite}/${first.id}`))).toBe(true);

  // Negative control 3: a newly added case fails.
  const addedFailure: ScoreboardSnapshot = {
    ...actual,
    cases: [...actual.cases, { id: "injected-new-failure", suite: first.suite, outcome: "fail" as const }],
  };
  const addedDiff = diffScoreboards(baseline, addedFailure);
  expect(addedDiff.verdict.ok).toBe(false);
  expect(addedDiff.verdict.addedFailures.map((entry) => entry.id)).toEqual(["injected-new-failure"]);
  expect(addedDiff.counts.added).toBe(1);

  // Stable rendering: same snapshots give the same JSON and Markdown bytes.
  const jsonA = renderScoreboardJson(regressedDiff);
  const jsonB = renderScoreboardJson(diffScoreboards(baseline, regressed));
  expect(jsonA).toBe(jsonB);
  const markdownA = renderScoreboardMarkdown(regressedDiff);
  const markdownB = renderScoreboardMarkdown(diffScoreboards(baseline, regressed));
  expect(markdownA).toBe(markdownB);
  expect(JSON.parse(jsonA).verdict.ok).toBe(false);
  expect(markdownA).toContain("Verdict: FAIL");
  expect(markdownA).toContain(`| ${first.suite} | ${first.id} | regressed | pass | fail |`);

  return clean;
}
