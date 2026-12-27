/**
 * Client state that belongs to whoever is signed in, not to the device.
 *
 * These keys are read by stores that are not keyed on the user id, so after a
 * switch of identity — signing out on a shared device, or a guardian switching
 * into a managed child's profile and back — the next person would briefly see
 * the previous one's cached games or replay their pending signup answers. Each
 * store re-hydrates from the database on the next page load. A store that also
 * holds that state in memory registers with `onPerUserReset` to forget it then
 * too, so it cannot write it back into the saved copy (the hosted-games store).
 * So does the cache of signed media URLs (use-media-url.ts), which are
 * per-viewer credentials.
 *
 * `openrun.blockedUsers.v1` is deliberately absent. Nothing reads it any more (a
 * host's Block now records an account block in the database), but it is the only
 * record on that device of who a host once blocked, so it is left alone rather
 * than deleted or silently turned into real blocks.
 */
export const PER_USER_STORAGE_KEYS = [
  "openrun.joinedGameIds.v1",
  "openrun.hostedGames.v1",
  "openrun:pending-dob",
  "openrun:pending-legal-consent",
] as const;

const resetListeners = new Set<() => void>();
const goneListeners = new Set<() => void>();

function run(listeners: Set<() => void>) {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* one store failing does not keep the others */
    }
  }
}

/** Run `listener` on every resetPerUserClientState, after the saved copies are removed. */
export function onPerUserReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

/**
 * Run `forget` whenever the person this tab loaded for is gone: a sign-out from any screen or tab,
 * a session that ended by itself, or another account taking over. Unlike resetPerUserClientState,
 * which only some of those call, this follows the auth events (followLoadedData). So it is for what
 * a store loaded, never for what a sign-in still has to read, such as the pending signup answers.
 */
export function onPersonGone(forget: () => void): void {
  goneListeners.add(forget);
}

/** Have every store that registered with `onPersonGone` forget what it loaded. */
export function forgetLoadedData(): void {
  run(goneListeners);
}

export async function resetPerUserClientState(): Promise<void> {
  if (typeof window === "undefined") return;
  for (const key of PER_USER_STORAGE_KEYS) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  }
  run(resetListeners);
}
