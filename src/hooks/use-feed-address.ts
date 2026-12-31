import { useEffect, useRef } from "react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { OWN_SETTINGS, OWN_SPORTS } from "@/lib/default-sports";
import { feedAddressDiffers } from "@/lib/feed-url";

/**
 * Keeps Home's address in step with what it shows, so a reload, Back and a shared address find it again. `address` is
 * the one on screen, `next` what it should say (feedAddress), `fromLink` whether its sports are a link's. The history
 * entry is marked by that (OWN_SPORTS, OWN_SETTINGS).
 *
 * The page keeps its place: a sport, a day or a search picked half way down the list must not throw the member back to
 * the top. Only the switch between the games to come and the finished ones starts at the top, as a new page would.
 *
 * It writes once the last navigation has rendered, never before. Until then that navigation still has to put the page
 * where it belongs (the top after a tap on Home, the old place after Back), and a write would take that over.
 */
export function useFeedAddress({
  address,
  next,
  fromLink,
  on,
}: {
  address: Record<string, unknown>;
  next: Record<string, unknown>;
  fromLink: boolean;
  /** Off for a visitor on the way to signing in: a write would fight the redirect to /auth. */
  on: boolean;
}): void {
  const router = useRouter();
  const navigate = useNavigate({ from: "/feed" });
  const rendered = useRouterState({ select: (s) => s.resolvedLocation?.state.__TSR_key });
  /** The history entry written last, and what was to be written there. */
  const written = useRef<{ key: string | undefined; said: string } | null>(null);

  // After every render, because every setting of the page is in the address. Most find nothing to write.
  useEffect(() => {
    const { pathname, state } = router.latestLocation;
    if (!on || state.__TSR_key !== rendered || !/^\/feed\/?$/.test(pathname)) return;
    // Once for each change, also where the address cannot hold it as it is (half an emoji in the search): compared
    // again, it would be written for ever.
    const said = JSON.stringify([next, fromLink]);
    const last = written.current;
    if (last && last.key === rendered && last.said === said) return;
    const marked = fromLink ? state.ownSettings && !state.ownSports : state.ownSports;
    if (!feedAddressDiffers(address, next) && marked) return;
    navigate({
      search: next as never,
      state: fromLink ? OWN_SETTINGS : OWN_SPORTS,
      replace: true,
      resetScroll: address.tab !== (next.tab ?? "upcoming"),
    }).catch((e) => console.warn("feed url sync skipped", e));
    written.current = { key: router.latestLocation.state.__TSR_key, said };
  });
}
