/**
 * A game's id is chosen by the app and is the table's only unique key, so a second try sent under the same id can never
 * make a second game. The "Host a game" form keeps the id of a try until its outcome is known (publish-tries.ts).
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
