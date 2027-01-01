/**
 * What this browser remembers about the Home Screen and alerts offer (install-offer.ts) for each account: whether the
 * member has had a first success, and whether each of the offer's two lines has been answered.
 *
 * Kept under the account's id, so the next person to sign in on a shared phone gets their own single offer and never
 * inherits this one's answer, and signing out and back in does not bring a closed offer back. Nothing here is saved to
 * the account: BallaCity opened from an iPhone's Home Screen is a separate browser with its own copy.
 */
import { useEffect, useSyncExternalStore } from "react";

export type InstallOfferState = {
  succeeded: boolean;
  installAnswered: boolean;
  alertsAnswered: boolean;
};

const NOTHING: InstallOfferState = {
  succeeded: false,
  installAnswered: false,
  alertsAnswered: false,
};
const KEY_PREFIX = "ballacity.install-offer.";

const listeners = new Set<() => void>();
/** Each account's state as last read or written here: a stable value for React, and a memory when storage is refused. */
const held = new Map<string, InstallOfferState>();
/** The account the mounted offer is for: what a success recorded without an id counts for. */
let offeredTo: string | null = null;

/** What storage holds for the account: nothing recorded when there is no saved value, null when it cannot be read. */
function saved(userId: string): InstallOfferState | null {
  try {
    const raw = window.localStorage.getItem(KEY_PREFIX + userId);
    const value = raw ? (JSON.parse(raw) as Partial<InstallOfferState> | null) : null;
    if (!value) return NOTHING;
    // Only a saved "true" counts: a damaged value reads as nothing recorded.
    return {
      succeeded: value.succeeded === true,
      installAnswered: value.installAnswered === true,
      alertsAnswered: value.alertsAnswered === true,
    };
  } catch {
    return null;
  }
}

const same = (a: InstallOfferState, b: InstallOfferState) =>
  a.succeeded === b.succeeded &&
  a.installAnswered === b.installAnswered &&
  a.alertsAnswered === b.alertsAnswered;

/**
 * The account's state: what this page holds joined with `stored`, what storage holds now. A flag is only ever set,
 * never cleared, so one that is set in either place is set. Another tab may have answered the offer since this page
 * last looked, and this page may hold an answer that storage refused; neither is lost. The held value is replaced
 * only when something changed, which keeps it stable for React.
 */
function join(userId: string, stored: InstallOfferState | null): InstallOfferState {
  const known = held.get(userId);
  const other = stored ?? NOTHING;
  const joined: InstallOfferState = known
    ? {
        succeeded: known.succeeded || other.succeeded,
        installAnswered: known.installAnswered || other.installAnswered,
        alertsAnswered: known.alertsAnswered || other.alertsAnswered,
      }
    : other;
  if (known && same(known, joined)) return known;
  held.set(userId, joined);
  return joined;
}

/** Looks at storage again for the account. */
const refresh = (userId: string) => join(userId, saved(userId));

/** What React is shown: the held value, read from storage the first time. */
function read(userId: string): InstallOfferState {
  return held.get(userId) ?? refresh(userId);
}

function update(userId: string, patch: Partial<InstallOfferState>): void {
  if (typeof window === "undefined") return;
  const shown = held.get(userId);
  // From storage as it stands now, not from this page's copy: writing an older copy back would undo an answer
  // given in another tab.
  const stored = saved(userId);
  const before = join(userId, stored);
  const next = { ...before, ...patch };
  if (!same(before, next)) held.set(userId, next);
  // Saved unless storage already says exactly this, so an answer storage refused earlier goes with the next write.
  if (!stored || !same(stored, next)) {
    try {
      window.localStorage.setItem(KEY_PREFIX + userId, JSON.stringify(next));
    } catch {
      /* storage refused: remembered for this visit only */
    }
  }
  // Told whenever what this page holds changed, the other tab's answer included.
  if (shown !== held.get(userId)) for (const listener of listeners) listener();
}

/**
 * A member's action went through: availability posted, a spot requested, a game joined or a game published. Called
 * from the line where that is known. It only ever sets a flag in this browser, and never throws, so it cannot undo or
 * delay the action it follows. Without an id it counts for the account the offer is mounted for.
 */
export function recordFirstSuccess(userId?: string | null): void {
  const id = userId ?? offeredTo;
  if (!id) return;
  try {
    update(id, { succeeded: true });
  } catch {
    /* the action already succeeded: nothing here may fail it */
  }
}

/** One line of the offer, or both, was answered: it is not offered to this account in this browser again. */
export function answerInstallOffer(userId: string, part: "install" | "alerts" | "both"): void {
  update(userId, {
    ...(part !== "alerts" ? { installAnswered: true } : {}),
    ...(part !== "install" ? { alertsAnswered: true } : {}),
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // While nothing here was listening, another tab may have answered the offer: look again before it is drawn.
  // React reads the value again right after it subscribes, so a change found here is shown.
  for (const userId of [...held.keys()]) refresh(userId);
  // Another tab answered the offer: read the saved copy again instead of offering it here a second time.
  const onStorage = (event: StorageEvent) => {
    if (event.key && !event.key.startsWith(KEY_PREFIX)) return;
    if (event.key) refresh(event.key.slice(KEY_PREFIX.length));
    else for (const userId of [...held.keys()]) refresh(userId);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The offer's state for the signed-in account (nothing recorded while signed out, and on the server). */
export function useInstallOfferState(userId: string | null): InstallOfferState {
  useEffect(() => {
    offeredTo = userId;
    return () => {
      if (offeredTo === userId) offeredTo = null;
    };
  }, [userId]);
  return useSyncExternalStore(
    subscribe,
    () => (userId ? read(userId) : NOTHING),
    () => NOTHING,
  );
}
