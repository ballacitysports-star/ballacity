import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));

import {
  FACILITY_NOT_FOUND_MESSAGE,
  FACILITY_READ_FAILED_MESSAGE,
  FEATURED_COUNT_FAILED_MESSAGE,
  FEATURED_LIMIT_MESSAGE,
} from "@/lib/featured-orgs";
import { CLAIM_READ_FAILED_MESSAGE } from "@/lib/listing-claims";
import { adminListingErrorMessage, listingErrorMessage } from "@/lib/listings";

const GENERIC = "Something went wrong. Please try again.";

describe("listingErrorMessage", () => {
  it("passes on the featured-facility sentences setOrgFeatured throws", () => {
    expect(listingErrorMessage(new Error(FEATURED_LIMIT_MESSAGE))).toBe(FEATURED_LIMIT_MESSAGE);
    expect(listingErrorMessage(new Error(FACILITY_NOT_FOUND_MESSAGE))).toBe(
      FACILITY_NOT_FOUND_MESSAGE,
    );
    expect(FACILITY_NOT_FOUND_MESSAGE).toBe("This facility no longer exists. Refresh the list.");
  });

  it("reads a lost moderator role (Forbidden) as a permission failure", () => {
    expect(listingErrorMessage(new Error("Forbidden"))).toBe(
      "You don't have permission to do that.",
    );
  });

  it("falls back to the generic sentence for anything unknown, never raw text", () => {
    expect(listingErrorMessage(new Error("relation trainer_orgs does not exist"))).toBe(GENERIC);
    expect(listingErrorMessage(undefined)).toBe(GENERIC);
  });
});

describe("adminListingErrorMessage (staff listings panel)", () => {
  it("gives staff a short sentence with the code for a facility that is gone", () => {
    expect(adminListingErrorMessage(new Error(FACILITY_NOT_FOUND_MESSAGE))).toBe(
      "This facility no longer exists. Refresh the list. (FACILITY_NOT_FOUND)",
    );
  });

  it("gives staff a short sentence with the code for a missing moderator role", () => {
    for (const raw of ["Forbidden", "Forbidden."]) {
      const msg = adminListingErrorMessage(new Error(raw));
      expect(msg).toMatch(/moderator access/);
      expect(msg).toMatch(/\(FORBIDDEN\)$/);
    }
  });

  it("shows the words of a review or feature that changed nothing because a read failed", () => {
    const words = [
      "Couldn't load the claim. Nothing was changed. Please try again.",
      "Couldn't load the facility. Nothing was changed. Please try again.",
      "Couldn't check how many facilities are featured, so nothing was changed. Please try again.",
    ];
    expect([
      CLAIM_READ_FAILED_MESSAGE,
      FACILITY_READ_FAILED_MESSAGE,
      FEATURED_COUNT_FAILED_MESSAGE,
    ]).toEqual(words);
    for (const w of words) expect(adminListingErrorMessage(new Error(w))).toBe(w);
  });

  it("reads any other text that looks like those words as the generic sentence", () => {
    for (const raw of [
      "Couldn't connect to server",
      "Couldn't load the claim: relation listing_claims does not exist",
      "Nothing was changed: socket closed",
      "Couldn't load the claim. Nothing was changed.",
    ]) {
      expect(adminListingErrorMessage(new Error(raw))).toBe(GENERIC);
    }
  });

  it("otherwise reads as listingErrorMessage does", () => {
    expect(adminListingErrorMessage(new Error(FEATURED_LIMIT_MESSAGE))).toBe(
      FEATURED_LIMIT_MESSAGE,
    );
    expect(adminListingErrorMessage(new Error("OWN_CLAIM"))).toBe(
      listingErrorMessage(new Error("OWN_CLAIM")),
    );
    expect(adminListingErrorMessage(new Error("socket: something internal"))).toBe(GENERIC);
  });
});
