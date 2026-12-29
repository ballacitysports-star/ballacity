import { useSyncExternalStore } from "react";
import type { ProfileVisibility } from "@/lib/privacy";

/**
 * Hiding a profile is the existing "Only me" visibility, which the database
 * already enforces. These helpers add the quick Hide / Show on top of it, and
 * the words that say who can see a profile once it is shown.
 */

/** A profile is hidden when only its owner can open it. */
export function isProfileHidden(visibility: ProfileVisibility): boolean {
  return visibility === "private";
}

/** A visibility other people can see a profile at. */
export type ShownVisibility = Exclude<ProfileVisibility, "private">;

/**
 * What Show sets. Signed-in members, unless the member had chosen Everyone themselves before hiding (remembered on
 * this browser by Hide and by the Privacy page). Show used to make a profile public when nothing was remembered,
 * which nobody had asked for: every new account starts hidden, so for most people nothing ever is.
 */
export function visibilityAfterShow(remembered: string | null | undefined): ShownVisibility {
  return remembered === "public" ? "public" : "members";
}

/** The Show button says what it does. */
export function showProfileLabel(target: ShownVisibility): string {
  return target === "public" ? "Show to everyone" : "Show to signed-in members";
}

/**
 * Said after a profile is shown: exactly who can see it now. Upcoming games are part of it only while the member
 * shares their games, and only ever for signed-in members: a visitor without an account never sees them.
 */
export function nowVisibleMessage(target: ShownVisibility, gamesShown: boolean): string {
  if (target === "public") {
    return `Anyone can now see your name and profile, even without an account.${
      gamesShown ? " Signed-in members also see your upcoming games." : ""
    }`;
  }
  return `Signed-in members can now see your name and profile${
    gamesShown ? ", including your upcoming games" : ""
  }.`;
}

/**
 * Said before a hidden member chooses to be shown: what showing opens. The name is the one others will read; a
 * profile shows more than a name, and the choice is made knowing that.
 */
export function whatShowingOpens(name: string | null | undefined, gamesShown: boolean): string {
  const who = name?.trim() ? `\u201c${name.trim()}\u201d` : "your name";
  return `If you show it, signed-in members see ${who} and can open your profile: your age${
    gamesShown ? ", teams and upcoming games" : " and teams"
  } included.`;
}

/**
 * The key Hide used before Show was changed. Its values are not read: that Show made profiles public unasked, so a
 * "public" stored there does not say the member chose Everyone.
 */
const oldKey = (userId: string) => `ballacity.visibility-before-hide.${userId}`;
const rememberedKey = (userId: string) => `ballacity.shown-to-before-hide.${userId}`;
const stayHiddenKey = (userId: string) => `ballacity.stay-hidden.${userId}`;

/** Remember the setting in force before hiding, so Show can put it back. Best effort. */
export function rememberVisibility(userId: string, visibility: ProfileVisibility): void {
  if (visibility === "private") return;
  try {
    window.localStorage.setItem(rememberedKey(userId), visibility);
  } catch {
    /* storage unavailable: Show falls back to signed-in members */
  }
}

export function readRememberedVisibility(userId: string): string | null {
  try {
    return window.localStorage.getItem(rememberedKey(userId));
  } catch {
    return null;
  }
}

export function clearRememberedVisibility(userId: string): void {
  try {
    window.localStorage.removeItem(rememberedKey(userId));
    window.localStorage.removeItem(oldKey(userId));
  } catch {
    /* storage unavailable */
  }
}

/*
 * "Stay hidden": a hidden member who was asked how others should see them and chose to stay hidden is not asked
 * again on every post. Kept per account on this browser; it changes nothing about who can see what.
 */
const stayListeners = new Set<() => void>();
const tellStayListeners = () => stayListeners.forEach((listener) => listener());

function subscribeStayHidden(listener: () => void): () => void {
  stayListeners.add(listener);
  // Another tab of the same browser made the choice.
  window.addEventListener("storage", listener);
  return () => {
    stayListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function readStayHidden(userId: string): boolean {
  try {
    return window.localStorage.getItem(stayHiddenKey(userId)) === "1";
  } catch {
    return false;
  }
}

export function rememberStayHidden(userId: string): void {
  try {
    window.localStorage.setItem(stayHiddenKey(userId), "1");
  } catch {
    /* storage unavailable: the question is asked again next time */
  }
  tellStayListeners();
}

export function clearStayHidden(userId: string): void {
  try {
    window.localStorage.removeItem(stayHiddenKey(userId));
  } catch {
    /* storage unavailable */
  }
  tellStayListeners();
}

/** Whether this account chose "Stay hidden" on this browser. Every notice on screen follows the same answer. */
export function useStayHidden(userId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeStayHidden,
    () => (userId ? readStayHidden(userId) : false),
    () => false,
  );
}

/**
 * Keeps the two memories in step with a visibility the member has just saved themselves (the Me row or the Privacy
 * page). Hiding remembers what was in force before it, and counts as choosing to stay hidden; showing clears both.
 */
export function recordVisibilityChoice(
  userId: string,
  before: ProfileVisibility,
  after: ProfileVisibility,
): void {
  if (after === "private") {
    rememberVisibility(userId, before);
    rememberStayHidden(userId);
  } else {
    clearRememberedVisibility(userId);
    clearStayHidden(userId);
  }
}
