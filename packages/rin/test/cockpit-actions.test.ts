// The plugin offers Rin's trusted UI module, domain sources, and glance slices to the surface host
// (and no longer offers the legacy COCKPIT_MODULE).

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { agents } from "@niwa-labs/niwa/agent";
import { actionName } from "@niwa-labs/niwa/core";
import { memory } from "@niwa-labs/niwa-memory";
import { plugin } from "@niwa-labs/niwa/plugin";
import { requests } from "@niwa-labs/niwa/requests";
import {
  GLANCE_SLICE,
  SURFACE_SOURCE,
  UI_MODULE,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { createNiwa, messages, sessions, tempHome, timers } from "@niwa-labs/niwa/testing";
import { RunFinished, RunStarted } from "@niwa-labs/niwa/workflow/records";

import { rinPlugin } from "../src/plugin.ts";
import rinUiModule from "../src/ui/index.tsx";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("the plugin offers its trusted UI module and surface slices instead of legacy cockpit", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());
  const niwa = createNiwa({ home: home.path });
  cleanups.push(() => niwa.close());
  const bind = () => undefined;

  const offeredSources: Source[] = [];
  const offeredSlices: SliceSpec[] = [];
  const offeredUiModules: UiModule[] = [];

  niwa.use(
    agents(),
    sessions({ harnesses: [] }),
    timers([]),
    plugin("workflow", (api) => api.declare(RunStarted, RunFinished)),
    messages({ bind }),
    requests({ bind }),
    memory({ bind }),
    rinPlugin({ bind, harness: "claude" }),
    plugin("surface", (api) => {
      offeredSources.push(...api.offers(SURFACE_SOURCE).filter((o) => String(o.plugin) === "rin").map((o) => o.value));
      offeredSlices.push(...api.offers(GLANCE_SLICE).filter((o) => String(o.plugin) === "rin").map((o) => o.value));
      offeredUiModules.push(...api.offers(UI_MODULE).filter((o) => String(o.plugin) === "rin").map((o) => o.value));
    }),
  );
  await niwa.serve();

  // Legacy niwa.cockpit.catalog action is completely removed from host.
  await expect(niwa.call(actionName("niwa.cockpit.catalog"), {})).rejects.toThrow(/unknown action/i);

  // Surface sources & slices are offered.
  const expectedIds = ["rin.attention", "rin.cases", "rin.inbox", "rin.proposals", "rin.quiet"];
  expect(offeredSources.map((s) => s.id).sort()).toEqual(expectedIds);
  expect(offeredSlices.map((s) => s.id).sort()).toEqual(expectedIds);

  // Trusted UI_MODULE manifest matches the actual src/ui/index.tsx bundle.
  expect(offeredUiModules).toHaveLength(1);
  const uiMod = offeredUiModules[0]!;
  expect(uiMod.id).toBe("rin");
  expect(uiMod.entry.endsWith("/src/ui/index.tsx")).toBe(true);
  expect(existsSync(uiMod.entry)).toBe(true);
  expect(uiMod.screens.map((s) => s.id).sort()).toEqual(Object.keys(rinUiModule.screens).sort());
});
