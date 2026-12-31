// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";

/**
 * Who has to say where they can play, and whose answer becomes the city on their profile.
 *
 * The city on a profile can be read by other members, so it is written only for a confirmed adult who decides about
 * their own profile, never for a member who hides their location, and never while any of this is not known.
 */
const env = vi.hoisted(() => ({
  user: { id: "me", app_metadata: {} } as { id: string; app_metadata: object } | null,
  status: { cohort: "adult", ageReviewRequired: false } as null | {
    cohort: string;
    ageReviewRequired: boolean;
  },
  precision: "approximate" as string | null,
  save: vi.fn(async () => {}),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@/lib/child-safety", () => ({ useMyChildStatus: () => ({ status: env.status }) }));
vi.mock("@/lib/privacy", () => ({
  useMyPrivacy: () => ({
    prefs: env.precision ? { location_precision: env.precision } : undefined,
  }),
}));
vi.mock("@/lib/profile-city", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-city")>()),
  saveCityIfNone: env.save,
}));
vi.mock("@/lib/user-prefs-store", () => ({ setProfileOverrides: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { usePostingArea } from "./use-posting-area";

beforeEach(() => {
  env.user = { id: "me", app_metadata: {} };
  env.status = { cohort: "adult", ageReviewRequired: false };
  env.precision = "approximate";
});
afterEach(() => {
  cleanup();
  env.save.mockClear();
});

const area = (profileCity: string | null = "") =>
  renderHook(() => usePostingArea(profileCity)).result.current;

/** The answer is announced and saved together, or neither. */
function kept(profileCity: string | null = "", typed = "Brooklyn") {
  const { becomesCity, keep } = area(profileCity);
  keep(typed);
  expect(env.save.mock.calls).toEqual(becomesCity(typed) ? [["me", typed]] : []);
  return becomesCity(typed);
}

describe("usePostingArea", () => {
  it("an adult with no city on their profile: a post needs an area, and the area becomes that city", () => {
    expect(area()).toMatchObject({ hidden: false, required: true });
    expect(kept()).toBe(true);
  });

  it("a city already there, or not known yet, is left alone", () => {
    expect(area("Queens").required).toBe(true);
    expect(kept("Queens")).toBe(false);
    expect(kept(null)).toBe(false);
  });

  it("an area that does not read as a city is not kept", () => {
    expect(kept("", "350 5th Ave")).toBe(false);
  });

  it.each([
    ["a teenager", { cohort: "teen", ageReviewRequired: false }],
    ["an age that is not on file", { cohort: "unknown", ageReviewRequired: false }],
    ["an age that is not known yet", null],
    ["an age under review", { cohort: "adult", ageReviewRequired: true }],
  ])("%s: nobody has to say where they are, and nothing is kept", (_who, status) => {
    env.status = status;
    expect(area()).toMatchObject({ hidden: false, required: false });
    expect(kept()).toBe(false);
  });

  it("the same for an account a guardian manages, and with nobody signed in", () => {
    env.user = { id: "me", app_metadata: { managed: true } };
    expect(area().required).toBe(false);
    expect(kept()).toBe(false);
    env.user = null;
    expect(area().required).toBe(false);
    expect(kept()).toBe(false);
  });

  it("a hidden location: no area is needed, and none is kept", () => {
    env.precision = "hidden";
    expect(area()).toMatchObject({ hidden: true, cityOnly: false, required: false });
    expect(kept()).toBe(false);
  });

  it("City only: an area is needed and kept, though a post is not found by distance", () => {
    expect(area().cityOnly).toBe(false);
    env.precision = "city";
    expect(area()).toMatchObject({ hidden: false, cityOnly: true, required: true });
    expect(kept()).toBe(true);
    // No post of anybody but an adult is found by distance, whatever they set, and nothing more is said to them.
    env.status = { cohort: "teen", ageReviewRequired: false };
    expect(area()).toMatchObject({ cityOnly: false, required: false });
  });

  it("while the setting has not been read an area is needed, but not kept", () => {
    env.precision = null;
    expect(area()).toMatchObject({ hidden: false, required: true });
    expect(kept()).toBe(false);
  });
});
