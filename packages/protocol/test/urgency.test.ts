import { describe, expect, it } from "bun:test";

import { addDays, dayOf, daysUntil, urgencyOf } from "../src/index.ts";

describe("days", () => {
  it("begin at midnight where the user is", () => {
    const at = Date.UTC(2026, 11, 31, 23, 30);
    expect(dayOf(at, "UTC")).toBe("2026-12-31");
    expect(dayOf(at, "Europe/Warsaw")).toBe("2027-01-01");
    expect(dayOf(at, "America/New_York")).toBe("2026-12-31");
  });

  it("are counted across a year and a clock change", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysUntil("2027-04-01", "2027-03-25")).toBe(7);
    expect(daysUntil("2026-12-30", "2027-01-01")).toBe(-2);
  });
});

describe("the urgency of a task", () => {
  const auto = { urgency: null };
  const today = "2027-01-05";
  const due = (dueOn: string) => urgencyOf(auto, { urgency: "someday", dueOn }, today);

  it("is what the user chose, else the day it names, else the guess", () => {
    const timing = { urgency: "now", dueOn: "2027-01-05" } as const;
    expect(urgencyOf({ urgency: "someday" }, timing, today)).toBe("someday");
    expect(urgencyOf(auto, { urgency: "someday", dueOn: null }, today)).toBe("someday");
    expect(urgencyOf(auto, undefined, today)).toBe("soon");
  });

  it("is now from the day before on", () => {
    expect([due("2027-01-07"), due("2027-01-06"), due("2027-01-04")]).toEqual([
      "soon",
      "now",
      "now",
    ]);
  });
});
