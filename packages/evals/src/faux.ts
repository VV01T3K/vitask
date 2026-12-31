import { scripted } from "@vitask/coach";

import { textJudge } from "./judge.ts";
import type { EvalCase } from "./types.ts";

/** A model that gives the case's scripted text, or `override`, for tests that feed a deliberately bad one. */
export const fauxCoach = (override?: string) => (testCase: EvalCase) =>
  scripted(() => override ?? testCase.faux ?? "", "coach");

export const fauxJudgeModel = scripted(
  () => '{"score": 5, "reason": "Scripted faux verdict."}',
  "judge",
);
export const fauxJudge = textJudge(fauxJudgeModel);
