import { describe, expect, it } from "vitest";
import { isCompleteRoster, rosterChanges, rosterNewsText } from "./roster-news";

const p = (userId: string, displayName = userId) => ({ userId, displayName });
const ids = (...list: string[]) => new Set(list);

describe("isCompleteRoster", () => {
  const base = { roster: [], answerIds: null, viewerId: "me", isHost: false };

  it("nothing is complete before the roster has answered once, for the host either", () => {
    expect(isCompleteRoster(base)).toBe(false);
    expect(isCompleteRoster({ ...base, isHost: true })).toBe(false);
  });

  it("the host's answered list is complete, an empty one too", () => {
    expect(isCompleteRoster({ ...base, isHost: true, answerIds: ids() })).toBe(true);
  });

  it("a player's list is complete once they are in both the answer and the list", () => {
    const roster = [p("me"), p("a")];
    expect(isCompleteRoster({ ...base, roster, answerIds: ids("me", "a") })).toBe(true);
    // Their own row arrives first; the rest of the roster becomes readable with it, one read later.
    expect(isCompleteRoster({ ...base, roster: [p("me")], answerIds: ids() })).toBe(false);
    // They left: the list no longer has them.
    expect(isCompleteRoster({ ...base, roster: [p("a")], answerIds: ids("me", "a") })).toBe(false);
  });

  it("a visitor's list, which reads as empty, is not", () => {
    expect(isCompleteRoster({ ...base, answerIds: ids() })).toBe(false);
    expect(isCompleteRoster({ ...base, viewerId: null, answerIds: ids() })).toBe(false);
  });
});

describe("rosterChanges", () => {
  it("finds who came and how many went", () => {
    expect(rosterChanges(ids("a", "b"), [p("b"), p("c", "Cam")], ids())).toEqual({
      joined: ["Cam"],
      left: 1,
    });
    expect(rosterChanges(ids("a"), [p("a")], ids())).toEqual({ joined: [], left: 0 });
  });

  it("leaves out the viewer and whoever is excepted, both ways", () => {
    expect(rosterChanges(ids("a", "gone"), [p("a"), p("me")], ids("me", "gone"))).toEqual({
      joined: [],
      left: 0,
    });
  });
});

describe("rosterNewsText", () => {
  it.each([
    [["Sam"], 0, "Sam joined the game"],
    [["Sam", "Alex"], 0, "Sam and Alex joined the game"],
    [["Sam", "Alex", "Kim"], 0, "3 players joined the game"],
    [[], 1, "A player left the game"],
    [[], 2, "2 players left the game"],
    [["Sam"], 1, "Sam joined and 1 player left"],
    [["Sam", "Alex"], 3, "Sam and Alex joined and 3 players left"],
    // A hidden profile reads "Player" to everyone: a name, but not one to put in a sentence.
    [["Player"], 0, "A player joined the game"],
    [["Player", "Player"], 0, "2 players joined the game"],
    [["Player", "Sam"], 0, "Sam and another player joined the game"],
    [["Player"], 2, "A player joined and 2 players left"],
  ])("%j and %i left: %s", (joined, left, text) => {
    expect(rosterNewsText({ joined, left })).toBe(text);
  });

  it("says nothing when nothing changed", () => {
    expect(rosterNewsText({ joined: [], left: 0 })).toBeNull();
  });
});
