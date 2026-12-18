/**
 * Opt-in hybrid live mode. By default `bun test` runs only the deterministic actor harness and
 * never reaches a paid model. A developer can opt in by setting `NIWA_LIVE=1` and injecting a
 * live HarnessBinding for a role from a preload that imports `injectLiveBinding` from support.ts.
 */

import { expect, test } from "bun:test";

import type { ActorFunction } from "@niwa-labs/niwa/testing";
import { TimelineWorld, hybridLiveEnabled, injectedLiveBindings, localMoment } from "./support.ts";

const actor: ActorFunction = async () => ({ text: "deterministic actor reply" });

test.skipIf(!hybridLiveEnabled())(
  "hybrid live mode routes an injected binding through the same real stack",
  async () => {
    const binding = injectedLiveBindings().main;
    if (binding === undefined) {
      throw new Error(
        "NIWA_LIVE=1 requires an injected binding for role \"main\": call injectLiveBinding(\"main\", binding) from a preload before tests start",
      );
    }
    const world = await TimelineWorld.open({
      start: localMoment(2026, 11, 24, 9, 0),
      roles: { main: actor, coder: actor },
      liveBindings: { main: binding },
      rootLabel: "atlas",
      cwd: "/tmp/atlas",
    });
    try {
      expect(world.usingLiveBinding).toBe(true);
      expect(String(world.router.instanceOf("main").id)).toBe("main");
      const started = await world.startHumanSession("main", "Hybrid live smoke check");
      expect(started.ref.startsWith("main ")).toBe(true);
      await world.waitFor(
        "the live harness session to be recorded",
        async () => (await world.records(["session.started"])).some((record) => JSON.stringify(record.data).includes(started.ref)),
      );
    } finally {
      await world.dispose();
    }
  },
  120_000,
);
