import { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import { record } from "@niwa-labs/niwa/core";
import type { RecordGuard } from "@niwa-labs/niwa/core";
import { z } from "zod";

import { CaseId, CaseKey, CaseReason, CaseSignal, CaseTrack, rinCaseClose, rinCaseList, rinCaseTrack } from "./actions.ts";
export { CaseId, CaseSignal, rinCaseClose, rinCaseList, rinCaseTrack };

const Reason = CaseReason;

function stateChange(needed: "new" | "open", next: "open" | "closed"): RecordGuard<{ case: CaseId }, "new" | "open" | "closed"> {
  return {
    group: "rin.case",
    key: (data) => data.case,
    initial: () => "new",
    admit: (state) => state === needed ? undefined : { code: "case-changed", reason: `The case is ${state}` },
    fold: () => next,
  };
}

export const CaseTracked = record("rin.case.tracked", CaseTrack.extend({ case: CaseId, by: TurnAuthor }), {
  providerOnly: "rin",
  guard: stateChange("new", "open"),
});
export const CaseClosed = record("rin.case.closed", CaseKey.extend({
  by: TurnAuthor,
  reason: Reason.optional(),
  signalRecord: z.string().min(1).optional(),
}), { providerOnly: "rin", guard: stateChange("open", "closed") });
