import { useEffect, useRef, useState } from "react";
import {
  useRouter,
  type AnyRouter,
  type HistoryState,
  type ParsedLocation,
} from "@tanstack/react-router";
import type { FeedSearch } from "@/lib/feed-search";
import { linkAddress, settingsInAddress, type LinkSettings } from "@/lib/feed-url";
import type { Sport } from "@/lib/sample-data";
import {
  getFeedPrefsSnapshot,
  normalizeFeedPrefs,
  setFeedPrefs,
  useFeedPrefs,
  useMyProfileState,
  type FeedPrefs,
} from "@/lib/user-prefs-store";

/**
 * The viewer's favorite sports, straight from their profile.
 *
 * `loaded` mirrors the profile row load so callers never seed a filter or
 * form from the auth-derived fallback (which has no sports at all). When the
 * row could not be read, `failed` is true instead and the sports are the last
 * ones this device knew: fine to start a screen from, never to save.
 */
export function useDefaultSports(): { sports: string[]; loaded: boolean; failed: boolean } {
  const { profile, loaded, failed } = useMyProfileState();
  return {
    sports: (profile?.sports ?? []).map((s) => s.name as string).filter(Boolean),
    loaded,
    failed,
  };
}

const OVERRIDE_PREFIX = "openrun:sport-choice.";

/**
 * Remember that the viewer picked the sport filter themselves on a screen.
 * From then on their choice — including "All sports" — always wins.
 */
export function markSportChoice(key: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(OVERRIDE_PREFIX + key, "1");
  } catch {
    /* ignore */
  }
}

export function hasSportChoice(key: string): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(OVERRIDE_PREFIX + key) === "1";
  } catch {
    return true;
  }
}

/**
 * Whether an earlier build marked a pick for the feed on this device, removing the mark. That build kept it only here;
 * now it is kept with the feed's sports themselves (`FeedPrefs.sportsPicked`).
 */
export function takeFeedSportMark(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const marked = window.localStorage.getItem(OVERRIDE_PREFIX + "feed") === "1";
    if (marked) window.localStorage.removeItem(OVERRIDE_PREFIX + "feed");
    return marked;
  } catch {
    return false;
  }
}

const sameSports = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** See OWN_SPORTS. */
    ownSports?: true;
    /** See feedMark. */
    linkSettings?: string;
  }
}

/**
 * A screen puts its own sports in its address too, so a reload or Back finds them there. It marks the history entry
 * with this then, which a reload and Back keep. Sports in an entry without the mark are a link's (the feed has a mark
 * for those as well: feedMark).
 */
export const OWN_SPORTS = { ownSports: true } as const;

/**
 * The feed's mark for its history entry: which of the settings in the address are a link's, by their names there. The
 * others are the feed's own, which it has saved, and are not read from it again. With none of a link's it is OWN_SPORTS.
 */
export function feedMark(link: LinkSettings): HistoryState {
  const names = Object.keys(linkAddress(link)).join();
  return names ? { linkSettings: names } : OWN_SPORTS;
}

/** What the feed's address says for a link, going by the feed's mark: all of it where there is none. */
function askedByLink(search: object, { ownSports, linkSettings }: HistoryState): object {
  if (ownSports) return {};
  const names = linkSettings?.split(",");
  return Object.fromEntries(
    Object.entries(search).filter(([name]) => !names || names.includes(name)),
  );
}

/**
 * The address to come back to after signing in. What a screen put there itself are the filters of the member who was
 * here, and someone else may sign in now. What a link asked for stays.
 */
export function addressToReturnTo(location: ParsedLocation): string {
  const { pathname, href, search, state } = location;
  if (!state.ownSports && !state.linkSettings) return href;
  const asked = Object.entries(askedByLink(search, state)).map(([name, value]) => [
    name,
    `${value}`,
  ]);
  return asked.length > 0 ? `${pathname}?${new URLSearchParams(asked)}` : pathname;
}

/** The history state for a list's change of its own address: other sports are its own, any other change keeps the mark. */
export const listState = (patch: object) => ("sport" in patch ? OWN_SPORTS : true);

