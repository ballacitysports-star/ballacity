/**
 * createJoinRequest's own sentences (signed out, resubmit cap, cooldown) and the database's: ours, so the game page shows
 * them as they are (joinRequestErrorMessage). The database refuses with the request row's sentences (P0001), from the
 * resend rule (enforce_join_request_resubmit_rules) and, since 20261207110000, from the player's per-game ask record
 * on a new request too: "You have reached the maximum of 3 resubmit attempts for this game." and "Please wait 900
 * seconds before resubmitting this request.".
 */
export const JOIN_REQUEST_OWN_TEXT =
  /^(?:Sign in to request a spot\.|You(?:'ve| have) reached the maximum of \d+ resubmit attempts for this game\.(?: Message the host instead\.)?|Please wait [\w ]{1,40} before resubmitting this request\.)$/;
