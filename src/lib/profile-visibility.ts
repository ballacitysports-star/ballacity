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
 * What Show sets. Signed-in members, unless the member picked Everyone themselves: a pick they made in this browser,
 * written down when they made it (`recordVisibilityChoice`). That the profile was visible to everyone when it was
 * hidden is not enough. Show used to make profiles public unasked, and an account with no saved setting counts as
 * public too; neither is a choice, and neither is given "Show to everyone".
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
 * shares their games. A profile shown to everyone has a player card that needs no account (/player-card), and that
 * card lists the member's upcoming games that are public themselves, so a visitor without an account sees those too.
 */
export function nowVisibleMessage(target: ShownVisibility, gamesShown: boolean): string {
  if (target === "public") {
    return `Anyone can now see your name and profile, even without an account${
      gamesShown ? ", including your upcoming public games" : ""
    }.`;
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
const pickedKey = (userId: string) => `ballacity.picked-shown-to.${userId}`;
const stayHiddenKey = (userId: string) => `ballacity.stay-hidden.${userId}`;

/**
 * Write down who the member has just picked to be shown to, so Show can go back to it after a Hide. "Only me" is not
 * such a pick and changes nothing here. Best effort.
 */
export function rememberVisibility(userId: string, visibility: ProfileVisibility): void {
  if (visibility === "private") return;
  try {
    window.localStorage.setItem(pickedKey(userId), visibility);
    window.localStorage.removeItem(oldKey(userId));
  } catch {
    /* storage unavailable: Show falls back to signed-in members */
  }
}

export function readRememberedVisibility(userId: string): string | null {
  try {
    return window.localStorage.getItem(pickedKey(userId));
  } catch {
    return null;
  }
}

/**
 * Take back what was written down as the member's pick. Show then offers signed-in members, the narrower of the two.
 *
 * For a pick of signed-in members that cannot be written down as a choice: one whose save may not have been stored,
 * or one by a member who is not known to be an adult. An earlier "Everyone" must not outlive it. Taking a note away
 * is not writing one down, so this is safe for any member. Best effort.
 */
export function forgetVisibilityPick(userId: string): void {
  try {
    window.localStorage.removeItem(pickedKey(userId));
  } catch {
    /* storage unavailable: nothing was written down either */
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
 * Keeps the two memories in step with a visibility the member has just saved themselves: on the Me row, in a "how
 * others see you" notice, or on the Privacy page. Call it only for a save the member made by their own tap.
 *
 * A pick of Everyone or of signed-in members is written down as who they chose to be shown to, and ends "stay
 * hidden". Hiding counts as choosing to stay hidden and leaves the earlier pick as it is: that pick is what Show goes
 * back to. What was in force when the profile was hidden is never written down, because it need not have been chosen.
 */
export function recordVisibilityChoice(userId: string, chosen: ProfileVisibility): void {
  if (chosen === "private") {
    rememberStayHidden(userId);
    return;
  }
  rememberVisibility(userId, chosen);
  clearStayHidden(userId);
}
