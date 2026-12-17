/**
 * What a client says when a cancelTryoutRsvp call throws. An auth refusal (signed out, a bad token) comes before
 * anything is written, so it is a definite failure. Any other throw may come after the cancellation was saved (the
 * team is told after the write), so it never says "not cancelled": the caller reads the sign-ups again to show what
 * is stored. A refusal the server answered ({ ok: false }) is not a throw and keeps its own words at the call site.
 * Shared by the tryout dialog, the profile's sign-ups list and a guardian's list of their children's tryouts.
 */
import { isAuthRefusal } from "@/lib/error-report";
import { userErrorMessage } from "@/lib/user-error";

/** A cancellation whose answer was lost: it may have been saved. Fixed words, never the thrown text. */
export const CANCEL_UNCONFIRMED = "Couldn't confirm your cancellation. Please check and try again.";

/**
 * The words for a cancel call that threw, and whether the cancellation may have been saved before it did. `failed`
 * is the call site's sentence for a definite failure, shown when the refusal has no better catalog words.
 */
export function cancelThrown(e: unknown, failed: string): { words: string; maybeSaved: boolean } {
  return isAuthRefusal(e)
    ? { words: userErrorMessage(e, failed), maybeSaved: false }
    : { words: CANCEL_UNCONFIRMED, maybeSaved: true };
}
