/**
 * Trusted browser UI bundle for `@niwa-labs/niwa-rin`: Rin's Studio screens exported via `defineScreen`.
 */

import { defineScreen, type UiModuleBundle } from "@niwa-labs/niwa/ui";

import { RinAttentionScreen, type RinAttentionParams } from "./attention-screen.tsx";
import { RinCasesScreen, type RinCasesParams } from "./cases-screen.tsx";
import { RinCharterScreen, type RinCharterParams } from "./charter-screen.tsx";
import { RinInboxScreen, type RinInboxParams } from "./inbox-screen.tsx";
import { RinNowScreen, type RinNowParams } from "./now-screen.tsx";

export const rinNowScreen = defineScreen<RinNowParams>({
  id: "rin.now",
  title: "Rin Now",
  layouts: ["full", "pane", "card"],
  component: RinNowScreen,
});

export const rinAttentionScreen = defineScreen<RinAttentionParams>({
  id: "rin.attention",
  title: "Rin Attention",
  layouts: ["full", "pane", "card"],
  component: RinAttentionScreen,
});

export const rinInboxScreen = defineScreen<RinInboxParams>({
  id: "rin.inbox",
  title: "Rin Inbox",
  layouts: ["full", "pane"],
  component: RinInboxScreen,
});

export const rinCasesScreen = defineScreen<RinCasesParams>({
  id: "rin.cases",
  title: "Rin Cases",
  layouts: ["full", "pane"],
  component: RinCasesScreen,
});

export const rinCharterScreen = defineScreen<RinCharterParams>({
  id: "rin.charter",
  title: "Rin Charter",
  layouts: ["full", "pane"],
  component: RinCharterScreen,
});

export const rinUiModule: UiModuleBundle = {
  id: "rin",
  screens: {
    "rin.now": rinNowScreen,
    "rin.attention": rinAttentionScreen,
    "rin.inbox": rinInboxScreen,
    "rin.cases": rinCasesScreen,
    "rin.charter": rinCharterScreen,
  },
};

export default rinUiModule;

export {
  RinAttentionScreen,
  RinCasesScreen,
  RinCharterScreen,
  RinInboxScreen,
  RinNowScreen,
  type RinAttentionParams,
  type RinCasesParams,
  type RinCharterParams,
  type RinInboxParams,
  type RinNowParams,
};
export * from "./view.ts";
