/**
 * A game's id is chosen by the app and is the table's only unique key, so a second try sent under the same id can never
 * make a second game. The "Host a game" form keeps the id of a try until the form is finished (publish-tries.ts).
 */
export const newHostedGameId = () =>
  `host-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** This id is already in the table: a 23505 on the primary key. Read back before calling it a success. */
export function gameIdTaken(error: unknown): boolean {
  const e = error as { code?: string | null; message?: string | null } | null;
  return e?.code === "23505" && /\bhosted_games_pkey\b/.test(e.message ?? "");
}

/** The game may or may not have been published, and a look-up by its id could not tell. Try again under the same id. */
export class GameUnconfirmedError extends Error {
  constructor() {
    super("The game could not be confirmed as published.");
    this.name = "GameUnconfirmedError";
  }
}

/**
 * How long a new game's insert is waited for before the game is looked up by its id. The same 15 s as a payment claim's
 * (PAYMENT_CLAIM_WRITE_DEADLINE_MS). The other steps of publishing that aren't quick reads get it too.
 */
export const NEW_GAME_WRITE_DEADLINE_MS = 15_000;

/** How long the look-up of a new game by its id may take, and the read of the host's profile. */
export const NEW_GAME_LOOKUP_DEADLINE_MS = 6000;

/**
 * The answer of `call`, or undefined when it is still out after `ms`. A timer, not an abort signal: a stalled token
 * refresh is out of a signal's reach (answerWithin in payments.ts).
 */
export function within<T>(call: PromiseLike<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}
