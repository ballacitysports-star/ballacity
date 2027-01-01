/**
 * The middle of a city, as a member writes it on their profile: where distances are measured from while this browser has
 * no position of its own (src/hooks/use-area-origin.ts).
 *
 * New York is known by heart, borough by borough, so that the pilot's members have distances at once and without a paid
 * lookup. The boroughs are not launch cities (that list makes the city pages), and cityForText does not read
 * "New York, New York", which is how the device's position is written out.
 */
import type { LatLng } from "@/lib/geo";
import { cityForText } from "@/lib/launch-cities";
import { onPersonGone, onPerUserReset } from "@/lib/per-user-state";

const CITY_HALL = { lat: 40.7128, lng: -74.006 };
const NEW_YORK = new Map<string, LatLng>([
  ["new york", CITY_HALL],
  ["new york city", CITY_HALL],
  ["nyc", CITY_HALL],
  ["manhattan", { lat: 40.7831, lng: -73.9712 }],
  ["brooklyn", { lat: 40.6782, lng: -73.9442 }],
  ["queens", { lat: 40.7282, lng: -73.7949 }],
  ["bronx", { lat: 40.8448, lng: -73.8648 }],
  ["staten island", { lat: 40.5795, lng: -74.1502 }],
]);
const IN_NEW_YORK = /^(ny|n\.y\.|nyc|new york|new york city|usa|us|united states)?$/;

/** "Brooklyn", "the Bronx", "Brooklyn NY", "Brooklyn, NY 11201, USA". Not "Brooklyn, OH". */
function newYorkPoint(text: string): LatLng | null {
  const [place, ...rest] = text
    .toLowerCase()
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/^the\s+/, "")
        .replace(/\s*\b\d{5}(-\d{4})?$/, ""),
    );
  const point =
    NEW_YORK.get(place) ?? NEW_YORK.get(place.replace(/\s+(ny|nyc|new york)$/, "")) ?? null;
  return point && rest.every((part) => IN_NEW_YORK.test(part)) ? point : null;
}

const KEY = "openrun.areaPoint.v1";

/** The answer of the last lookup, for this city only: one paid lookup for each city a member has, not one for each visit. */
function keptPoint(city: string): LatLng | null {
  if (typeof window === "undefined") return null;
  try {
    const kept = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as
      (LatLng & { city: string }) | null;
    if (kept?.city !== city.toLowerCase()) return null;
    if (typeof kept.lat !== "number" || typeof kept.lng !== "number") return null;
    return { lat: kept.lat, lng: kept.lng };
  } catch {
    return null;
  }
}

export function keepAreaPoint(city: string, { lat, lng }: LatLng): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ city: city.toLowerCase(), lat, lng }));
  } catch {
    /* storage unavailable: it is looked up again next time */
  }
}

// It names a city of the person who was here.
function forget() {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
}
onPersonGone(forget);
onPerUserReset(forget);

/** The middle of a city that is known by heart, the same for everyone, or null. */
export function cityPoint(city: string): LatLng | null {
  const launch = cityForText(city);
  return newYorkPoint(city) ?? (launch ? { lat: launch.lat, lng: launch.lng } : null);
}

/** The middle of the viewer's city where that is known without asking, or null. */
export function knownAreaPoint(city: string): LatLng | null {
  return cityPoint(city) ?? keptPoint(city);
}

/** The city at a position, as a profile has it ("Brooklyn, New York"), or null where it cannot be told. */
export async function cityAt({ lat, lng }: LatLng): Promise<string | null> {
  try {
    const { reverseGeocode } = await import("@/lib/geocode.functions");
    return (await reverseGeocode({ data: { lat, lng } })).city || null;
  } catch {
    return null;
  }
}

/** A city as it is named in a line of text: "New York, New York" is "New York", and "brooklyn" is "Brooklyn". */
export function areaName(city: string): string {
  const name = city.split(",")[0].trim();
  if (name !== name.toLowerCase()) return name;
  return name === "nyc" ? "NYC" : name.replace(/(^|\s)\p{L}/gu, (first) => first.toUpperCase());
}
