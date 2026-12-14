/**
 * Refusals, not failures, for the staff child-safety reads (ChildSafetyPanel, AdminFamilyPanel and the birthday
 * correction queue). A refusal is final: it is shown at once and never retried. Anything else is a failed read, which
 * the panels retry and then offer "Try again" for. Pure, so the server functions and the panels share the words.
 */
import { isAuthRefusal, messageOf } from "@/lib/error-report";
import { USER_ERROR_MESSAGES } from "@/lib/user-error";

/** What assertModerator throws for an account that is not a moderator or administrator. */
export const NOT_A_MODERATOR = "Not authorized.";

/** What assertModerator throws when the moderator check could not be made: not a "no". */
export const MODERATOR_CHECK_FAILED = "Couldn't check your access right now. Please try again.";
/** What resolveAgeReview throws when an age review could not be saved. */
export const AGE_REVIEW_FAILED = "Couldn't save the age review. Please try again.";
/** What resolveParentRequest throws when a guardian request could not be updated. */
export const PARENT_REQUEST_FAILED = "Couldn't update the request. Please try again.";
/** What resolveParentRequest throws when the guardian request to update is gone: nothing was changed. */
export const PARENT_REQUEST_GONE = "That request no longer exists.";

/**
 * requireSupabaseAuth's "Unauthorized: …" (not signed in, or a bad token), a "Forbidden"-family text, or
 * assertModerator's no. The exact sentence only: "Not authorized for this child account." is the guardian check's.
 */
export function isChildSafetyRefusal(error: unknown): boolean {
  return isAuthRefusal(error) || messageOf(error)?.trim() === NOT_A_MODERATOR;
}

/**
 * The birthday correction queue's refusal: list_birthday_corrections raises 'FORBIDDEN: admin access required.', which
 * listBirthdayCorrections words as the catalog's FORBIDDEN sentence. Also requireSupabaseAuth's "Unauthorized: …".
 */
export function isBirthdayQueueRefusal(error: unknown): boolean {
  return isAuthRefusal(error) || messageOf(error)?.trim() === USER_ERROR_MESSAGES.FORBIDDEN;
}

/**
 * A refused read, kept as the query's answer rather than its error. React Query keeps the last answer when a later read
 * fails, so once refused, rows cached from before cannot come back on a failure: only a new answer replaces this.
 */
export class Refusal {
  constructor(readonly error: unknown) {}
}

/** Runs `read`. A refusal (by `isRefusal`) resolves as a Refusal; any other failure still rejects. */
export async function answerOrRefusal<T>(
  read: () => Promise<T>,
  isRefusal: (error: unknown) => boolean,
): Promise<T | Refusal> {
  try {
    return await read();
  } catch (error) {
    if (isRefusal(error)) return new Refusal(error);
    throw error;
  }
}
