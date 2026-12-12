import { beforeEach, describe, expect, it, vi } from "vitest";

type Read = { data: { value: unknown } | null; error: { message: string } | null };

const readRow = vi.fn<(table: string, cols: string, col: string, key: string) => Promise<Read>>();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => ({
      select: (cols: string) => ({
        eq: (col: string, key: string) => ({ maybeSingle: () => readRow(table, cols, col, key) }),
      }),
    }),
  },
}));

import { DEFAULT_AGE_POLICY } from "@/lib/child-policy";
import { STORED_AGE_POLICY_KEY, fetchAgePolicy, fetchStoredAgePolicy } from "./youth-features";

beforeEach(() => {
  readRow.mockReset();
});

describe("fetchStoredAgePolicy", () => {
  it("reads the age_policy row from app_settings", async () => {
    readRow.mockResolvedValue({ data: null, error: null });
    await fetchStoredAgePolicy();
    expect(readRow).toHaveBeenCalledWith("app_settings", "value", "key", "age_policy");
  });

  it("rejects on a read error, with a fixed message and no raw database text", async () => {
    readRow.mockResolvedValue({ data: null, error: { message: "boom" } });
    const err = await fetchStoredAgePolicy().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("age policy read failed");
    expect((err as Error).message).not.toContain("boom");
  });

  it("gives the defaults, as a copy, only when no row is stored", async () => {
    readRow.mockResolvedValue({ data: null, error: null });
    const policy = await fetchStoredAgePolicy();
    expect(policy).toEqual(DEFAULT_AGE_POLICY);
    expect(policy).not.toBe(DEFAULT_AGE_POLICY);
  });

  it("parses a stored row", async () => {
    readRow.mockResolvedValue({
      data: {
        value: {
          parental_consent_max_age: 17,
          age_assurance_required: true,
          consent_reverification_days: 365,
          notification_curfew_enabled: true,
          notification_curfew_start_hour: 21,
          notification_curfew_end_hour: 8,
        },
      },
      error: null,
    });
    expect(await fetchStoredAgePolicy()).toEqual({
      ...DEFAULT_AGE_POLICY,
      parentalConsentMaxAge: 17,
      ageAssuranceRequired: true,
      consentReverificationDays: 365,
      notificationCurfew: { startHour: 21, endHour: 8 },
    });
  });

  it("has its own cache key under the shared age-policy prefix", () => {
    expect(STORED_AGE_POLICY_KEY).toEqual(["age-policy", "stored"]);
  });
});

/** The onboarding age gate reads through fetchAgePolicy. Its behaviour stays as it was. */
describe("fetchAgePolicy (onboarding)", () => {
  it("still resolves to the defaults on a read error", async () => {
    readRow.mockResolvedValue({ data: null, error: { message: "boom" } });
    expect(await fetchAgePolicy()).toEqual(DEFAULT_AGE_POLICY);
  });

  it("still parses a stored row", async () => {
    readRow.mockResolvedValue({ data: { value: { parental_consent_max_age: 12 } }, error: null });
    expect((await fetchAgePolicy()).parentalConsentMaxAge).toBe(12);
  });
});
