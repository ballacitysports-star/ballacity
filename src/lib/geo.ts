import { useCallback, useEffect, useSyncExternalStore } from "react";
import { recordDenial } from "@/lib/location-denial-telemetry";
import {
  __resetStoredLocationForTests,
  forgetStoredLocation,
  onStoredLocationChange,
  readStoredLocation,
  writeStoredLocation,
} from "@/lib/stored-location";

export type LatLng = { lat: number; lng: number };
export type GeoStatus = "idle" | "prompting" | "granted" | "denied" | "unsupported";

/** How long a stored fix counts as "fresh" before we label it remembered. */
const CACHE_TTL_MS = 10 * 60 * 1000;

export const MI_PER_KM = 0.621371;
export const KM_PER_MI = 1.609344;

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** What every distance in the UI is measured from. */
export type Origin = {
  coords: LatLng;
  /** A device fix, a place the member typed, or the middle of the city on their profile. */
  kind: "device" | "place" | "city";
  /** The name of the place or city; a device fix has none. */
  label: string | null;
  /** The distances are rough: from an old fix, or from the middle of a city. */
  approx: boolean;
};

type LocationState = {
  /** This browser's position: a device fix or a typed-in place. */
  coords: LatLng | null;
  status: GeoStatus;
  /** When `coords` were captured (ms epoch), or null when we have none. */
  fixedAt: number | null;
  /** True when coords come from the remembered last-granted fix, not a fresh read. */
  remembered: boolean;
  /** Where the current coords came from — a device fix or a typed-in place. */
  source: "device" | "manual" | null;
  /** Label of the manually chosen place, when source is "manual". */
  label: string | null;
  /** Why the last attempt failed ("denied" | "blocked" | "timeout" | "unavailable"). */
  error: "denied" | "blocked" | "timeout" | "unavailable" | null;
  /** The middle of the member's own city, for as long as there is no position. Never stored (setAreaOrigin). */
  area: { coords: LatLng; label: string } | null;
};
type LocationSnapshot = LocationState & { origin: Origin | null };

const EMPTY: LocationSnapshot = {
  coords: null,
  status: "idle",
  fixedAt: null,
  remembered: false,
  source: null,
  label: null,
  error: null,
  area: null,
  origin: null,
};

let snapshot: LocationSnapshot = EMPTY;
const listeners = new Set<() => void>();
let hydrated = false;
/** Counts the people this tab has had. */
let person = 0;

/** For an answer that takes a while: whether whoever asked is still the one who is here. */
export function sameViewer(): () => boolean {
  const asker = person;
  return () => asker === person;
}

function emit() {
  for (const l of [...listeners]) l();
}

function originOf({ coords, source, label, remembered, area }: LocationState): Origin | null {
  if (coords) {
    return { coords, kind: source === "manual" ? "place" : "device", label, approx: remembered };
  }
  return area && { coords: area.coords, kind: "city", label: area.label, approx: true };
}

function setSnapshot(next: LocationState) {
  snapshot = { ...next, origin: originOf(next) };
  emit();
}

/** Forget the remembered fix (used by "reset location" affordances). */
export function clearRememberedLocation() {
  forgetStoredLocation();
}

function load() {
  const kept = readStoredLocation();
  if (!kept) return;
  const manual = kept.source === "manual";
  setSnapshot({
    ...snapshot,
    coords: kept.coords,
    status: "granted",
    fixedAt: kept.at,
    // A typed place does not grow old: it is where the member said, not where they were.
    remembered: !manual && Date.now() - kept.at > CACHE_TTL_MS,
    source: manual ? "manual" : "device",
    label: (manual && kept.label) || null,
    error: null,
  });
}

/** Load the remembered fix once, after hydration, so SSR/CSR markup matches. */
function hydrateOnce() {
  if (hydrated) return;
  hydrated = true;
  load();
}

// Another person took over, or the one whose place it is turned out to be here.
onStoredLocationChange((gone) => {
  if (gone) {
    person++;
    setSnapshot(EMPTY);
  } else if (hydrated && !snapshot.coords) load();
});

/** The single viewer location every distance in the app is derived from. */
export function getViewerLocation(): LocationSnapshot {
  return snapshot;
}

/**
 * Set the viewer location from a place the user typed in. This is the fallback
 * when the browser refuses to share a position (blocked permission, embedded
 * preview, unsupported browser) — distances still work, just from a chosen spot.
 */
export function setManualViewerLocation(coords: LatLng, label?: string): void {
  writeStoredLocation({ at: Date.now(), coords, source: "manual", label });
  setSnapshot({
    ...snapshot,
    coords,
    status: "granted",
    fixedAt: Date.now(),
    remembered: false,
    source: "manual",
    label: label ?? null,
    error: null,
  });
}

