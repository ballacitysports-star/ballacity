// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameUnconfirmedError } from "./game-publish";
import { idsForGames, loadPublishTries, publishOnce } from "./publish-tries";

/** The choice of ids and what is kept on the device. The form's own use: create-route-publish-tries.test.tsx. */

const ZONE = "America/Chicago";
const WHERE = { sport: "Basketball", location: "Court" };
const plan = (startIso: string) => ({ startIso, timezone: ZONE });
const game = (date: string) => ({ date, timezone: ZONE, ...WHERE });
const unknown = async () => {
  throw new GameUnconfirmedError();
};
type Tries = ReturnType<typeof loadPublishTries>;
/** Send a game with an outcome that can't be told, and return its id. */
async function unclear(tries: Tries, date: string): Promise<string> {
  const id = idsForGames({ userId: "x", list: [] }, [plan(date)], WHERE)[0]!;
  await publishOnce(tries, id, game(date), unknown).catch(() => {});
  return id;
}

// 6 pm and 9 pm on 2 January in Chicago, which are on two days in UTC; then the 3rd and the 9th.
const DAY2 = "2030-01-03T00:00:00.000Z";
const DAY2_EVENING = "2030-01-02T20:00:00.000Z";
const DAY3 = "2030-01-04T00:00:00.000Z";
const DAY9 = "2030-01-10T00:00:00.000Z";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("idsForGames", () => {
  it("the same start first, over all days, then the same calendar day in the game's own zone", async () => {
    const tries = loadPublishTries("u1");
    const second = await unclear(tries, DAY2);
    const third = await unclear(tries, DAY3);
    expect(idsForGames(tries, [plan(DAY2_EVENING), plan(DAY3)], WHERE)).toEqual([second, third]);
    // The exact one gets it, though the other is on that day and comes first.
    const [fresh, exact] = idsForGames(
      loadPublishTries("u1"),
      [plan(DAY2_EVENING), plan(DAY2)],
      WHERE,
    );
    expect(exact).toBe(second);
    expect([second, third]).not.toContain(fresh);
  });

  it("a try left over goes to a moved game only on the visit that made it, the oldest first", async () => {
    const tries = loadPublishTries("u1");
    const second = await unclear(tries, DAY2);
    const third = await unclear(tries, DAY3);
    expect(idsForGames(loadPublishTries("u1"), [plan(DAY9)], WHERE)).not.toContain(second);
    expect(idsForGames(tries, [plan(DAY9)], WHERE)).toEqual([second]);
    expect(idsForGames(tries, [plan(DAY3), plan(DAY9)], WHERE)).toEqual([third, second]);
  });

  it("new ids of one press all differ, also when they come out equal", () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random")
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.5)
      .mockReturnValue(0.25);
    const ids = idsForGames(loadPublishTries("u1"), [plan(DAY2), plan(DAY3)], WHERE);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("what is kept", () => {
  it("only what is unresolved, for a week, and what another tab saved stays", async () => {
    const [here, there] = [loadPublishTries("u1"), loadPublishTries("u1")];
    const first = await unclear(here, DAY2);
    const other = await unclear(there, DAY3);
    expect(loadPublishTries("u1").list.map((t) => t.id)).toEqual([first, other]);
    await publishOnce(here, first, game(DAY2), async () => ({}));
    expect(loadPublishTries("u1").list.map((t) => t.id)).toEqual([other]);

    vi.useFakeTimers({ now: Date.now() + 8 * 24 * 60 * 60 * 1000 });
    expect(loadPublishTries("u1").list).toEqual([]);
  });

  it("warns when any send that may have landed had other details, not only the last", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    await publishOnce(tries, id, game(DAY3), unknown).catch(() => {});
    const found = async () => ({ alreadyPublished: true });
    await expect(publishOnce(loadPublishTries("u1"), id, game(DAY3), found)).resolves.toMatchObject(
      { outdated: true },
    );
  });

  it("a refused send is not one that may have landed", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    const refuse = () => Promise.reject({ code: "22023", message: "no" });
    await publishOnce(tries, id, game(DAY3), refuse).catch(() => {});
    await expect(
      publishOnce(tries, id, game(DAY2), async () => ({ alreadyPublished: true })),
    ).resolves.toMatchObject({ outdated: false });
  });

  it("an id that is someone else's game is dropped, whatever was sent before", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    const taken = () => Promise.reject({ code: "23505", message: '"hosted_games_pkey"' });
    await publishOnce(tries, id, game(DAY2), taken).catch(() => {});
    expect(idsForGames(tries, [plan(DAY2)], WHERE)).not.toContain(id);
    expect(loadPublishTries("u1").list).toEqual([]);
  });
});
