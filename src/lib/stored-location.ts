/**
 * The place this browser measures distances from, as it is kept between visits, and whose it is.
 *
 * It belongs to a person, not to the device: on a shared phone the next member, or a child a parent hands it to, must
 * not see miles from the last one's place. A sign-out or a change of account in an open tab forgets it (below). When the
 * session ended while the app was closed nothing says so, and then the member's id kept with the place tells.
 *
 * Apart from src/lib/geo.ts, which holds the live value, so that the root layout can follow the signed-in person
 * without loading more than this.
 */
import type { User } from "@supabase/supabase-js";
import type { LatLng } from "@/lib/geo";
import { isManagedUser } from "@/lib/managed-children";
import { onPersonGone, onPerUserReset } from "@/lib/per-user-state";

const KEY = "openrun.userLoc.v1";
/** Copies of the position by earlier versions: setup's, which nothing ever read, and one for as long as the tab. */
const LEFT_BEHIND = { local: "openrun.home_coords", session: KEY };

export type StoredLocation = {
  /** When it was set (ms epoch). */
  at: number;
  coords: LatLng;
  /** "manual" for a place the member typed or picked; a position from the device says nothing. */
  source?: "manual";
  /** The name of a typed place. */
  label?: string;
};
/** Without an owner: set by a visitor who was not signed in, or by a version from before places had one. */
type Kept = StoredLocation & { owner?: string };

/** Who is signed in: undefined until this tab has heard it, null for nobody. */
let viewer: { id: string; managed: boolean } | null | undefined;
/** Told when the place may have changed; `gone` when the one in use is no longer this person's. */
const listeners = new Set<(gone: boolean) => void>();

const tell = (gone: boolean) => listeners.forEach((listener) => listener(gone));

export function onStoredLocationChange(listener: (gone: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readKept(): Kept | null {
  if (typeof window === "undefined") return null;
  try {
    const kept = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as Kept | null;
    if (typeof kept?.coords?.lat !== "number" || typeof kept.coords.lng !== "number") return null;
    return { ...kept, at: typeof kept.at === "number" ? kept.at : 0 };
  } catch {
    return null;
  }
}

function write(kept: Kept) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* storage unavailable: it lasts as long as the tab */
  }
}

function remove() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
}

function removeLeftBehind() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(LEFT_BEHIND.local);
    window.sessionStorage.removeItem(LEFT_BEHIND.session);
  } catch {
    /* storage unavailable */
  }
}

/** The kept place, if the person using this browser may see it. Somebody's place waits until they are known to be here. */
export function readStoredLocation(): StoredLocation | null {
  const kept = readKept();
  if (!kept || (kept.owner && kept.owner !== viewer?.id)) return null;
  return kept;
}

export function writeStoredLocation(place: StoredLocation): void {
  write(viewer ? { ...place, owner: viewer.id } : place);
}

/** Forgets the place, also the one in use. */
export function forgetStoredLocation(): void {
  remove();
  tell(true);
}

/**
 * The root layout says who is signed in, with every auth event. A place nobody owns becomes this member's; a managed
 * child never takes one over, because it was set by whoever used the browser before, most likely their parent.
 */
export function followLocationViewer(user: User | null): void {
  if (viewer !== undefined && (viewer?.id ?? null) === (user?.id ?? null)) return;
  removeLeftBehind();
  viewer = user ? { id: user.id, managed: isManagedUser(user) } : null;
  let gone = false;
  if (viewer) {
    const kept = readKept();
    gone = kept?.owner ? kept.owner !== viewer.id : viewer.managed;
    if (gone) remove();
    else if (kept && !kept.owner) write({ ...kept, owner: viewer.id });
  }
  tell(gone);
}

onPersonGone(forgetStoredLocation);
onPerUserReset(forgetStoredLocation);

/** Test helper: as when the tab was opened. */
export function __resetStoredLocationForTests(): void {
  viewer = undefined;
}
