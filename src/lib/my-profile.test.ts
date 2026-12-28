import { describe, expect, it } from "vitest";
import type { SportEntry } from "@/components/profile/ProfileSportsFields";
import { profileFromRow } from "@/lib/my-profile";

const rec = { system: "Level", tier: "Rec League" };
const school = { system: "Level", tier: "High School" };

/** The sports of a stored row, for a browser that has `own` in its copy. */
const sports = (sport: string | null, levels: Record<string, unknown>, own?: SportEntry[]) =>
  profileFromRow({ sport, sport_levels: levels } as never, own).sports;

describe("the sports of a stored profile", () => {
  // Positions, and sports without a level behind the first, are only in the browser they were picked in.
  const own: SportEntry[] = [
    { name: "Soccer", level: rec, positions: ["Goalkeeper"] },
    { name: "Basketball", level: school },
    { name: "Tennis", level: null },
  ];

  it("are this browser's own while they are what is stored, in whatever order the levels come back", () => {
    const four: SportEntry[] = [...own, { name: "Football", level: rec }];
    // As Postgres keeps an object: the shortest name first.
    const levels = {
      Soccer: rec,
      Football: rec,
      Basketball: { tier: "High School", system: "Level" },
    };
    expect(sports("Soccer", levels, four)).toEqual(four);
  });

  it("are the stored ones once another device has changed them, with the positions known here", () => {
    const goalkeeper = { name: "Soccer", level: rec, positions: ["Goalkeeper"] };
    const basketball = { name: "Basketball", level: school };
    // Another first sport.
    expect(sports("Basketball", { Soccer: rec, Basketball: school }, own)).toEqual([
      basketball,
      goalkeeper,
    ]);
    // Another level.
    expect(sports("Soccer", { Soccer: school, Basketball: school }, own)).toEqual([
      { ...goalkeeper, level: school },
      basketball,
    ]);
    // One sport less, one more.
    expect(sports("Soccer", { Soccer: rec }, own)).toEqual([goalkeeper]);
    expect(sports("Soccer", { Soccer: rec, Football: rec, Basketball: school }, own)).toEqual([
      goalkeeper,
      { name: "Football", level: rec },
      basketball,
    ]);
  });

  it("start with the first sport, also without a level", () => {
    expect(sports("Tennis", { Soccer: rec })).toEqual([
      { name: "Tennis", level: null },
      { name: "Soccer", level: rec },
    ]);
    expect(sports(null, { Soccer: rec })).toEqual([{ name: "Soccer", level: rec }]);
    expect(sports(null, {})).toEqual([]);
  });
});
