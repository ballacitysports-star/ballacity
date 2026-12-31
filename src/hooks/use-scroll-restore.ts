import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter, type HistoryLocation } from "@tanstack/react-router";

/**
 * A long list finds its place again: how far down the window was, and how many pages of the list stood there. The place
 * belongs to the history entry it was left on. A reload, Back and Forward come to that entry again, however much later;
 * a tap on the page's tab and a link make a new one, which starts at the top.
 *
 * TanStack Router's own `scrollRestoration` goes by the entry too, but only knows how far down the window was. A list
 * that starts with its first page again is not long enough for that.
 */
export interface UseScrollRestoreOptions {
  /** Current visible-page count for infinite lists. Persisted alongside y. */
  pages?: number;
  /** Called on restore so lists can rehydrate their page count. */
  onRestorePages?: (pages: number) => void;
  /** Disable persistence entirely (e.g. when list is empty / loading). */
  enabled?: boolean;
}

interface Place {
  /** The history entry. */
  at: string;
  y: number;
  pages?: number;
}

const PREFIX = "openrun:scroll:";
/** For how many entries a place is kept. A page that writes its own address has a new one with each change of it. */
const KEPT = 20;
const RESTORE_MAX_MS = 1500;

function readPlaces(key: string): Place[] {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(PREFIX + key) ?? "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function keepPlace(key: string, place: Place) {
  try {
    const others = readPlaces(key).filter((p) => p.at !== place.at);
    window.sessionStorage.setItem(PREFIX + key, JSON.stringify([place, ...others].slice(0, KEPT)));
  } catch {
    /* ignore */
  }
}

const entryOf = (location: HistoryLocation) => location.state.__TSR_key;

export function useScrollRestore(key: string, opts: UseScrollRestoreOptions = {}) {
  const { pages, onRestorePages, enabled = true } = opts;
  const { history } = useRouter();
  /** Where the page was opened. Its own address, written soon after, is another entry. */
  const [opened] = useState(() => history.location);
  /** The entry the page is on now. By the time it is left, the history has the next page's. */
  const entryRef = useRef(entryOf(opened));
  const pagesRef = useRef<number | undefined>(pages);
  pagesRef.current = pages;
  /** The stored place was found again, or there was none. Until then nothing is kept: the window is not there yet. */
  const restoredRef = useRef(false);
  /** The page has been left: what the window shows from then on is the next page's place. */
  const leftRef = useRef(false);

  const keep = useCallback(() => {
    const at = entryRef.current;
    if (at && restoredRef.current && !leftRef.current)
      keepPlace(key, { at, y: window.scrollY, pages: pagesRef.current });
  }, [key]);

  useLayoutEffect(
    () =>
      history.subscribe(({ location }) => {
        if (location.pathname === opened.pathname) entryRef.current = entryOf(location);
      }),
    [history, opened],
  );

  // Restore on mount.
  useEffect(() => {
    if (!enabled) return;
    if (restoredRef.current) return;

    const place = readPlaces(key).find((p) => p.at === entryOf(opened));
    if (!place) {
      restoredRef.current = true;
      return;
    }

    if (typeof place.pages === "number" && onRestorePages) {
      onRestorePages(place.pages);
    }

    let cancelled = false;
    let userScrolled = false;
    const start = performance.now();
    const targetY = place.y;

    const onUserScroll = () => {
      userScrolled = true;
      // Their own place counts from here on, also for the next run of this effect.
      restoredRef.current = true;
    };
    // Only treat a real user gesture as an abort — programmatic scrolls
    // from our own rAF loop don't fire these events.
    window.addEventListener("wheel", onUserScroll, { passive: true, once: true });
    window.addEventListener("touchmove", onUserScroll, { passive: true, once: true });
    window.addEventListener("keydown", onUserScroll, { once: true });

    const tick = () => {
      if (cancelled || userScrolled) return;
      const doc = document.documentElement;
      const reachable = doc.scrollHeight - window.innerHeight;
      if (reachable >= targetY - 1) {
        window.scrollTo({ top: targetY, behavior: "instant" as ScrollBehavior });
        restoredRef.current = true;
        return;
      }
      if (performance.now() - start > RESTORE_MAX_MS) {
        // Best-effort: scroll as close as we can.
        window.scrollTo({
          top: Math.min(targetY, reachable),
          behavior: "instant" as ScrollBehavior,
        });
        restoredRef.current = true;
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      window.removeEventListener("wheel", onUserScroll);
      window.removeEventListener("touchmove", onUserScroll);
      window.removeEventListener("keydown", onUserScroll);
    };
  }, [key, enabled, onRestorePages, opened]);

  // The place as the page is left. A layout effect, because its cleanup runs while this page is still there: an ordinary
  // cleanup runs after the next page took over, and where that one is shorter the browser has moved the window up by then.
  useLayoutEffect(() => {
    if (!enabled) return;
    leftRef.current = false;
    return () => {
      keep();
      leftRef.current = true;
    };
  }, [enabled, keep]);

  // Persist scroll (rAF-coalesced) + flush on hide/pagehide.
  useEffect(() => {
    if (!enabled) return;

    let rafPending = false;
    const flush = () => {
      rafPending = false;
      keep();
    };
    const onScroll = () => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(flush);
    };
    const onHide = () => flush();
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVis);

    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [enabled, keep]);
}
