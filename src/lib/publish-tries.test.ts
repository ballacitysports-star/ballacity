// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameUnconfirmedError } from "./game-publish";
import {
  forgetTries,
  idsForGames,
  keepIds,
  loadPublishTries,
  publishOnce,
  seriesFor,
  tellFound,
} from "./publish-tries";

/** The choice of ids and what is kept on the device. The form's own use: create-route-publish-tries.test.tsx. */

const WHERE = { sport: "Basketball", location: "Court" };
const game = (date: string) => ({ date, ...WHERE });
const saved = () => loadPublishTries("u1").list.map((t) => t.id);
type Tries = ReturnType<typeof loadPublishTries>;
const unknown = async () => {
  throw new GameUnconfirmedError();
};
/** Send a game with an outcome that can't be told, and return its id. */
async function unclear(tries: Tries, date: string): Promise<string> {
  const id = idsForGames(tries, [date], WHERE)[0]!;
  await publishOnce(tries, id, game(date), unknown).catch(() => {});
  return id;
}
/** As the database words it. */
const stored = (date: string) => ({
  ...game(date.replace(".000Z", "+00:00")),
  alreadyPublished: true,
});

const DAY2 = "2030-01-02T18:00:00.000Z";
const DAY2_LATER = "2030-01-02T20:00:00.000Z";
const DAY3 = "2030-01-03T18:00:00.000Z";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("idsForGames", () => {
  it("only the same start, sport and place gets a try's id, also after a reload", async () => {
    const tries = loadPublishTries("u1");
    const second = await unclear(tries, DAY2);
    const third = await unclear(tries, DAY3);
    for (const t of [tries, loadPublishTries("u1")]) {
      expect(idsForGames(t, [DAY3, DAY2], WHERE)).toEqual([third, second]);
      const [later, exact] = idsForGames(t, [DAY2_LATER, DAY2], WHERE);
      expect(exact).toBe(second);
      const soccer = idsForGames(t, [DAY2], { ...WHERE, sport: "Soccer" })[0];
      const park = idsForGames(t, [DAY2], { ...WHERE, location: "Park" })[0];
      for (const id of [later, soccer, park]) expect([second, third]).not.toContain(id);
    }
  });

  it("new ids of one press all differ, also when they come out equal", () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random")
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.5)
      .mockReturnValue(0.25);
    const ids = idsForGames(loadPublishTries("u1"), [DAY2, DAY3], WHERE);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("keepIds", () => {
  it("puts every id of a press on the device, and one not sent yet is not a game sent before", async () => {
    const tries = loadPublishTries("u1");
    const ids = keepIds(tries, [DAY2, DAY3], WHERE);
    expect(saved()).toEqual(ids);
    // A form opened again takes the same ids.
    expect(keepIds(loadPublishTries("u1"), [DAY3, DAY2], WHERE)).toEqual([ids[1], ids[0]]);
    expect(saved()).toEqual(ids);

    const send = vi.fn(async () => stored(DAY2));
    const titled = { ...game(DAY2), title: "Friday run" };
    await expect(publishOnce(tries, ids[0]!, titled, send)).resolves.toMatchObject({
      outdated: false,
    });
    expect(send).toHaveBeenCalledWith(ids[0], false);
  });

  it("takes the id another form saved after this one read the device", async () => {
    const [here, there] = [loadPublishTries("u1"), loadPublishTries("u1")];
    const sent = await unclear(here, DAY3);
    const ids = keepIds(there, [DAY2], WHERE);
    expect(keepIds(here, [DAY2, DAY3], WHERE)).toEqual([ids[0], sent]);
    expect(saved()).toEqual([sent, ids[0]]);
  });
});

describe("what is kept", () => {
  it("a published game's try too, until the form is finished, for a week, beside what another tab saved", async () => {
    const [here, there] = [loadPublishTries("u1"), loadPublishTries("u1")];
    const first = await unclear(here, DAY2);
    const other = await unclear(there, DAY3);
    expect(saved()).toEqual([first, other]);
    await publishOnce(here, first, game(DAY2), async () => game(DAY2));
    expect(here.live).toEqual(new Set([first]));
    expect(new Set(saved())).toEqual(new Set([first, other]));
    forgetTries(here);
    expect(saved()).toEqual([other]);
    expect(here.list).toEqual([]);

    vi.useFakeTimers({ now: Date.now() + 8 * 24 * 60 * 60 * 1000 });
    expect(saved()).toEqual([]);
  });

  it("found when the form opens: told once without a draft, each time with one, and the try stays", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    expect(tellFound(tries, id, false)).toBe(true);
    expect(tries.live).toEqual(new Set([id]));

    const later = loadPublishTries("u1");
    expect(tellFound(later, id, false)).toBe(false);
    expect(later.live).toEqual(new Set([id]));
    expect(idsForGames(later, [DAY2], WHERE)).toEqual([id]);
    expect(tellFound(later, id, true)).toBe(true);
    // A try this form has dropped since.
    expect(tellFound(later, "host-gone", true)).toBe(false);
    expect(saved()).toEqual([id]);
  });

  it("found with a draft: the try's week starts again, as the draft's does", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ now: 0 });
    const [first, second] = [await unclear(loadPublishTries("u1"), DAY2), "host-told"];
    await publishOnce(loadPublishTries("u1"), second, game(DAY3), unknown).catch(() => {});
    tellFound(loadPublishTries("u1"), second, false);
    vi.setSystemTime(6 * DAY);
    tellFound(loadPublishTries("u1"), first, true);
    // Told before, and no draft: nothing is renewed.
    tellFound(loadPublishTries("u1"), second, false);
    vi.setSystemTime(8 * DAY);
    expect(saved()).toEqual([first]);
  });

  it("warns when any send that may have landed had other details, not only the last", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    const titled = { ...game(DAY2), title: "Friday run" };
    await publishOnce(tries, id, titled, unknown).catch(() => {});
    const found = async () => stored(DAY2);
    await expect(publishOnce(loadPublishTries("u1"), id, titled, found)).resolves.toMatchObject({
      outdated: true,
    });
  });

  it("a refused send is not one that may have landed", async () => {
    const tries = loadPublishTries("u1");
    const refuse = () => Promise.reject({ code: "22023", message: "no" });
    const titled = { ...game(DAY2), title: "Friday run" };
    await publishOnce(tries, "host-new", titled, refuse).catch(() => {});
    expect(saved()).toEqual([]);

    const id = await unclear(tries, DAY2);
    await publishOnce(tries, id, titled, refuse).catch(() => {});
    expect(saved()).toEqual([id]);
    await expect(
      publishOnce(tries, id, game(DAY2), async () => stored(DAY2)),
    ).resolves.toMatchObject({ outdated: false });
  });

  it("an id that is someone else's game is dropped, whatever was sent before", async () => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    const taken = () => Promise.reject({ code: "23505", message: '"hosted_games_pkey"' });
    await publishOnce(tries, id, game(DAY2), taken).catch(() => {});
    expect(idsForGames(tries, [DAY2], WHERE)).not.toContain(id);
    expect(saved()).toEqual([]);
  });
});

