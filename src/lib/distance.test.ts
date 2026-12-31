import { describe, it, expect } from "vitest";
import {
  kmToMi,
  miToKm,
  DISTANCE_SLIDER_STOPS,
  MAX_DISTANCE_MI,
  distanceFromSliderIndex,
  distanceLimitMi,
  distanceSliderIndex,
  distanceToSave,
  chosenDistanceMi,
  placeAndReach,
  postTravelKm,
} from "./distance";

describe("distance helpers", () => {
  describe("kmToMi", () => {
    it("returns 0 for null/undefined", () => {
      expect(kmToMi(null)).toBe(0);
      expect(kmToMi(undefined)).toBe(0);
    });
    it("returns 0 for 0 km", () => {
      expect(kmToMi(0)).toBe(0);
    });
    it("converts known values (rounded)", () => {
      expect(kmToMi(1.609344)).toBe(1);
      expect(kmToMi(16.09344)).toBe(10);
      expect(kmToMi(40)).toBe(25); // 24.85 → 25
      expect(kmToMi(80)).toBe(50); // 49.71 → 50
      expect(kmToMi(161)).toBe(100);
    });
    it("rounds to the nearest mile", () => {
      expect(kmToMi(1)).toBe(1); // 0.621 → 1
      expect(kmToMi(2)).toBe(1); // 1.243 → 1
      expect(kmToMi(3)).toBe(2); // 1.864 → 2
    });
  });

  describe("miToKm", () => {
    it("returns 0 for 0 mi", () => {
      expect(miToKm(0)).toBe(0);
    });
    it("converts known values (rounded)", () => {
      expect(miToKm(1)).toBe(2); // 1.609 → 2
      expect(miToKm(10)).toBe(16); // 16.09 → 16
      expect(miToKm(25)).toBe(40); // 40.23 → 40
      expect(miToKm(50)).toBe(80); // 80.47 → 80
      expect(miToKm(100)).toBe(161); // 160.93 → 161
    });
  });

  describe("round-trip stability", () => {
    it("mi → km → mi preserves the original mile value for filter chip values", () => {
      for (const mi of [5, 10, 25, 50, 100]) {
        expect(kmToMi(miToKm(mi))).toBe(mi);
      }
    });
  });
});

describe("distanceLimitMi", () => {
  it.each([
    [10, 10],
    [0.5, 1],
    [MAX_DISTANCE_MI - 1, MAX_DISTANCE_MI - 1],
    // The far end of the slider is anywhere, which is no limit.
    [MAX_DISTANCE_MI, null],
    [MAX_DISTANCE_MI * 2, null],
    [0, null],
    [-3, null],
    [Number.NaN, null],
    [null, null],
    [undefined, null],
    ["10", null],
  ])("%j is %j", (value, limit) => expect(distanceLimitMi(value)).toBe(limit));
});

describe("placeAndReach", () => {
  it.each([
    ["Brooklyn", 25, "Brooklyn · travels up to 25 mi"],
    ["Brooklyn", MAX_DISTANCE_MI, "Brooklyn · travels any distance"],
    ["Brooklyn", null, "Brooklyn"],
    ["", 25, "Travels up to 25 mi"],
    ["", MAX_DISTANCE_MI, "Travels any distance"],
    ["", 0, ""],
    // What setup used to save for everybody who did not touch its slider says nothing about them.
    ["Brooklyn", 9, "Brooklyn"],
  ])("%j and %j mi read %j", (city, reach, line) => {
    expect(placeAndReach(city, reach, "mi")).toBe(line);
  });

  it("is in the viewer's unit", () => {
    expect(placeAndReach("Paris", 25, "km")).toBe("Paris · travels up to 40 km");
  });
});

describe("the distance on a profile", () => {
  it("is a choice, any distance included, unless it is none or setup's old untouched 15 km", () => {
    for (const mi of [1, 10, 50, MAX_DISTANCE_MI]) expect(chosenDistanceMi(mi)).toBe(mi);
    for (const mi of [null, undefined, 0, 9]) expect(chosenDistanceMi(mi)).toBeNull();
  });

  it("is what a post says, in whole kilometres, and 25 miles for none and for any", () => {
    expect(postTravelKm(10)).toBe(16);
    expect(postTravelKm(50)).toBe(80);
    for (const mi of [null, undefined, 0, 9, MAX_DISTANCE_MI]) expect(postTravelKm(mi)).toBe(40);
  });

  it("stays a choice whichever stop was picked, and posts say that distance", () => {
    expect(distanceToSave(null)).toBe(MAX_DISTANCE_MI);
    for (const unit of ["mi", "km"] as const) {
      DISTANCE_SLIDER_STOPS.forEach((stop, index) => {
        const saved = distanceToSave(distanceFromSliderIndex(index, unit));
        const km = unit === "km" ? stop : stop * 1.609344;
        expect(Number.isInteger(saved), `${stop} ${unit}`).toBe(true);
        expect(chosenDistanceMi(saved), `${stop} ${unit}`).toBe(saved);
        // Whole miles, then whole kilometres: never more than one off.
        expect(Math.abs(postTravelKm(saved) - km), `${stop} ${unit}`).toBeLessThanOrEqual(1);
      });
    }
  });
});

describe("distance slider stops", () => {
  it("round-trips every stop in miles and kilometres", () => {
    for (const unit of ["mi", "km"] as const) {
      for (let i = 0; i < DISTANCE_SLIDER_STOPS.length; i++) {
        const mi = distanceFromSliderIndex(i, unit);
        expect(mi).not.toBeNull();
        expect(distanceSliderIndex(mi, unit)).toBe(i);
      }
    }
  });

  it("puts any distance at the far end", () => {
    const last = DISTANCE_SLIDER_STOPS.length;
    expect(distanceFromSliderIndex(last, "mi")).toBeNull();
    expect(distanceSliderIndex(null, "mi")).toBe(last);
    expect(distanceSliderIndex(0, "mi")).toBe(last);
    expect(distanceSliderIndex(MAX_DISTANCE_MI, "km")).toBe(last);
  });

  it("snaps a saved in-between value to the nearest stop", () => {
    expect(DISTANCE_SLIDER_STOPS[distanceSliderIndex(12, "mi")]).toBe(10);
    expect(DISTANCE_SLIDER_STOPS[distanceSliderIndex(10, "km")]).toBe(15);
  });
});
