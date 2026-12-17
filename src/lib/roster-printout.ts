/**
 * What emailRosterPrintout (tryouts.functions.ts) throws when it stopped before sending any email: words, never the
 * database's text. Pure, so the server function and the roster page share the words: the page shows these as they
 * are, and any other failure as its own words, never "0 sent".
 */

/** The roster (members or their profiles) could not be read. */
export const PRINTOUT_ROSTER_READ_FAILED =
  "Couldn't load the roster, so no emails were sent. Please try again.";
/** The guardian links could not be read, so no minor is emailed at their own address. */
export const PRINTOUT_GUARDIANS_READ_FAILED =
  "Couldn't check guardians, so no emails were sent. Please try again.";

/** The sentences emailRosterPrintout throws when it sent nothing. */
export const PRINTOUT_NOT_SENT: ReadonlySet<string> = new Set([
  PRINTOUT_ROSTER_READ_FAILED,
  PRINTOUT_GUARDIANS_READ_FAILED,
]);
