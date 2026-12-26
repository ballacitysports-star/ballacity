import { describe, expect, it } from "vitest";
import { TeamInput, TeamPatch } from "./teams.functions";

const terms = { cancel_cutoff_min: 1440, refund_rule: "before_start", late_refund_pct: 25 };

describe("what the server accepts for a team or trainer page", () => {
  it("keeps a trainer's terms, in a change and on a new page", () => {
    expect(TeamPatch.parse({ id: "c-1", ...terms })).toMatchObject(terms);
    const page = { id: "c-1", kind: "coach", name: "Sam Rivera", handle: "@samrivera" };
    expect(TeamInput.parse({ ...page, ...terms })).toMatchObject(terms);
  });

  // Any other field in the result would replace what is stored.
  it("adds nothing to a change, so everything else on the page stays", () => {
    expect(TeamPatch.parse({ id: "c-1" })).toEqual({ id: "c-1" });
  });

  // The same limits as the checks on the table (20261008120000 and 20261008140000).
  it.each([
    { cancel_cutoff_min: -1 },
    { cancel_cutoff_min: 10081 },
    { cancel_cutoff_min: 90.5 },
    { refund_rule: "never" },
    { late_refund_pct: -1 },
    { late_refund_pct: 101 },
  ])("refuses %j", (bad) => {
    expect(TeamPatch.safeParse({ id: "c-1", ...bad }).success).toBe(false);
  });

  it.each([{ cancel_cutoff_min: 0 }, { cancel_cutoff_min: 10080 }, { late_refund_pct: 100 }])(
    "accepts %j",
    (edge) => {
      expect(TeamPatch.parse({ id: "c-1", ...edge })).toMatchObject(edge);
    },
  );
});
