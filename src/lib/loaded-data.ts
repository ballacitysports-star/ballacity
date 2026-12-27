import { notifyManager, type QueryClient } from "@tanstack/react-query";
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { trackLoadedData, type SeenIdentity } from "@/lib/auth-identity";
import { clearLastVisited } from "@/lib/last-visited";
import { forgetLoadedData } from "@/lib/per-user-state";

/**
 * Empties the query cache for the next person, and has what is on screen load again for them.
 *
 * Each query is emptied, then removed. Emptied, so the screens on it lose the answer and a request
 * still out is ignored when it answers. Removed, so the next render builds it anew: with the next
 * person's key, and as a first load. The client's own calls each do half of that: clear() leaves a
 * mounted screen on the removed query, with its answer or its spinner, until it happens to render
 * again; resetQueries() asks again at once, before the page has rendered for the next person, so
 * with the previous person's keys.
 */
export function dropLoadedQueries(client: QueryClient): void {
  const queries = client.getQueryCache();
  const dropped = queries.getAll();
  notifyManager.batch(() => {
    for (const query of dropped) {
      query.reset();
      queries.remove(query);
    }
  });

  // A change still waiting for a connection is never sent for the next person. One already on its
  // way is forgotten once it answers; until then useMyPrivacy counts it.
  const changes = client.getMutationCache();
  for (const change of changes.getAll()) {
    const forget = () => changes.remove(change);
    if (change.state.status === "pending" && !change.state.isPaused) {
      change.continue().then(forget, forget);
    } else {
      forget();
    }
  }

  // The page has rendered for the next person by now. A screen with no reason to render again (it
  // was still loading) is moved to the new query here.
  setTimeout(() => {
    for (const query of dropped) {
      for (const observer of [...query.observers]) observer.setOptions(observer.options);
    }
  });
}

/**
 * The root layout's part for the data this tab has loaded: call the result with every auth event.
 *
 * Only identity transitions count. TOKEN_REFRESHED / INITIAL_SESSION fire on every mount and every
 * ~hour of tab focus: invalidating on those thrashes the router and can 401-storm protected
 * queries. The same goes for SIGNED_IN with the user already signed in: supabase-js re-emits it
 * whenever a tab opens or becomes visible, and broadcasts it to every other tab, so each new tab
 * reloaded every query everywhere. INITIAL_SESSION only records who is signed in, without reloading.
 */
export function followLoadedData(
  queryClient: QueryClient,
  router: { clearCache: () => void; invalidate: () => unknown },
): (event: AuthChangeEvent, session: Session | null) => void {
  // The identity this tab last reacted to (undefined until the first event).
  let seen: SeenIdentity = undefined;
  return (event, session) => {
    const step = trackLoadedData(seen, event, session);
    seen = step.seen;
    if (step.loaded === "drop") {
      // Before router.invalidate(): a loader takes what the query cache has.
      dropLoadedQueries(queryClient);
      forgetLoadedData();
      // Pages left earlier would show what their loaders read while they load again.
      router.clearCache();
      // `/` restores the last visited page: the next person starts without one.
      clearLastVisited();
      router.invalidate();
    } else if (step.loaded === "reload") {
      router.invalidate();
      queryClient.invalidateQueries();
    }
  };
}
