/**
 * The adult check behind adding a managed child (createManagedChild) and switching into one (startManagedSession).
 *
 * A failed my_platform_status() call used to read as "not an adult", so an adult was told "Only an adult account with a
 * confirmed email and a date of birth on file can add a child. Finish setting up your own account first." It now
 * throws a retryable error with the failure behind it (errorInsteadOf), and does nothing else. The profiles.age_cohort
 * read before it may fail for every signed-in member (the column has no grant): that falls through to the call, never
 * to a refusal. Only a real answer that the caller is not an adult refuses, and nothing here lets a non-adult through.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { USER_ERROR_MESSAGES } from "@/lib/user-error";

type Read = { data: unknown; error: unknown };

const CHILD = "11111111-1111-4111-8111-111111111111";

const h = vi.hoisted(() => ({
  ownCohort: { data: null, error: null } as Read,
  status: { data: [{ cohort: "adult" }], error: null } as Read,
  /** Everything past the adult check that was asked for, in order. */
  steps: [] as string[],
}));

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
                  const q: Record<string, unknown> = {};
                  let cols = "";
                  const settle = (): Read => {
                    if (table === "profiles" && cols === "age_cohort") {
                      h.steps.push("own age_cohort");
                      return h.ownCohort;
                    }
                    h.steps.push(table);
                    if (table === "managed_accounts")
                      return {
                        data: cols === "created_at" ? [] : { child_user_id: CHILD },
                        error: null,
                      };
                    if (table === "legal_documents") return { data: [], error: null };
                    throw new Error(`unexpected read of ${table}`);
                  };
                  q.select = (c: string) => {
                    cols = c;
                    return q;
                  };
                  q.eq = () => q;
                  q.not = () => q;
                  q.order = async () => settle();
                  q.maybeSingle = async () => settle();
                  q.then = (resolve: (r: Read) => unknown, reject: (e: unknown) => unknown) => {
                    try {
                      return Promise.resolve(resolve(settle()));
                    } catch (e) {
                      return Promise.resolve(reject(e));
                    }
                  };
                  return q;
                },
                rpc: async (fn: string) => {
                  if (fn === "my_platform_status") {
                    h.steps.push("my_platform_status");
                    return h.status;
                  }
                  h.steps.push(fn);
                  if (fn === "provision_managed_child")
                    return {
                      data: [{ cohort: "child_under_13", consent_recorded: true }],
                      error: null,
                    };
                  throw new Error(`unexpected call of ${fn}`);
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
    auth: {
      admin: {
        createUser: async () => {
          h.steps.push("createUser");
          return { data: { user: { id: CHILD } }, error: null };
        },
        updateUserById: async () => ({ data: null, error: null }),
        deleteUser: async () => ({ data: null, error: null }),
        getUserById: async () => {
          h.steps.push("getUserById");
          return {
            data: {
              user: {
                id: CHILD,
                email: "mabc@managed.invalid",
                app_metadata: { managed: true, managed_by: "guardian" },
              },
            },
          };
        },
        generateLink: async () => {
          h.steps.push("generateLink");
          return { data: { properties: { hashed_token: "tok" } }, error: null };
        },
      },
    },
    from: () => ({ insert: async () => ({}) }),
  },
}));

const { createManagedChild, startManagedSession } =
  (await import("./managed-children.functions")) as unknown as {
    createManagedChild: (a: { data: Record<string, unknown> }) => Promise<{ childUserId: string }>;
    startManagedSession: (a: { data: { childUserId: string } }) => Promise<{ tokenHash: string }>;
  };

const addChild = () =>
  createManagedChild({
    data: {
      firstName: "Sam",
      lastName: "Lee",
      dateOfBirth: "2018-05-01",
      relationship: "parent",
      attested: true,
    },
  });
const switchIn = () => startManagedSession({ data: { childUserId: CHILD } });

const STATUS_CHECK_FAILED = "Could not check your account status. Please try again.";
const timeout = { code: "57014", message: "canceling statement due to statement timeout" };
const noColumnGrant = { code: "42501", message: "permission denied for table profiles" };

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  h.ownCohort = { data: null, error: noColumnGrant };
  h.status = { data: [{ cohort: "adult" }], error: null };
  h.steps.length = 0;
});

describe.each([
  ["createManagedChild", addChild, "createUser"],
  ["startManagedSession", switchIn, "generateLink"],
] as const)("%s: the adult check", (_name, act, lastStep) => {
  it("goes ahead for an adult when the profile column cannot be read: that read falls through to my_platform_status", async () => {
    await act();
    expect(h.steps.slice(0, 2)).toEqual(["own age_cohort", "my_platform_status"]);
    expect(h.steps).toContain(lastStep);
  });

  it("goes ahead for an adult whose profile column says so, without asking again", async () => {
    h.ownCohort = { data: { age_cohort: "adult" }, error: null };
    h.status = { data: null, error: timeout };
    await act();
    expect(h.steps).not.toContain("my_platform_status");
    expect(h.steps).toContain(lastStep);
  });

  it("throws a retryable error, does nothing else and never says 'not an adult' when my_platform_status fails", async () => {
    h.status = { data: null, error: timeout };
    const e = await rejection(act());
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe(STATUS_CHECK_FAILED);
    expect((e as Error).message).not.toBe(USER_ERROR_MESSAGES.ADULT_REQUIRED);
    expect(failureBehind(e)).toBe(timeout);
    expect(h.steps).toEqual(["own age_cohort", "my_platform_status"]);
  });

  it("throws the same retryable error, never ADULT_REQUIRED, when the profile column answers a teen and my_platform_status then fails", async () => {
    // The column can lag behind the birthday on file, so a teen there is not the final answer: the call still decides.
    h.ownCohort = { data: { age_cohort: "teen_16_17" }, error: null };
    h.status = { data: null, error: timeout };
    const e = await rejection(act());
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe(STATUS_CHECK_FAILED);
    expect((e as Error).message).not.toBe(USER_ERROR_MESSAGES.ADULT_REQUIRED);
    expect(failureBehind(e)).toBe(timeout);
    expect(h.steps).toEqual(["own age_cohort", "my_platform_status"]);
  });

  it.each([
    ["a teen", [{ cohort: "teen_16_17" }]],
    ["a child", { cohort: "child_under_13" }],
    ["an unknown age", [{ cohort: null }]],
    ["no row at all", []],
    ["nothing", null],
  ])(
    "refuses with ADULT_REQUIRED, and does nothing else, when my_platform_status answers %s",
    async (_label, answer) => {
      h.status = { data: answer, error: null };
      const e = await rejection(act());
      expect((e as Error).message).toBe(USER_ERROR_MESSAGES.ADULT_REQUIRED);
      expect(h.steps).toEqual(["own age_cohort", "my_platform_status"]);
    },
  );
});
