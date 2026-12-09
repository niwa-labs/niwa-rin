// The plugin offers Rin's page to the cockpit.

import { afterEach, expect, test } from "bun:test";

import { agents } from "@niwa-labs/agent";
import { actionName } from "@niwa-labs/core";
import { memory } from "@niwa-labs/memory";
import { requests } from "@niwa-labs/requests";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, messages, sessions, tempHome, timers } from "@niwa-labs/testing";
import { RunFinished, RunStarted } from "@niwa-labs/workflow/records";

import { rinPlugin } from "../src/plugin.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("the plugin offers her page to the cockpit", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());
  const niwa = createNiwa({ home: home.path });
  cleanups.push(() => niwa.close());
  const bind = () => undefined;
  niwa.use(
    agents(),
    sessions({ harnesses: [] }),
    timers([]),
    plugin("workflow", (api) => api.declare(RunStarted, RunFinished)),
    messages({ bind }),
    requests({ bind }),
    memory({ bind }),
    rinPlugin({ bind, harness: "claude" }),
  );
  await niwa.serve();
  const catalog = (await niwa.call(actionName("niwa.cockpit.catalog"), {})) as { modules: Array<{ id: string; package: string }> };
  expect(catalog.modules.map((one) => one.id)).toContain("rin");
});
