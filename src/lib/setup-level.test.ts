import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lacksLevel, levelIntro, levelPromptText, shouldAskForLevel } from "./setup-level";

/**
 * Setup and the level: what setup says a level is for, and the one time Continue stops for it. Nothing here is a
 * requirement: a player can always go on without a level.
 */
const REC = { system: "Level", tier: "Rec League" };

describe("lacksLevel", () => {
  it("is true with no sport, and with sports that have no level", () => {
    expect(lacksLevel([])).toBe(true);
    expect(lacksLevel([{ name: "Basketball" }, { name: "Soccer", level: null }])).toBe(true);
    expect(lacksLevel([{ name: "Basketball", level: { system: "Level", tier: "" } }])).toBe(true);
  });
  it("is false as soon as one sport has one", () => {
    expect(lacksLevel([{ name: "Basketball" }, { name: "Soccer", level: REC }])).toBe(false);
  });
});

describe("shouldAskForLevel", () => {
  const base = {
    isPlayer: true,
    onSportsStep: true,
    sports: [{ name: "Basketball" }],
    asked: false,
  };
  it("a player leaving Sports without a level is asked", () => {
    expect(shouldAskForLevel(base)).toBe(true);
    expect(shouldAskForLevel({ ...base, sports: [] })).toBe(true);
  });
  it("only once", () => {
    expect(shouldAskForLevel({ ...base, asked: true })).toBe(false);
  });
  it("not with a level, not on another step, and never a team, gym, trainer or guardian", () => {
    expect(shouldAskForLevel({ ...base, sports: [{ name: "Basketball", level: REC }] })).toBe(
      false,
    );
    expect(shouldAskForLevel({ ...base, onSportsStep: false })).toBe(false);
    expect(shouldAskForLevel({ ...base, isPlayer: false })).toBe(false);
  });
});

describe("levelIntro", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 10, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  const NEED = "You need a level in one sport to post when you're free.";

  it("tells an adult that hosts use the level to invite them", () => {
    expect(levelIntro("1990-01-01")).toBe(`Hosts use your level to invite you. ${NEED}`);
    // 18 today.
    expect(levelIntro("2008-06-10")).toBe(`Hosts use your level to invite you. ${NEED}`);
  });

  it("does not promise that to a younger member, whose posts reach few hosts", () => {
    expect(levelIntro("2008-06-11")).toBe(NEED);
    expect(levelIntro("2012-03-01")).toBe(NEED);
  });

  it("nobody is taken for an adult without a birthday", () => {
    expect(levelIntro("")).toBe(NEED);
    expect(levelIntro(null)).toBe(NEED);
    expect(levelIntro(undefined)).toBe(NEED);
    expect(levelIntro("not a date")).toBe(NEED);
  });
});

describe("levelPromptText", () => {
  it("names the first sport's level", () => {
    expect(levelPromptText([{ name: "Basketball" }, { name: "Soccer" }])).toBe(
      "Add your basketball level to post when you're free.",
    );
    expect(levelPromptText([{ name: "Running" }])).toBe(
      "Add your running pace to post when you're free.",
    );
  });
  it("with no sport picked it asks for both", () => {
    expect(levelPromptText([])).toBe("Pick a sport and your level to post when you're free.");
  });
});
