import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ posts: [] as Record<string, unknown>[] }));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: async () => env.posts,
  updateAvailability: vi.fn(async () => {}),
}));

import { updateAvailability } from "@/lib/availability";
import { availabilityPatchFromProfile, syncAvailabilitiesFromProfile } from "./availability-sync";

const rec = { system: "Level", tier: "Rec League" };
const post = {
  id: "p1",
  user_id: "me",
  status: "open",
  sports: ["Soccer", "Running"],
  skill_level: "High School",
  skill_levels: {},
  city: "Austin",
  formatted_address: "Zilker Park, Austin, TX",
  place_id: "place",
  lat: 30.2,
  lng: -97.7,
  travel_radius_km: 40,
} as never;

describe("what one profile save changes on an open post", () => {
  it("nothing without a change that belongs on it", () => {
    expect(availabilityPatchFromProfile(post, {})).toBeNull();
    expect(availabilityPatchFromProfile(post, { sports: [{ name: "Tennis" }] })).toBeNull();
  });

  it("a level changed here, and never a sport this device does not know", () => {
    const input = { sports: [{ name: "Soccer", level: rec }], changedLevels: ["Soccer"] };
    expect(availabilityPatchFromProfile(post, input)).toEqual({ skill_level: "Rec League" });
  });

  it("not the skill of its first sport when another sport's level changed", () => {
    const input = {
      sports: [{ name: "Soccer" }, { name: "Running", level: rec }],
      changedLevels: ["Running"],
    };
    expect(availabilityPatchFromProfile(post, input)).toBeNull();
  });

  it("a removed sport goes; the skill follows when it was the first one", () => {
    const running = { sports: [{ name: "Running", level: rec }] };
    expect(availabilityPatchFromProfile(post, { ...running, removedSports: ["Soccer"] })).toEqual({
      sports: ["Running"],
      skill_level: "Rec League",
    });
    expect(availabilityPatchFromProfile(post, { removedSports: ["Running"] })).toEqual({
      sports: ["Soccer"],
    });
  });

  it("the profile's sports take the place of the last one removed, when there are any", () => {
    const removedSports = ["Soccer", "Running"];
    expect(
      availabilityPatchFromProfile(post, { sports: [{ name: "Tennis" }], removedSports }),
    ).toEqual({ sports: ["Tennis"], skill_level: "All Levels" });
    expect(availabilityPatchFromProfile(post, { sports: [], removedSports })).toBeNull();
  });

  it("the city and the radius, each on its own", () => {
    expect(availabilityPatchFromProfile(post, { city: "Dallas" })).toEqual({
      city: "Dallas",
      place_id: null,
      formatted_address: null,
      lat: null,
      lng: null,
    });
    expect(availabilityPatchFromProfile(post, { searchRadiusMi: 10 })).toEqual({
      travel_radius_km: 16,
    });
  });

  it("any distance: widens a post to what a new one says, and never narrows it", () => {
    const patch = (travel_radius_km: number) =>
      availabilityPatchFromProfile({ ...(post as object), travel_radius_km } as never, {
        searchRadiusMi: 12_500,
      });
    expect(patch(16)).toEqual({ travel_radius_km: 40 });
    expect(patch(40)).toBeNull();
    expect(patch(80)).toBeNull();
  });
});

describe("the member's open posts", () => {
  beforeEach(() => vi.mocked(updateAvailability).mockClear());

  it("are the only ones changed: not closed ones, nor those of an account signed in since", async () => {
    env.posts = [post, { ...(post as object), id: "p2", status: "closed" }];
    expect(await syncAvailabilitiesFromProfile("me", { searchRadiusMi: 10 })).toBe(1);
    expect(updateAvailability).toHaveBeenCalledWith("p1", { travel_radius_km: 16 });
    expect(await syncAvailabilitiesFromProfile("parent", { searchRadiusMi: 10 })).toBe(0);
    expect(updateAvailability).toHaveBeenCalledTimes(1);
  });

  it("answers null when it failed, which is not the same as nothing to update", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env.posts = [];
    expect(await syncAvailabilitiesFromProfile("me", { searchRadiusMi: 10 })).toBe(0);
    env.posts = [post];
    vi.mocked(updateAvailability).mockRejectedValueOnce(new Error("Failed to fetch"));
    expect(await syncAvailabilitiesFromProfile("me", { searchRadiusMi: 10 })).toBeNull();
  });
});