/** Measure from the middle of the member's own city while this browser has no position (use-area-origin.ts). */
export function setAreaOrigin(area: LocationState["area"]): void {
  if (JSON.stringify(area) === JSON.stringify(snapshot.area)) return;
  setSnapshot({ ...snapshot, area });
}

/**
 * Ask the browser for a position. Safe to call repeatedly: after a denial this
 * re-requests permission, which re-prompts in browsers where the user has since
 * cleared the block, and keeps the remembered fix visible meanwhile.
 *
 * Resolves with the resulting snapshot so callers can react (e.g. offer manual
 * entry) instead of leaving a tap with no visible effect. An answer that comes
 * after somebody else took over the browser is dropped: it was not theirs to give.
 */
export function requestViewerLocation(): Promise<LocationSnapshot> {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    setSnapshot({ ...snapshot, status: "unsupported", error: "unavailable" });
    void recordDenial(null);
    return Promise.resolve(snapshot);
  }
  setSnapshot({ ...snapshot, status: "prompting", error: null });
  const stillHere = sameViewer();
  return new Promise<LocationSnapshot>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(snapshot);
    };
    // Some embedded contexts never invoke either callback (permissions policy
    // blocks the request outright); don't leave the UI stuck on "Locating…".
    const watchdog = setTimeout(() => {
      if (settled) return;
      if (!stillHere()) return finish();
      setSnapshot({
        ...snapshot,
        status: "denied",
        remembered: !!snapshot.coords,
        error: "blocked",
      });
      finish();
    }, 12_000);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        clearTimeout(watchdog);
        if (!stillHere()) return finish();
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        writeStoredLocation({ at: Date.now(), coords });
        setSnapshot({
          ...snapshot,
          coords,
          status: "granted",
          fixedAt: Date.now(),
          remembered: false,
          source: "device",
          label: null,
          error: null,
        });
        finish();
      },
      (err) => {
        clearTimeout(watchdog);
        if (!stillHere()) return finish();
        // Keep the remembered coordinates: a denial shouldn't blank out distances
        // the viewer already saw.
        const code = err?.code;
        setSnapshot({
          ...snapshot,
          status: "denied",
          remembered: !!snapshot.coords,
          error:
            code === 1 ? "denied" : code === 3 ? "timeout" : code === 2 ? "unavailable" : "blocked",
        });
        void recordDenial(err);
        finish();
      },
      { enableHighAccuracy: false, maximumAge: 5 * 60 * 1000, timeout: 10_000 },
    );
  });
}

/** Why the browser gave no position, and what to do about it. `instead` is the other way on the screen that asks. */
export function locationProblem(error: LocationState["error"], instead: string): string | null {
  switch (error) {
    case "denied":
      return `Location is blocked for this site. Allow it in your browser's site settings (the lock or ⓘ icon in the address bar) and try again, or ${instead}.`;
    case "blocked":
      return `This view can't ask for your location. Open BallaCity in its own browser tab, or ${instead}.`;
    case "timeout":
      return `Your device took too long to find itself. Try again, or ${instead}.`;
    case "unavailable":
      return `Your device couldn't tell where it is. Try again, or ${instead}.`;
    default:
      return null;
  }
}

/** Human explanation of the current location state, for tooltips/help text. */
export function locationStatusExplanation(status: GeoStatus, remembered = false): string {
  switch (status) {
    case "granted":
      return remembered
        ? "Using your last known location. Refresh it for exact distances."
        : "Distances are measured from your current location.";
    case "prompting":
      return "Waiting for your device to share a position…";
    case "denied":
      return "Location is blocked for this site. Allow it in your browser's site settings, then tap again.";
    case "unsupported":
      return "This browser can't share a location, so distances can't be measured.";
    default:
      return "Share your location to see how far away each game is.";
  }
}

export function useUserLocation() {
  const snap = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
    () => EMPTY,
  );

  useEffect(() => {
    hydrateOnce();
  }, []);

  const request = useCallback(() => requestViewerLocation(), []);
  const forget = useCallback(() => clearRememberedLocation(), []);
  const setManual = useCallback(
    (coords: LatLng, label?: string) => setManualViewerLocation(coords, label),
    [],
  );

  return {
    coords: snap.coords,
    status: snap.status,
    fixedAt: snap.fixedAt,
    remembered: snap.remembered,
    source: snap.source,
    label: snap.label,
    error: snap.error,
    /** What to measure from: the position, else the member's own city. */
    origin: snap.origin,
    explanation: locationStatusExplanation(snap.status, snap.remembered),
    request,
    forget,
    setManual,
  };
}

/** Test helper: reset the shared store between cases. */
export function __resetViewerLocationForTests() {
  hydrated = false;
  snapshot = EMPTY;
  __resetStoredLocationForTests();
  emit();
}