/** Whether these sports, read from the address on screen, are what a link asked for ("Find tennis games", a shared list). */
export const areLinkSports = (router: AnyRouter, inAddress: string | string[]) =>
  inAddress.length > 0 && !router.state.location.state.ownSports;

/**
 * Keep a screen's sport filter defaulted to the viewer's profile sports until
 * they choose for themselves: `picked`, for a screen that keeps that with the
 * filter itself (the feed), else this device's mark (`markSportChoice`).
 *
 * Unlike a one-shot seed, this re-applies when the profile loads late or the
 * viewer edits their favorite sports.
 */
export function useProfileSportDefault(
  key: string,
  {
    ready,
    current,
    picked,
    apply,
  }: {
    ready: boolean;
    current: string[];
    picked?: boolean;
    apply: (sports: string[]) => void;
  },
) {
  const { sports, loaded } = useDefaultSports();
  const lastAppliedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!ready || !loaded) return;
    if (sports.length === 0) return;
    if (picked ?? hasSportChoice(key)) return;
    const signature = sports.join("|");
    if (lastAppliedRef.current === signature) return;
    if (sameSports(current, sports)) {
      lastAppliedRef.current = signature;
      return;
    }
    lastAppliedRef.current = signature;
    apply(sports);
    // `current`/`apply` intentionally read at effect time only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, loaded, key, picked, sports.join("|")]);
}

/**
 * The feed's sports follow the viewer's profile until they pick their own (`FeedPrefs.sportsPicked`).
 *
 * `answered`: the account's saved feed preferences have been read. Until then a pick made on another device is not
 * known here, and a default set over it would be saved to the account in its place.
 */
export function useFeedSportDefault(answered: boolean) {
  const prefs = useFeedPrefs();
  useProfileSportDefault("feed", {
    ready: answered,
    current: prefs.preferredSports,
    picked: prefs.sportsPicked === true,
    apply: (sports) =>
      setFeedPrefs({ ...getFeedPrefsSnapshot(), preferredSports: sports as Sport[] }),
  });
}

/** The feed's settings as this visit shows them, for its own controls. */
export type ShownFeedPrefs = {
  prefs: FeedPrefs;
  /** What in `prefs` is a link's: the saved settings still have the person's own. */
  link: LinkSettings;
  /** Changes the saved settings. What is changed is the person's pick, and takes the place of a link's. */
  change: (next: Partial<FeedPrefs>) => void;
};

const only = (settings: LinkSettings, which: (name: string) => boolean): LinkSettings =>
  Object.fromEntries(Object.entries(settings).filter(([name]) => which(name)));

/**
 * The feed's settings, with what a link asked for in place of the saved ones: its sports ("Find tennis games"), and
 * from a shared address also its order, its distance and its sections. That stays for this visit, whatever loads after
 * it, also after a reload and on the way back from a game, and is never saved: the next visit has the person's own
 * settings again, and so has the feed opened again without them in its address (a tap on Home).
 */
export function useShownFeedPrefs(search: FeedSearch): ShownFeedPrefs {
  const router = useRouter();
  const saved = useFeedPrefs();
  const named = settingsInAddress(search);
  const [held, setHeld] = useState(() =>
    settingsInAddress(askedByLink(search, router.state.location.state)),
  );
  const says = (settings: LinkSettings, name: string) =>
    JSON.stringify(settings[name as keyof LinkSettings]);
  const link = only(held, (name) => says(held, name) === says(named, name));
  if (Object.keys(link).length < Object.keys(held).length) setHeld(link);

  const isSection = (name: string) => name in saved.sections;
  const prefs = normalizeFeedPrefs({
    ...saved,
    ...only(link, (name) => !isSection(name)),
    ...(link.sortBy && { sortPicked: true }),
    sections: { ...saved.sections, ...only(link, isSection) },
  });
  return {
    prefs,
    link,
    change: (next) => {
      // A saved view and "Clear all" pass the sections on as they are shown: those are not picked with them.
      const { sections, ...others } = next;
      const picked: Partial<FeedPrefs> = sections === prefs.sections ? others : next;
      setHeld((now) =>
        only(now, (name) => !(name in picked || (picked.sections && isSection(name)))),
      );
      setFeedPrefs({ ...normalizeFeedPrefs(getFeedPrefsSnapshot()), ...picked });
    },
  };
}
