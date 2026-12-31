import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter, type HistoryLocation } from "@tanstack/react-router";

/**
 * A long list finds its place again: an item that was in view, where in the window it stood, and how many pages of the
 * list there were. By an item, because what stands above it can be missing, new or still on its way. How far down the
 * window was counts only above the list, and when the list no longer has that item.
 *
 * The place belongs to the history entry it was left on. A reload, Back and Forward come to that entry again, however
 * much later; a tap on the page's tab and a link make a new one, which starts at the top.
 *
 * TanStack Router's own `scrollRestoration` goes by the entry too, but only knows how far down the window was. A list
 * that starts with its first page again is not long enough for that.
 */
export interface UseScrollRestoreOptions {
  /** Current visible-page count for infinite lists. Persisted alongside the place. */
  pages?: number;
  /** Called on restore so lists can rehydrate their page count. */
  onRestorePages?: (pages: number) => void;
  /** Disable persistence entirely (e.g. when list is empty / loading). */
  enabled?: boolean;
}

interface Place {
  /** The history entry. */
  at: string;
  /** The item to find it by, and how far below the top of the window that started. */
  item?: { id: string; top: number };
  y: number;
  pages?: number;
}

const PREFIX = "openrun:scroll:";
/** For how many entries a place is kept. A page that writes its own address has a new one with each change of it. */
const KEPT = 20;
/** For how long the page is held at its place, or looks for it, unless the member moves on. */
const RESTORE_MAX_MS = 3000;
/** What only a person does. The scrolling done here fires none of these. */
const GESTURES = ["wheel", "touchmove", "keydown"];
const CONTROL = "button, a, input, [role=radio]";
/** Each item of the list carries this, with an id that is the same on the next visit. */
const ITEM = "data-list-item";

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

const allItems = () => [...document.querySelectorAll<HTMLElement>(`[${ITEM}]`)];
const idOf = (item: Element) => item.getAttribute(ITEM);

/** How far down the page an item starts. Not where it is drawn: a card slides into its place as it appears. */
function topOf(item: HTMLElement): number {
  let top = 0;
  for (let at: Element | null = item; at instanceof HTMLElement; at = at.offsetParent)
    top += at.offsetTop;
  return top;
}

/** Where in the window each item stands. */
const itemsNow = () =>
  allItems().map((item) => ({
    id: idOf(item)!,
    top: topOf(item) - window.scrollY,
    height: item.offsetHeight,
  }));

/**
 * The item to find the place by: the one just pressed, which is what the member comes back from, else the first in view,
 * else the last one above. None while the list begins further down.
 */
function itemInView(pressed: string | null): Place["item"] {
  const started = itemsNow().filter(({ top }) => top < window.innerHeight);
  if (started.length === 0 || started[0].top > 0) return undefined;
  const inView = started.filter(({ top, height }) => top + height > 0);
  const { id, top } =
    inView.find((item) => item.id === pressed) ?? inView[0] ?? started[started.length - 1];
  return { id, top };
}

/** Whether that item still stands where it stood in the window. */
const stands = ({ id, top }: NonNullable<Place["item"]>) =>
  itemsNow().some((item) => item.id === id && Math.abs(item.top - top) <= 1);

/**
 * Whether the page is finding its place. For a moment it is also held there: what comes in above moves nothing in view.
 */
