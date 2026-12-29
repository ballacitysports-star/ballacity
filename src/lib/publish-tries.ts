/**
 * The games the "Host a game" form has sent. Each keeps the id it was sent under until the form is finished, so sending
 * the same game again can't make a second copy (game-publish.ts). They are kept on this device as well, per account: a
 * reload or a dropped page would otherwise lose the ids, while the saved draft (create-draft.ts) offers the same game
 * again.
 */
import { gameIdTaken, GameUnconfirmedError, newHostedGameId } from "./game-publish";

/** What makes two planned games the same game. */
type PlannedGame = { date: string; sport: string; location: string };

type Try = {
  id: string;
  /** Its start, sport and place. */
  game: string;
  /** All the details of each send that may have landed. Empty: its press has not sent it yet. */
  details: string[];
  /** When its id was saved, when it was last sent, or when it was last found published and the host was told. */
  at: number;
  /** The host was told that it is published, on a visit without a draft. */
  told?: boolean;
};

/** `live`: the ids this visit of the form knows to be published. The others may or may not be. */
export type PublishTries = { userId: string; list: Try[]; live: Set<string> };

/** As long as a draft is kept (create-draft.ts). */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const keyFor = (userId: string) => `ballacity.publish_tries.v1:${userId}`;

const gameOf = (g: PlannedGame) => JSON.stringify([g.date, g.sport, g.location]);

function readTries(userId: string): Try[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(keyFor(userId)) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return (saved as (Partial<Try> | null)[]).flatMap((t) => {
      if (typeof t?.id !== "string" || !t.id.startsWith("host-")) return [];
      if (typeof t.game !== "string" || !Array.isArray(t.details)) return [];
      if (typeof t.at !== "number" || !(Date.now() - t.at <= MAX_AGE_MS)) return [];
      const told = t.told === true ? { told: true } : {};
      return [{ id: t.id, game: t.game, details: t.details, at: t.at, ...told }];
    });
  } catch {
    return [];
  }
}

/** Take tries off the device, and put `next` there. The others are read afresh: another tab may have saved its own. */
function saveTries(userId: string, gone: string[], next: Try[] = []): void {
  try {
    const list = [...readTries(userId).filter((t) => !gone.includes(t.id)), ...next];
    if (list.length) window.localStorage.setItem(keyFor(userId), JSON.stringify(list));
    else window.localStorage.removeItem(keyFor(userId));
  } catch {
    /* storage full or unavailable: this form still holds the ids */
  }
}

/** The tries this account left on this device. */
export function loadPublishTries(userId: string): PublishTries {
  return { userId, list: readTries(userId), live: new Set() };
}

/** Add what the device holds by now: another tab, or a press the host left by going Back, may have saved a try. */
export function readAgain(tries: PublishTries): PublishTries {
  const saved = readTries(tries.userId);
  tries.list.push(...saved.filter((t) => !tries.list.some((k) => k.id === t.id)));
  return tries;
}

function keepTry(tries: PublishTries, change: Omit<Try, "at">): void {
  const next = { ...change, at: Date.now() };
  tries.list = [...tries.list.filter((t) => t.id !== next.id), next];
  saveTries(tries.userId, [next.id], [next]);
}

/**
 * A try's game was found published when the form opened: whether to tell the host. The try stays on the device until
 * its form is finished, as other days of its press may still be unclear. With a draft the host is told on every visit,
 * and the try's week starts again, so it lasts as long as the draft. Without one the host is told once: that is kept
 * with the try.
 */
export function tellFound(tries: PublishTries, id: string, draft: boolean): boolean {
  const found = tries.list.find((t) => t.id === id);
  if (!found) return false;
  tries.live.add(id);
  if (!draft && found.told) return false;
  keepTry(tries, draft ? found : { ...found, told: true });
  return true;
}

/** Every try of this form, once all its games are in, or only those `which` picks. */
export function forgetTries(tries: PublishTries, which: (t: Try) => boolean = () => true): void {
  const gone = tries.list.filter(which).map((t) => t.id);
  tries.list = tries.list.filter((t) => !gone.includes(t.id));
  saveTries(tries.userId, gone);
}

/**
 * The id to send each planned game under: the one it was sent under before when start, sport and place are exactly the
 * same, otherwise a new one. A game that was moved or changed is never guessed to be an earlier one: those are looked
 * up before anything is sent (usePublishTries).
 */
