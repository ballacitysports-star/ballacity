import { describe, expect, it } from "vitest";
import {
  buildQuickPost,
  levelQuestion,
  postTravelKm,
  quickDateKey,
  quickDefaults,
  quickSportOptions,
} from "./quick-availability";
import { SPORTS } from "./sample-data";
import { orderSportsByPriority } from "./sport-hubs";

const profile = {
  sports: [{ name: "Basketball", level: { system: "Level", tier: "Rec League" } }],
  city: "Buford, GA",
};
// Tuesday 17 November 2026, 10:00 local time.
const tuesdayMorning = new Date(2026, 10, 17, 10, 0);

describe("quickDefaults", () => {
  it("prefills the profile's sport and city, pickup, this evening", () => {
    expect(quickDefaults(profile, tuesdayMorning)).toEqual({
      sport: "Basketball",
      day: "today",
      timeId: "evening",
      weekly: false,
      intents: ["pickup"],
      city: "Buford, GA",
    });
  });

  it("late at night it suggests tomorrow", () => {
    expect(quickDefaults(profile, new Date(2026, 10, 17, 21, 30)).day).toBe("tomorrow");
  });

  it("with no profile: basketball, no city", () => {
    expect(quickDefaults(null, tuesdayMorning)).toMatchObject({ sport: "Basketball", city: "" });
  });
});

describe("postTravelKm", () => {
  it("is the distance the member chose, in whole kilometres", () => {
    expect(postTravelKm(10)).toBe(16);
    expect(postTravelKm(50)).toBe(80);
  });

  it("is 25 miles where nobody chose: none, setup's old untouched 15 km, or any distance", () => {
    for (const mi of [null, undefined, 0, 9, 12500]) expect(postTravelKm(mi)).toBe(40);
  });
});

describe("buildQuickPost", () => {
  const base = quickDefaults(profile, tuesdayMorning);

  it("this evening: one dated slot with the profile's level", () => {
    const r = buildQuickPost(base, profile, tuesdayMorning);
    expect(r).toEqual({
      ok: true,
      payload: {
        sports: ["Basketball"],
        skill_level: "Rec League",
        skill_levels: { Basketball: "Rec League" },
        looking_for: ["pickup"],
        time_slots: [{ date: "2026-11-17", start: "17:00", end: "22:00" }],
        city: "Buford, GA",
        travel_radius_km: 40,
      },
    });
  });

  it("tomorrow morning", () => {
    const r = buildQuickPost(
      { ...base, day: "tomorrow", timeId: "morning" },
      profile,
      tuesdayMorning,
    );
    expect(r.ok && r.payload.time_slots).toEqual([
      { date: "2026-11-18", start: "06:00", end: "11:00" },
    ]);
  });

  it("every week: a weekday slot for the chosen day (Tuesday = 2)", () => {
    const r = buildQuickPost({ ...base, weekly: true }, profile, tuesdayMorning);
    expect(r.ok && r.payload.time_slots).toEqual([{ weekday: 2, start: "17:00", end: "22:00" }]);
  });

  it("a picked date", () => {
    expect(quickDateKey({ date: "2026-11-21" }, tuesdayMorning)).toBe("2026-11-21");
    const r = buildQuickPost({ ...base, day: { date: "2026-11-21" } }, profile, tuesdayMorning);
    expect(r.ok && r.payload.time_slots).toEqual([
      { date: "2026-11-21", start: "17:00", end: "22:00" },
    ]);
  });

  it("refuses a time that has already passed today, but not every week", () => {
    const evening = new Date(2026, 10, 17, 19, 0);
    const r = buildQuickPost({ ...base, timeId: "morning" }, profile, evening);
    expect(r).toEqual({
      ok: false,
      error: "Morning has already passed today. Pick another time or day.",
    });
    expect(buildQuickPost({ ...base, timeId: "morning", weekly: true }, profile, evening).ok).toBe(
      true,
    );
  });

  it("refuses a past date and an unknown time", () => {
    expect(
      buildQuickPost({ ...base, day: { date: "2026-11-01" } }, profile, tuesdayMorning),
    ).toEqual({
      ok: false,
      error: "Pick today or a later day.",
    });
    expect(buildQuickPost({ ...base, timeId: "nope" }, profile, tuesdayMorning).ok).toBe(false);
  });

  it("the travel radius is a whole number of kilometres, as the database column requires", () => {
    const r = buildQuickPost(base, profile, tuesdayMorning);
    expect(r.ok && Number.isInteger(r.payload.travel_radius_km)).toBe(true);
  });

  it("a sport without a profile level is open to all levels; no city saves none", () => {
    const r = buildQuickPost({ ...base, sport: "Soccer", city: "  " }, profile, tuesdayMorning);
    expect(r.ok && r.payload).toMatchObject({
      sports: ["Soccer"],
      skill_level: "All Levels",
      city: null,
    });
  });
});

describe("quickSportOptions", () => {
  const ALL = orderSportsByPriority(SPORTS).map((s) => s.name);

  it("a member who is not being asked sees their own sports only, as before", () => {
    expect(quickSportOptions(["Soccer", "Tennis"], null)).toEqual(["Soccer", "Tennis"]);
  });

  it("no sport and no question: Basketball, as the sheet always offered", () => {
    expect(quickSportOptions([], null)).toEqual(["Basketball"]);
    expect(quickSportOptions(["", ""], null)).toEqual(["Basketball"]);
  });

  it("when the sheet asks: every sport, Basketball first", () => {
    const options = quickSportOptions([], ALL);
    expect(options[0]).toBe("Basketball");
    expect(options).toHaveLength(SPORTS.length);
    expect(new Set(options).size).toBe(SPORTS.length);
  });

  it("when the sheet asks: the member's own sports come first, each sport once", () => {
    const options = quickSportOptions(["Tennis", "Soccer", "Tennis"], ALL);
    expect(options.slice(0, 3)).toEqual(["Tennis", "Soccer", "Basketball"]);
    expect(options).toHaveLength(SPORTS.length);
    expect(options.filter((s) => s === "Tennis")).toHaveLength(1);
  });
});

describe("levelQuestion", () => {
  it("asks for the sport's level by name, and says where the answer goes", () => {
    expect(levelQuestion("Basketball")).toEqual({
      ask: "What's your basketball level?",
      missing: "Add your basketball level to post.",
      help: "Pick one or more. We'll save it to your profile.",
    });
  });

  it("running is a pace", () => {
    expect(levelQuestion("Running")).toMatchObject({
      ask: "What's your running pace?",
      missing: "Add your running pace to post.",
    });
  });

  it("does not say twice that more than one may be picked, where the scale's own hint says so", () => {
    for (const sport of ["Baseball", "Softball", "Football"]) {
      expect(levelQuestion(sport).help).toBe("We'll save it to your profile.");
    }
    for (const sport of ["Basketball", "Soccer", "Tennis", "Pickleball", "Volleyball", "Running"]) {
      expect(levelQuestion(sport).help).toBe("Pick one or more. We'll save it to your profile.");
    }
  });

  it("every sport in the list gets a question", () => {
    for (const s of SPORTS) {
      const q = levelQuestion(s.name);
      expect(q.ask).toMatch(/^What's your .+ (level|pace)\?$/);
      expect(q.missing).toMatch(/^Add your .+ (level|pace) to post\.$/);
    }
  });
});
