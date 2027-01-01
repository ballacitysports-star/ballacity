// Distance unit helpers. The DB stores kilometers (legacy column name
// `travel_radius_km`) and miles (`distance_mi`); the UI renders whichever unit
// the viewer's region uses.
import type { DistanceUnit } from "./measurement-system";

const KM_PER_MI = 1.609344;

/**
 * Single shared ceiling for every distance/radius control in the app
 * (~half the earth's circumference, i.e. effectively "anywhere").
 */
export const MAX_DISTANCE_MI = 12500;

/** The cap expressed in the viewer's unit, rounded to a whole number. */
export function maxDistanceInUnit(unit: DistanceUnit): number {
  return unit === "km" ? Math.round(MAX_DISTANCE_MI * KM_PER_MI) : MAX_DISTANCE_MI;
}

/** Clamp a mile value into 1…MAX_DISTANCE_MI (null passes through). */
export function clampDistanceMi<T extends number | null | undefined>(value: T): T {
  if (value == null || Number.isNaN(value)) return value;
  return Math.min(MAX_DISTANCE_MI, Math.max(1, value as number)) as T;
}

/** A limit on how far away a game may be, or null for none: the far end of the slider is "anywhere", which is none. */
export function distanceLimitMi(value: unknown): number | null {
  if (typeof value !== "number" || !(value > 0) || value >= MAX_DISTANCE_MI) return null;
  return clampDistanceMi(value);
}

export function miToKm(mi: number): number {
  return Math.round(mi * KM_PER_MI);
}

/** What setup used to save, as 15 km, for everybody who did not touch its slider: nobody's choice. */
const NEVER_CHOSEN_MI = 9;

/** The distance saved on a profile, or null when the member never chose one. MAX_DISTANCE_MI is a choice: any. */
export function chosenDistanceMi(savedMi: number | null | undefined): number | null {
  return !savedMi || savedMi === NEVER_CHOSEN_MI ? null : savedMi;
}

/** What a profile keeps of a distance picked on the slider (null for any): whole miles, and never the number above. */
export function distanceToSave(pickedMi: number | null): number {
  if (pickedMi == null) return MAX_DISTANCE_MI;
  const mi = clampDistanceMi(Math.round(pickedMi));
  return mi === NEVER_CHOSEN_MI ? mi + 1 : mi;
}

/** How far a post says its member travels while they chose no distance, or any. */
export const POST_TRAVEL_MI = 25;

/** How far a post says its member travels, in the column's whole kilometres, by the distance on their profile. */
export function postTravelKm(savedMi: number | null | undefined): number {
  return miToKm(distanceLimitMi(chosenDistanceMi(savedMi)) ?? POST_TRAVEL_MI);
}

export function kmToMi(km: number | null | undefined): number {
  if (km == null) return 0;
  return Math.round(km / KM_PER_MI);
}

/**
 * Render a mile-based value in the viewer's unit.
 * `decimals` controls the rounding of the displayed number.
 */
export function formatDistance(
  valueMi: number | null | undefined,
  unit: DistanceUnit,
  decimals = 0,
): string {
  if (valueMi == null || Number.isNaN(valueMi)) return "";
  const value = unit === "km" ? valueMi * KM_PER_MI : valueMi;
  return `${value.toFixed(decimals)} ${unit}`;
}

/** Where a player is and how far they go, in one line ("Brooklyn · travels up to 25 mi"); "" when neither is known. */
export function placeAndReach(
  city: string,
  savedMi: number | null | undefined,
  unit: DistanceUnit,
): string {
  const reachMi = chosenDistanceMi(savedMi);
  if (reachMi == null) return city;
  const far =
    distanceLimitMi(reachMi) == null ? "any distance" : `up to ${formatDistance(reachMi, unit)}`;
  return city ? `${city} · travels ${far}` : `Travels ${far}`;
}

/**
 * Round distance presets expressed in the viewer's unit, with the underlying
 * mile value used for filtering/sorting. Keeps chips readable in both systems
 * (5/10/25/50/100 mi vs 5/10/25/50/100 km) instead of showing 8/16/40 km.
 */
export function distancePresets(
  unit: DistanceUnit,
  steps: number[] = [5, 10, 25, 50, 100],
): { mi: number; label: string }[] {
  const presets = steps
    .filter((v) => (unit === "km" ? v / KM_PER_MI : v) <= MAX_DISTANCE_MI)
    .map((v) => ({
      mi: unit === "km" ? v / KM_PER_MI : v,
      label: `${v} ${unit}`,
    }));
  // Top end: one shared cap so no control can ask for more than 12,500 mi.
  presets.push({
    mi: MAX_DISTANCE_MI,
    label: `${maxDistanceInUnit(unit).toLocaleString("en-US")} ${unit} (anywhere)`,
  });
  return presets;
}

/** Render a kilometer-based value in the viewer's unit. */
export function formatDistanceFromKm(
  valueKm: number | null | undefined,
  unit: DistanceUnit,
  decimals = 0,
): string {
  if (valueKm == null || Number.isNaN(valueKm)) return "";
  const value = unit === "km" ? valueKm : valueKm / KM_PER_MI;
  return `${value.toFixed(decimals)} ${unit}`;
}

/**
 * Stops on the distance slider, in the viewer's unit. Dense where people
 * choose (a few miles to a few dozen), sparse further out; the last stop is
 * "any distance". A fixed table, so a value maps to a stop and back exactly.
 */
export const DISTANCE_SLIDER_STOPS = [
  1, 2, 3, 5, 7, 10, 15, 20, 25, 30, 40, 50, 60, 75, 100, 150, 200, 300, 500,
] as const;

/** Slider position for a limit in miles; the last position means any distance. */
export function distanceSliderIndex(
  valueMi: number | null | undefined,
  unit: DistanceUnit,
): number {
  const any = DISTANCE_SLIDER_STOPS.length;
  if (valueMi == null || Number.isNaN(valueMi) || valueMi <= 0) return any;
  if (valueMi >= MAX_DISTANCE_MI) return any;
  const inUnit = unit === "km" ? valueMi * KM_PER_MI : valueMi;
  let best = 0;
  for (let i = 1; i < DISTANCE_SLIDER_STOPS.length; i++) {
    if (
      Math.abs(DISTANCE_SLIDER_STOPS[i] - inUnit) < Math.abs(DISTANCE_SLIDER_STOPS[best] - inUnit)
    )
      best = i;
  }
  return best;
}

/** The limit in miles for a slider position, or null for any distance. */
export function distanceFromSliderIndex(index: number, unit: DistanceUnit): number | null {
  const stop = DISTANCE_SLIDER_STOPS[Math.round(index)];
  if (stop == null) return null;
  return unit === "km" ? stop / KM_PER_MI : stop;
}