export function idsForGames(
  tries: PublishTries,
  starts: string[],
  where: { sport: string; location: string },
): string[] {
  const ids: string[] = [];
  for (const date of starts) {
    const game = gameOf({ date, ...where });
    let id = tries.list.find((t) => t.game === game)?.id;
    // Made in the same millisecond, two new ids could be equal.
    while (!id || ids.includes(id)) id = newHostedGameId();
    ids.push(id);
  }
  return ids;
}

/**
 * The ids of a press (idsForGames), all on the device before its first game is sent. A press goes on when the host
 * leaves the form, so a form opened again meanwhile has to find the ids of the days still to come. For the same
 * reason the device is read once more: such a form's press may have saved its ids first.
 */
export function keepIds(
  tries: PublishTries,
  starts: string[],
  where: { sport: string; location: string },
): string[] {
  const ids = idsForGames(readAgain(tries), starts, where);
  ids.forEach((id, i) => {
    if (tries.list.some((t) => t.id === id)) return;
    keepTry(tries, { id, game: gameOf({ date: starts[i]!, ...where }), details: [] });
  });
  return ids;
}

/** The game found under a try's id is no longer the planned one: cancelled, or moved on its page since. */
const isOtherGame = (
  found: Partial<PlannedGame> & { cancelledAt?: string | null },
  plan: PlannedGame,
) =>
  !!found.cancelledAt ||
  Date.parse(found.date ?? "") !== Date.parse(plan.date) ||
  found.sport !== plan.sport ||
  found.location !== plan.location;

/**
 * Publish one game under its id (keepIds). The try is saved before the game is sent. `send` is told whether an
 * earlier send may have landed. `outdated`: one had, and at least one that may be it had other details than these.
 */
export async function publishOnce<G extends PlannedGame & { alreadyPublished?: boolean }>(
  tries: PublishTries,
  id: string,
  plan: PlannedGame,
  send: (id: string, sentBefore: boolean) => Promise<G>,
): Promise<{ game: G; outdated: boolean }> {
  const details = JSON.stringify(plan);
  // Sent before: a try that keepIds put there for this press was not.
  const before = tries.list.find((t) => t.id === id && t.details.length > 0);
  const sent = before?.details ?? [];
  keepTry(tries, {
    id,
    game: gameOf(plan),
    details: sent.includes(details) ? sent : [...sent, details],
  });
  let game: G;
  try {
    game = await send(id, !!before);
  } catch (err) {
    if (!(err instanceof GameUnconfirmedError)) {
      // Refused, so this send wrote nothing. An earlier one still may have, unless someone else's game has the id.
      if (before && !gameIdTaken(err)) keepTry(tries, before);
      else forgetTries(tries, (t) => t.id === id);
    }
    throw err;
  }
  if (before && game.alreadyPublished && isOtherGame(game, plan)) {
    forgetTries(tries, (t) => t.id === id);
    return publishOnce(tries, newHostedGameId(), plan, send);
  }
  tries.live.add(id);
  return { game, outdated: !!game.alreadyPublished && sent.some((s) => s !== details) };
}

/** The series the days of one event share, and the first of them that was published. */
export type Series = { id: string; firstGameId: string | null; sport: string; location: string };
type SeriesGame = { id: string; seriesId?: string | null; repeat?: unknown };

/** The series of a game published on an earlier try, unless that series is a repeating one. */
export const seriesOf = (game: SeriesGame) => (game.repeat ? null : game.seriesId || null);

/**
 * The series for a press: the form's own, or that of a game found published, while sport and place are the same. The
 * days still missing of an event then join its series, also after a reload. Any other press of several days starts one.
 */
export function seriesFor(
  own: Series | null,
  where: { sport: string; location: string },
  published: (SeriesGame & { sport: string; location: string })[],
  several: boolean,
): Series | null {
  const here = (s: { sport: string; location: string }) =>
    s.sport === where.sport && s.location === where.location;
  if (own && here(own)) return own;
  const found = published.find((g) => seriesOf(g) && here(g));
  if (found) return { id: seriesOf(found)!, firstGameId: found.id, ...where };
  return several ? { id: crypto.randomUUID(), firstGameId: null, ...where } : null;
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
