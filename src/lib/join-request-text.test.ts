import { describe, expect, it } from "vitest";
import { JOIN_REQUEST_OWN_TEXT } from "./join-request-text";

/**
 * The sentences a refused ask arrives with are shown to the player as they are. Since 20261207110000 a new request
 * after a Cancel can be refused with the request row's own sentences (the per-game ask record's cap and cooldown), so
 * they must be recognised exactly as the database words them (1001), not fall to the generic "Couldn't send" line.
 */
describe("JOIN_REQUEST_OWN_TEXT", () => {
  it.each([
    "You have reached the maximum of 3 resubmit attempts for this game.",
    "Please wait 900 seconds before resubmitting this request.",
    "Please wait 180 seconds before resubmitting this request.",
    "You've reached the maximum of 3 resubmit attempts for this game. Message the host instead.",
    "Please wait 14 minutes before resubmitting this request.",
    "Sign in to request a spot.",
  ])("shows %j as it is", (text) => {
    expect(JOIN_REQUEST_OWN_TEXT.test(text)).toBe(true);
  });

  it.each([
    'duplicate key value violates unique constraint "join_requests_game_id_player_id_key"',
    "You have reached the maximum of 3 resubmit attempts for this game. DETAIL: x",
    "Please wait 900 seconds before resubmitting this request.\nCONTEXT: PL/pgSQL function",
    "",
  ])("does not pass %j through", (text) => {
    expect(JOIN_REQUEST_OWN_TEXT.test(text)).toBe(false);
  });
});