export function useScrollRestore(key: string, opts: UseScrollRestoreOptions = {}): boolean {
  const { pages, onRestorePages, enabled = true } = opts;
  const router = useRouter();
  const { history } = router;
  /** Where the page was opened. Its own address, written soon after, is another entry. */
  const [opened] = useState(() => history.location);
  /** The entry the page is on now. By the time it is left, the history has the next page's. */
  const entryRef = useRef(entryOf(opened));
  const pagesRef = useRef<number | undefined>(pages);
  pagesRef.current = pages;
  const onRestorePagesRef = useRef(onRestorePages);
  onRestorePagesRef.current = onRestorePages;
  /**
   * "there": the stored place was found again, or there was none. Until then nothing is kept: the window is not there yet.
   * "let go": the member did something before it was found, and the page moves no more. That can be leaving, so what is
   * stored stays, until they go on here: a scroll, another address of the page, a tap on an item.
   */
  const stateRef = useRef<"looking" | "let go" | "there">("looking");
  /** The item in view as they were let go, or the first one where the list began further down. */
  const stoodRef = useRef<Place["item"]>(undefined);
  /** The page has been left: what the window shows from then on is the next page's place. */
  const leftRef = useRef(false);
  const pressedRef = useRef<string | null>(null);
  const [finding, setFinding] = useState(false);
  /** While the page finds its place: ends that, and the member goes on from where they are now. */
  const goOnRef = useRef<(() => void) | null>(null);

  const keep = useCallback(() => {
    const at = entryRef.current;
    if (!at || stateRef.current !== "there" || leftRef.current) return;
    const item = itemInView(pressedRef.current);
    keepPlace(key, { at, item, y: window.scrollY, pages: pagesRef.current });
  }, [key]);

  const goesOnHere = useCallback(() => {
    if (stateRef.current === "let go") stateRef.current = "there";
  }, []);

  useLayoutEffect(
    () =>
      history.subscribe(({ location, action }) => {
        if (location.pathname !== opened.pathname) return;
        entryRef.current = entryOf(location);
        // A tap on the page's own tab: from the top, also when the old place has not been found by then.
        if (action.type === "PUSH") goOnRef.current?.();
        goesOnHere();
      }),
    [history, opened, goesOnHere],
  );

  // Restore on mount.
  useEffect(() => {
    if (!enabled) return;
    if (stateRef.current !== "looking") return;

    const place = readPlaces(key).find((p) => p.at === entryOf(opened));
    if (!place) {
      stateRef.current = "there";
      return;
    }
    const until = performance.now() + RESTORE_MAX_MS;
    let frame = 0;
    /** Where the window was put last; null while its place is out of reach. */
    let aim: number | null = null;
    const isAt = (y: number) => Math.abs(window.scrollY - y) <= 1;

    const look = () => {
      const late = performance.now() > until;
      const item = place.item && allItems().find((i) => idOf(i) === place.item!.id);
      if (!item && typeof place.pages === "number") onRestorePagesRef.current?.(place.pages);
      const y = item ? topOf(item) - place.item!.top : place.y;
      const reachable = document.documentElement.scrollHeight - window.innerHeight;
      const top = Math.max(0, Math.min(y, reachable));
      // Moved from there without a gesture: by the scroll bar, or a screen reader.
      if (aim !== null && !isAt(aim) && !isAt(top)) return goOn();
      aim = late || reachable >= y - 1 ? top : null;
      if (aim !== null) {
        if (!isAt(aim)) window.scrollTo({ top: aim, behavior: "instant" as ScrollBehavior });
        // Without the item this is only near it: more of the list can be on its way.
        if (item || !place.item || late) stateRef.current = "there";
      }
      if (late) stop();
      else frame = requestAnimationFrame(look);
    };
    const goOn = () => {
      stateRef.current = "there";
      stop();
    };
    const letGo = () => {
      if (stateRef.current === "looking") {
        stateRef.current = "let go";
        stoodRef.current = itemInView(null) ?? itemsNow()[0];
      }
      stop();
    };
    // Nothing moves under a finger any more once the window is there. Before that a press on a control ends the search:
    // what they press must stay where it is, and a filter changes the very list that is looked through.
    const onPress = (e: Event) => {
      if (aim !== null || (e.target instanceof Element && e.target.closest(CONTROL))) letGo();
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      document.documentElement.style.overflowAnchor = "";
      stopRouter();
      for (const gesture of GESTURES) window.removeEventListener(gesture, letGo);
      window.removeEventListener("pointerdown", onPress, true);
      goOnRef.current = null;
      setFinding(false);
    };
    // The router moves the window too, once it has shown the page.
    const stopRouter = router.subscribe("onRendered", () => {
      aim = null;
    });
    for (const gesture of GESTURES) window.addEventListener(gesture, letGo, { passive: true });
    window.addEventListener("pointerdown", onPress, true);
    goOnRef.current = goOn;
    setFinding(true);
    // Some browsers hold the page themselves when something comes in above. Not both at once.
    document.documentElement.style.overflowAnchor = "none";
    frame = requestAnimationFrame(look);
    return stop;
  }, [key, enabled, opened, router]);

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
      // The browser scrolls too, to keep what is in view where it is as something above it comes or goes.
      if (stateRef.current === "let go" && !(stoodRef.current && stands(stoodRef.current)))
        goesOnHere();
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(flush);
    };
    const onHide = () => flush();
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const onClick = (e: MouseEvent) => {
      const item = e.target instanceof Element ? e.target.closest(`[${ITEM}]`) : null;
      pressedRef.current = item && idOf(item);
      if (item) goesOnHere();
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("click", onClick, true);

    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("click", onClick, true);
    };
  }, [enabled, keep, goesOnHere]);

  return finding;
}