describe("seriesFor", () => {
  const live = { id: "host-a", seriesId: "s1", ...WHERE };
  const own = { id: "s0", firstGameId: null, ...WHERE };

  it("the form's own series, or that of a game found published, while sport and place are the same", () => {
    expect(seriesFor(null, WHERE, [], false)).toBeNull();
    expect(seriesFor(null, WHERE, [live], false)).toEqual({
      id: "s1",
      firstGameId: "host-a",
      ...WHERE,
    });
    expect(seriesFor(own, WHERE, [live], true)).toBe(own);
    for (const where of [
      { ...WHERE, sport: "Soccer" },
      { ...WHERE, location: "Park" },
    ]) {
      expect(seriesFor(own, where, [live], false)).toBeNull();
      const next = seriesFor(own, where, [live], true)!;
      expect(next).toMatchObject({ firstGameId: null, ...where });
      expect(["s0", "s1"]).not.toContain(next.id);
    }
  });

  it("a game that repeats, or has no series, gives none to join", () => {
    const weekly = { ...live, repeat: { freq: "weekly", until: null } };
    expect(seriesFor(null, WHERE, [weekly], false)).toBeNull();
    expect(seriesFor(null, WHERE, [{ ...live, seriesId: null }], false)).toBeNull();
    expect(
      seriesFor(null, WHERE, [weekly, { ...live, id: "host-b", seriesId: "s2" }], false),
    ).toMatchObject({
      id: "s2",
      firstGameId: "host-b",
    });
  });
});

describe("the game found under a try's id", () => {
  it.each([
    ["was moved to another time", { date: DAY2_LATER }],
    ["is another sport", { sport: "Soccer" }],
    ["was moved to another place", { location: "Park" }],
    ["was cancelled", { cancelledAt: DAY2 }],
  ])("%s: the planned one is sent under a new id", async (_, change) => {
    const tries = loadPublishTries("u1");
    const id = await unclear(tries, DAY2);
    const send = vi.fn(async (sentId: string) =>
      sentId === id ? { ...stored(DAY2), ...change } : { ...game(DAY2), id: sentId },
    );
    const { outdated } = await publishOnce(tries, id, game(DAY2), send);
    expect(outdated).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    const own = send.mock.calls[1]![0];
    expect(own).not.toBe(id);
    expect(saved()).toEqual([own]);
  });
});
