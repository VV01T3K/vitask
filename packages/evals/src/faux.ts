import { scripted } from "@vitask/coach";

import type { EvalCase } from "./types.ts";

/** A model that gives the case's scripted text, or `override`, for tests that feed a deliberately bad one. */
export const fauxCoach = (override?: string) => (testCase: EvalCase) =>
  scripted(() => override ?? testCase.faux ?? "", "coach");

export const fauxJudge = scripted(
  () => '{"score": 5, "reason": "Scripted faux verdict."}',
  "judge",
);
