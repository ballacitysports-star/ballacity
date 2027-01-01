// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const reverse = vi.hoisted(() => vi.fn());
vi.mock("@/lib/geocode.functions", () => ({ reverseGeocode: reverse }));

import { areaName, cityAt, keepAreaPoint, knownAreaPoint } from "@/lib/area-point";
import { forgetLoadedData, resetPerUserClientState } from "@/lib/per-user-state";

/** The middle of the city on a profile, which distances are measured from while there is no position. */
beforeEach(() => {
  window.localStorage.clear();
  reverse.mockReset();
});

describe("knownAreaPoint", () => {
  it.each([
    "Brooklyn",
    " brooklyn ",
    "Brooklyn, New York",
    "Brooklyn, NY",
    "Brooklyn NY",
    "Brooklyn, NY 11201, USA",
  ])("knows the borough in %j without a lookup", (text) => {
    expect(knownAreaPoint(text)).toEqual({ lat: 40.6782, lng: -73.9442 });
  });

  it.each(["New York", "New York, New York", "New York, NY", "NYC", "new york city", "the Bronx"])(
    "knows %j",
    (text) => {
      const { lat, lng } = knownAreaPoint(text)!;
      expect(lat).toBeGreaterThan(40.4);
      expect(lat).toBeLessThan(41);
      expect(lng).toBeGreaterThan(-74.3);
      expect(lng).toBeLessThan(-73.6);
    },
  );

  it("knows the launch cities", () => {
    expect(knownAreaPoint("Atlanta, GA")).toMatchObject({ lat: expect.closeTo(33.7, 0) });
  });

  // Another place of the same name must be looked up, not taken for the one in New York.
  it.each(["Brooklyn, OH", "Manhattan, Kansas", "Queens, Ontario", "Ithaca, NY", "Harlem", ""])(
    "does not guess at %j",
    (text) => expect(knownAreaPoint(text)).toBeNull(),
  );

  it("remembers the last lookup, for that city alone, until the person is gone", () => {
    keepAreaPoint("Hoboken, NJ", { lat: 40.74, lng: -74.03 });
    expect(knownAreaPoint("hoboken, nj")).toEqual({ lat: 40.74, lng: -74.03 });
    expect(knownAreaPoint("Hoboken, GA")).toBeNull();
    forgetLoadedData();
    expect(knownAreaPoint("Hoboken, NJ")).toBeNull();
    keepAreaPoint("Hoboken, NJ", { lat: 40.74, lng: -74.03 });
    void resetPerUserClientState();
    expect(knownAreaPoint("Hoboken, NJ")).toBeNull();
  });

  it("does not take an unreadable copy for a place", () => {
    window.localStorage.setItem("openrun.areaPoint.v1", '{"city":"hoboken"}');
    expect(knownAreaPoint("Hoboken")).toBeNull();
    window.localStorage.setItem("openrun.areaPoint.v1", "{");
    expect(knownAreaPoint("Hoboken")).toBeNull();
  });
});

describe("cityAt", () => {
  it("is the city at a position, or null where it cannot be told", async () => {
    reverse.mockResolvedValueOnce({ city: "Brooklyn, New York", formatted: "1 Main St" });
    expect(await cityAt({ lat: 40.7, lng: -73.9 })).toBe("Brooklyn, New York");
    reverse.mockResolvedValueOnce({ city: "", formatted: "Atlantic Ocean" });
    expect(await cityAt({ lat: 0, lng: 0 })).toBeNull();
    reverse.mockRejectedValueOnce(new Error("Maps credentials missing"));
    expect(await cityAt({ lat: 40.7, lng: -73.9 })).toBeNull();
  });
});

describe("areaName", () => {
  it.each([
    ["Brooklyn, New York", "Brooklyn"],
    ["New York, New York", "New York"],
    ["st. louis, mo", "St. Louis"],
    ["nyc", "NYC"],
    ["NYC", "NYC"],
    ["são paulo", "São Paulo"],
    ["McAllen, TX", "McAllen"],
  ])("%j reads %j", (city, name) => expect(areaName(city)).toBe(name));
});
