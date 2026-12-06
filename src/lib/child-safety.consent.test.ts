/**
 * The guardian's approval link (/parent/consent/:token): looking it up, and approving it as an adult.
 *
 * A failed read is not an answer. The lookup used to drop its read's error and tell the guardian "This approval link is
 * no longer valid." for a link that was fine; the approval used to drop my_platform_status()'s error and tell an adult
 * "Only an adult account can approve a child account. Add your birthday to your profile first." Both now throw a
 * retryable error with the failure behind it (errorInsteadOf). A real answer still decides, and nothing here lets an
 * account that is not a known adult approve.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";

type Read = { data: unknown; error: unknown };

const h = vi.hoisted(() => ({
  /** The service-role read of parental_consents by token hash. */
  consent: { data: null, error: null } as Read,
  /** The service-role read of the child's display name. */
  child: { data: { display_name: "Sam" }, error: null } as Read,
  /** The signed-in guardian's own profiles.age_cohort read. */
  ownCohort: { data: null, error: null } as Read,
  /** The signed-in guardian's my_platform_status() call. */
  status: { data: [{ cohort: "adult" }], error: null } as Read,
  asked: [] as string[],
  approvals: [] as Record<string, unknown>[],
}));

/** A PostgREST query that answers `read()` once awaited, whatever filters it was given. */
function query(name: string, read: () => Read) {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.maybeSingle = async () => {
    h.asked.push(name);
    return read();
  };
  return q;
}

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { context: unknown; data: unknown }) => unknown) {
        return (arg: { data: unknown }) =>
          fn({
            context: {
              userId: "guardian",
              claims: {},
              supabase: {
                from: (table: string) => {
                  if (table !== "profiles") throw new Error(`unexpected read of ${table}`);
                  return query("own age_cohort", () => h.ownCohort);
                },
                rpc: async (fn: string) => {
                  if (fn !== "my_platform_status") throw new Error(`unexpected call of ${fn}`);
                  h.asked.push("my_platform_status");
                  return h.status;
                },
              },
            },
            data: validate(arg.data),
          });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "parental_consents") return query("consent", () => h.consent);
      if (table === "profiles") return query("child name", () => h.child);
      throw new Error(`unexpected admin read of ${table}`);
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn !== "approve_parental_consent") throw new Error(`unexpected admin call of ${fn}`);
      h.approvals.push(args);
      return { data: null, error: null };
    },
  },
}));

const { lookupConsentRequest, approveConsentAsGuardian } = await import("./child-safety.functions");
const lookup = lookupConsentRequest as unknown as (a: {
  data: { token: string };
}) => Promise<{ valid: boolean; reason: string | null; childDisplayName: string | null }>;
const approve = approveConsentAsGuardian as unknown as (a: {
  data: { token: string; acknowledgedPolicies: true; scope?: Record<string, boolean> };
}) => Promise<{ ok: boolean }>;

const TOKEN = "a".repeat(64);
const NO_LONGER_VALID = "This approval link is no longer valid.";
const LINK_CHECK_FAILED = "Couldn't check this link right now. Please try again.";
const ADULT_REFUSAL =
  "Only an adult account can approve a child account. Add your birthday to your profile first.";
const STATUS_CHECK_FAILED = "Could not check your account status. Please try again.";

/** What postgrest-js answers for a failed call: it does not throw. */
const timeout = { code: "57014", message: "canceling statement due to statement timeout" };
/** The signed-in role has no grant on profiles.age_cohort. */
const noColumnGrant = { code: "42501", message: "permission denied for table profiles" };

const pending = {
  status: "pending",
  parent_email: "parent@example.test",
  requested_at: "2026-12-01T00:00:00Z",
  token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
  child_user_id: "child",
};

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  h.consent = { data: null, error: null };
  h.child = { data: { display_name: "Sam" }, error: null };
  h.ownCohort = { data: null, error: noColumnGrant };
  h.status = { data: [{ cohort: "adult" }], error: null };
  h.asked.length = 0;
  h.approvals.length = 0;
});

