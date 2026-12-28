/**
 * The games the "Host a game" form has sent and not heard back about. Each keeps the id it was sent under, so another
 * try can't make a second copy (game-publish.ts). They are kept on this device as well, per account: a reload or a
 * dropped page would otherwise lose the ids, while the saved draft (create-draft.ts) offers the same game again.
 */
import { dateKeyInZone } from "./datetime";
import { gameIdTaken, GameUnconfirmedError, newHostedGameId } from "./game-publish";

/** What tells one planned game from another. */
type PlannedGame = { date: string; timezone: string; sport: string; location: string };

/** One send that may have landed: its start, sport and place, the calendar day it starts on, and all its details. */
type Send = { game: string; day: string; details: string };

type Try = {
  id: string;
  /** When it was last sent. */
  at: number;
  sends: Send[];
  /** Read back from an earlier visit of the form, and not used on this one yet. */
  earlier: boolean;
};

/** Oldest first. */
export type PublishTries = { userId: string; list: Try[] };

/** As long as a draft is kept (create-draft.ts). */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const keyFor = (userId: string) => `ballacity.publish_tries.v1:${userId}`;

const gameOf = (g: PlannedGame) => JSON.stringify([g.date, g.sport, g.location]);
const dayOf = (g: PlannedGame) => dateKeyInZone(g.date, g.timezone);

const isSend = (v: unknown): v is Send => {
  const s = v as Partial<Send> | null;
  return [s?.game, s?.day, s?.details].every((part) => typeof part === "string");
};

function readTries(userId: string): Try[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(keyFor(userId)) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return (saved as (Partial<Try> | null)[]).flatMap((t) => {
      const sends = Array.isArray(t?.sends) ? t.sends.filter(isSend) : [];
      if (typeof t?.id !== "string" || !t.id.startsWith("host-") || !sends.length) return [];
      if (typeof t.at !== "number") return [];
      if (!(Date.now() - t.at <= MAX_AGE_MS)) return [];
      return [{ id: t.id, at: t.at, sends, earlier: true }];
    });
  } catch {
    return [];
  }
}

/** Save one try, or with null remove it. The others are read afresh: another tab may have saved its own. */
function saveTry(userId: string, id: string, next: Try | null): void {
  try {
    const list = readTries(userId).filter((t) => t.id !== id);
    if (next) list.push(next);
    if (list.length) {
      const saved = list.map(({ id, at, sends }) => ({ id, at, sends }));
      window.localStorage.setItem(keyFor(userId), JSON.stringify(saved));
    } else window.localStorage.removeItem(keyFor(userId));
  } catch {
    /* storage full or unavailable: this form still holds the ids */
  }
}

/** The tries this account left on this device. All of them may have landed: the page went before the answer came. */
export function loadPublishTries(userId: string): PublishTries {
  return { userId, list: readTries(userId) };
}

/** The outcome of this try is known. */
export function forgetTry(tries: PublishTries, id: string): void {
  tries.list = tries.list.filter((t) => t.id !== id);
  saveTry(tries.userId, id, null);
}

/**
 * The id to send each planned game under, chosen for all of them before the first is sent, so one never takes the try
 * another needs. A game takes the try with its start, sport and place; then one on its day; then, of the tries made on
 * this visit, any left over: a host who moves the day after an unclear outcome still means the same game. Otherwise a
 * new id. So there are never more games than the host planned.
 */
export function idsForGames(
  tries: PublishTries,
  plans: { startIso: string; timezone: string }[],
  where: { sport: string; location: string },
): string[] {
  const games = plans.map((p) => ({ date: p.startIso, timezone: p.timezone, ...where }));
  const ids: (string | undefined)[] = games.map(() => undefined);
  const free = [...tries.list];
  const assign = (fits: (t: Try, game: PlannedGame) => boolean) =>
    games.forEach((game, i) => {
      if (ids[i]) return;
      const at = free.findIndex((t) => fits(t, game));
      if (at >= 0) ids[i] = free.splice(at, 1)[0]!.id;
    });
  assign((t, game) => t.sends.some((s) => s.game === gameOf(game)));
  assign((t, game) => t.sends.some((s) => s.day === dayOf(game)));
  assign((t) => !t.earlier);
  for (const t of tries.list) if (ids.includes(t.id)) t.earlier = false;
  return ids.map((id, i) => {
    let own = id ?? newHostedGameId();
    // Made in the same millisecond, two new ids could be equal.
    while (!id && ids.includes(own)) own = newHostedGameId();
    return (ids[i] = own);
  });
}

/**
 * Publish one game under its id (idsForGames). The try is saved before the game is sent, and kept until the outcome is
 * known. `send` is told whether an earlier send may have landed. `outdated`: one had, and at least one that may be it
 * had other details than these.
 */
export async function publishOnce<G extends { alreadyPublished?: boolean }>(
  tries: PublishTries,
  id: string,
  details: PlannedGame,
  send: (sentBefore: boolean) => Promise<G>,
): Promise<{ game: G; outdated: boolean }> {
  const now: Send = {
    game: gameOf(details),
    day: dayOf(details),
    details: JSON.stringify(details),
  };
  const before = tries.list.find((t) => t.id === id)?.sends ?? [];
  const keep = (sends: Send[]) => {
    const next: Try = { id, at: Date.now(), sends, earlier: false };
    tries.list = tries.list.some((t) => t.id === id)
      ? tries.list.map((t) => (t.id === id ? next : t))
      : [...tries.list, next];
    saveTry(tries.userId, id, next);
  };
  keep(before.some((s) => s.details === now.details) ? before : [...before, now]);
  try {
    const game = await send(before.length > 0);
    forgetTry(tries, id);
    const outdated = !!game.alreadyPublished && before.some((s) => s.details !== now.details);
    return { game, outdated };
  } catch (err) {
    if (!(err instanceof GameUnconfirmedError)) {
      // Refused, so this send wrote nothing. An earlier one still may have, unless someone else's game has the id.
      if (before.length > 0 && !gameIdTaken(err)) keep(before);
      else forgetTry(tries, id);
    }
    throw err;
  }
}

/** After a press that published everything it had to: `count` is this press's games, not the ones before it. */
export function publishedMessage(count: number, repeatNote: string): string {
  return count > 1 ? `Created ${count} games` : `Game published${repeatNote}`;
}

/** When the outcome is not known. The kept ids (PublishTries) make trying again safe. */
export function publishUnconfirmedMessage(created: number, total: number): string {
  return created > 0
    ? `${created} of ${total} games were published, but we couldn't confirm the next one. Check your connection and try again. No game will be published twice.`
    : "We couldn't confirm that your game was published. Check your connection and try again. It won't be published twice.";
}

/** When an earlier try had landed and the host changed the form since: that game is left as it is. */
export function publishedEarlierMessage(several: boolean): string {
  return `${several ? "One of these games" : "This game"} was already published on an earlier try, so changes you made since may be missing. Please check its details.`;
}
