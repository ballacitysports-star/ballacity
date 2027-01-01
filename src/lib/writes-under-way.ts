import { readWithin } from "@/lib/read-within";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

/**
 * Writes (a creation, a save, a deletion) that still wait for an answer, by the id of what they change. An editor saves
 * what was typed last when it is left, so one that opens again right away has to wait for that save. If it read too
 * early, its form would show the details from before the change, and the next save would store them again.
 */
const writesUnderWay = new Map<string, Promise<void>>();
/** How long an editor waits for the answer to a write: a lost answer never comes. The write goes on after that. */
const WRITE_WAIT_MS = 30_000;

/** Lets the editor of `id` wait until `write` is answered. */
export function registerWrite<T>(id: string, write: Promise<T>): Promise<T> {
  const answered: Promise<void> = Promise.allSettled([writesUnderWay.get(id), write]).then(() => {
    if (writesUnderWay.get(id) === answered) writesUnderWay.delete(id);
  });
  writesUnderWay.set(id, answered);
  return write;
}

export function isWriteUnderWay(id: string): boolean {
  return writesUnderWay.has(id);
}

/** Waits until each write to `id` is answered. Rejects with a sentence for the person when one gets no answer. */
export async function waitForWrites(id: string): Promise<void> {
  const { signal } = new AbortController();
  while (writesUnderWay.has(id)) {
    await readWithin(() => writesUnderWay.get(id)!, signal, WRITE_WAIT_MS).catch(() => {
      throw new Error(FEATURE_ERROR_MESSAGES.pageStillSaving);
    });
    // What was typed during that save goes out right after it. Look again once that save has started.
    await new Promise((resolve) => setTimeout(resolve));
  }
}