describe("lookupConsentRequest", () => {
  it("answers a link with no request behind it as no longer valid", async () => {
    expect(await lookup({ data: { token: TOKEN } })).toMatchObject({
      valid: false,
      reason: NO_LONGER_VALID,
    });
  });

  it("throws a retryable error for a failed read, with the failure behind it, instead of calling the link invalid", async () => {
    h.consent = { data: null, error: timeout };
    const e = await rejection(lookup({ data: { token: TOKEN } }));
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe(LINK_CHECK_FAILED);
    expect(failureBehind(e)).toBe(timeout);
    expect(h.asked).toEqual(["consent"]);
  });

  it("answers a pending request as valid, with the child's name", async () => {
    h.consent = { data: pending, error: null };
    expect(await lookup({ data: { token: TOKEN } })).toMatchObject({
      valid: true,
      reason: null,
      childDisplayName: "Sam",
    });
  });

  it("still answers an expired or handled request with its own reason", async () => {
    h.consent = { data: { ...pending, token_expires_at: "2026-01-01T00:00:00Z" }, error: null };
    expect(await lookup({ data: { token: TOKEN } })).toMatchObject({
      valid: false,
      reason: "This approval link has expired. Ask your child to send a new request.",
    });
    h.consent = { data: { ...pending, status: "approved" }, error: null };
    expect(await lookup({ data: { token: TOKEN } })).toMatchObject({
      valid: false,
      reason: "This request has already been handled.",
    });
  });
});

describe("approveConsentAsGuardian: the adult check", () => {
  const input = { data: { token: TOKEN, acknowledgedPolicies: true as const } };

  it("approves for an adult when the profile column cannot be read: that read falls through to my_platform_status", async () => {
    expect(await approve(input)).toEqual({ ok: true });
    expect(h.asked).toEqual(["own age_cohort", "my_platform_status"]);
    expect(h.approvals).toHaveLength(1);
    expect(h.approvals[0]._parent_user).toBe("guardian");
  });

  it("approves for an adult whose profile column says so, without asking again", async () => {
    h.ownCohort = { data: { age_cohort: "adult" }, error: null };
    h.status = { data: null, error: timeout };
    expect(await approve(input)).toEqual({ ok: true });
    expect(h.asked).toEqual(["own age_cohort"]);
    expect(h.approvals).toHaveLength(1);
  });

  it("throws a retryable error, approves nothing and never says 'not an adult' when my_platform_status fails", async () => {
    h.status = { data: null, error: timeout };
    const e = await rejection(approve(input));
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe(STATUS_CHECK_FAILED);
    expect((e as Error).message).not.toBe(ADULT_REFUSAL);
    expect(failureBehind(e)).toBe(timeout);
    expect(h.approvals).toEqual([]);
  });

  it("throws the same retryable error when the profile column answered but not as an adult", async () => {
    h.ownCohort = { data: { age_cohort: "teen_16_17" }, error: null };
    h.status = { data: null, error: timeout };
    const e = await rejection(approve(input));
    expect((e as Error).message).toBe(STATUS_CHECK_FAILED);
    expect(h.approvals).toEqual([]);
  });

  it.each([
    ["a teen", [{ cohort: "teen_16_17" }]],
    ["a child", { cohort: "child_under_13" }],
    ["an unknown age", [{ cohort: null }]],
    ["no row at all", []],
    ["nothing", null],
  ])(
    "refuses, and approves nothing, when my_platform_status answers %s",
    async (_label, answer) => {
      h.status = { data: answer, error: null };
      const e = await rejection(approve(input));
      expect((e as Error).message).toBe(ADULT_REFUSAL);
      expect(h.approvals).toEqual([]);
    },
  );

  it("refuses a teen even when the profile column cannot be read", async () => {
    h.ownCohort = { data: null, error: timeout };
    h.status = { data: [{ cohort: "teen_13_15" }], error: null };
    await expect(approve(input)).rejects.toThrow(ADULT_REFUSAL);
    expect(h.approvals).toEqual([]);
  });
});
