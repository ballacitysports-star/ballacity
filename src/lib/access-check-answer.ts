import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * An access check's answer, for the account the page asked about.
 *
 * The staff pages key each access check by the signed-in account, so one account's cached "yes" (shown while a
 * re-check runs) is never used for another account signed in later in the same tab. This keeps each key honest as
 * well: a check that is still running when the account changes comes back with the new account's answer, and that
 * answer must not be stored as the old account's. It throws instead, and the page treats it like any failed check.
 */
export async function answerForAccount<T extends { userId: string }>(
  sessionUserId: string | null,
  check: Promise<T>,
): Promise<T> {
  const answer = await check;
  if (answer.userId !== sessionUserId) {
    throw new Error("The signed-in account changed during the access check.");
  }
  return answer;
}

/** How many times the staff pages retry an account's first access check before they say "couldn't verify". */
export const FIRST_CHECK_RETRIES = 2;

/** The wait before each retry of a first access check: 800 ms, then 1600 ms. */
export function firstCheckRetryDelay(failureCount: number): number {
  return 800 * (failureCount + 1);
}

/**
 * The retry setting for an access check. The first check for an account keeps its retries (the client's, or
 * `firstCheckRetries`), and the page says "Loading…" while they run. A re-check of an answer the page already holds is
 * not retried: its first failed read fails the check, and the page shows "couldn't verify" at once. Retrying it would
 * keep the console on screen, on an answer the re-check could not confirm, for as long as the retries take (seconds,
 * or with no limit while they wait, paused, for the tab's focus or the network).
 */
export function retryFirstCheckOnly(
  queryClient: QueryClient,
  queryKey: QueryKey,
  firstCheckRetries?: number,
): (failureCount: number, error: Error) => boolean {
  return (failureCount, error) => {
    if (queryClient.getQueryData(queryKey) !== undefined) return false;
    const retry = firstCheckRetries ?? queryClient.getDefaultOptions().queries?.retry ?? 3;
    if (typeof retry === "function") return retry(failureCount, error);
    return retry === true || (typeof retry === "number" && failureCount < retry);
  };
}
