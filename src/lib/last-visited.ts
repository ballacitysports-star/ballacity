/**
 * Remembers the last in-app page the user visited so refreshes or
 * bookmark/OAuth returns to `/` can restore that page instead of the
 * marketing landing.
 */
import { sanitizeNextPath } from "@/lib/safe-next-path";

export const LAST_VISITED_KEY = "openrun:last-visited";

// The staff consoles (/superadmin, /admin and every /admin/* page) are never remembered. A member who opens one is
// sent home ("/"), and the home page restores the last-visited page: had the console been remembered, that would be
// the console again, which sends them home again, in a loop that never ends. /staff is skipped for the same reason:
// it forwards staff straight into their console, so restoring it would restart the loop for an account whose staff
// access was just withdrawn. Restoring it would only forward them again, so nothing is lost.
const SKIP_EXACT = new Set(["/", "/auth", "/reset-password", "/superadmin", "/admin", "/staff"]);
const SKIP_PREFIXES = [
  "/auth/",
  "/reset-password/",
  "/superadmin/",
  "/admin/",
  "/staff/",
  // An emailed handover link carries a one-time token in its path: never remembered.
  "/handover/",
  "/api/",
  "/.well-known/",
  "/.mcp/",
  "/.lovable",
];

function isRecordable(pathname: string): boolean {
  // The router matches the decoded path in any letter case, so "/Superadmin" and "/%73uperadmin" open the same console
  // as "/superadmin".
  let decoded = pathname;
  try {
    decoded = decodeURI(pathname);
  } catch {
    /* a malformed escape: compare the path as written */
  }
  const path = decoded.toLowerCase();
  if (SKIP_EXACT.has(path)) return false;
  return !SKIP_PREFIXES.some((p) => path.startsWith(p));
}

/**
 * The address without what these pages keep themselves. Restored with it, the page's own sports would count as a link's
 * (areLinkSports), and a link's would be back with every start of the app. The feed has its sports, its order, its
 * distance and its sections in its settings, where another device may have changed them since, and "Today" was about the
 * day it was picked; the lists restore all they show (usePersistedSearch) but an open post.
 */
function withoutKeptState(path: string): string {
  const u = new URL(path, window.location.origin);
  if (u.pathname === "/feed")
    for (const own of ["sport", "sort", "dist", "urgent", "foryou", "day"])
      u.searchParams.delete(own);
  else if (["/players", "/teams", "/trainers"].includes(u.pathname)) {
    const post = u.searchParams.get("post");
    u.search = post ? `?${new URLSearchParams({ post })}` : "";
  }
  return `${u.pathname}${u.search}${u.hash}`;
}

export function rememberLastVisited(href: string): void {
  try {
    if (typeof window === "undefined") return;
    // href may be a full URL or a path — normalize via URL against origin.
    const u = new URL(href, window.location.origin);
    if (u.origin !== window.location.origin) return;
    if (!isRecordable(u.pathname)) return;
    const value = `${u.pathname}${u.search}${u.hash}`;
    window.localStorage.setItem(LAST_VISITED_KEY, value);
  } catch {
    /* ignore */
  }
}

export function readLastVisited(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(LAST_VISITED_KEY);
    if (!raw) return null;
    const safe = sanitizeNextPath(raw);
    if (!safe) return null;
    const pathOnly = safe.split(/[?#]/)[0] ?? "";
    if (!isRecordable(pathOnly)) return null;
    return withoutKeptState(safe);
  } catch {
    return null;
  }
}

export function clearLastVisited(): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(LAST_VISITED_KEY);
  } catch {
    /* ignore */
  }
}
