/**
 * The access checks behind the admin pages: adminCheck (/admin, /admin/legal, /admin/location-analytics),
 * moderationCheck (/admin/moderation, /admin/audit), listingsCheck (/admin/listings) and complianceAccessCheck
 * (/admin/compliance). A failed role read must not read as "no" (that sends a real admin or moderator home as if their
 * role were gone), and it must never read as "yes" either: it throws, so the page offers "Try again" (after retrying
 * a first check). Only an explicit true grants. getMyStaffAccess (the staff links, /staff and the maintenance screen)
 * follows the same rule for each of its three reads. These run the real server functions with the database faked, as
 * superadmin-check.test.ts does for superadminCheck. A server function is its handler here.
 */
import { describe, expect, it, vi } from "vitest";

const USER = "44444444-4444-4444-8444-444444444444";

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
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: () => null }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

import { adminCheck } from "./admin.functions";
import { moderationCheck } from "./moderation.functions";
import { listingsCheck } from "./listings.functions";
import { complianceAccessCheck } from "./compliance.functions";
import { getMyStaffAccess } from "./staff.functions";

type RpcAnswer = { data: unknown; error: { message: string } | null };
type Run = (arg: { data: unknown; context: unknown }) => Promise<Record<string, unknown>>;

/** Runs a check whose every rpc gives `answer`. */
function run(fn: unknown, answer: RpcAnswer) {
  const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => answer);
  return {
    rpc,
    result: (fn as Run)({ data: undefined, context: { userId: USER, supabase: { rpc } } }),
  };
}

const CHECKS = [
  {
    name: "adminCheck",
    fn: adminCheck as unknown,
    rpcs: [["has_role", { _user_id: USER, _role: "admin" }]],
    yes: { isAdmin: true, userId: USER },
    no: { isAdmin: false, userId: USER },
  },
  {
    name: "moderationCheck",
    fn: moderationCheck as unknown,
    rpcs: [["is_moderator", { _user_id: USER }]],
    yes: { isModerator: true, userId: USER },
    no: { isModerator: false, userId: USER },
  },
  {
    name: "listingsCheck",
    fn: listingsCheck as unknown,
    rpcs: [["is_moderator", { _user_id: USER }]],
    yes: { isModerator: true, userId: USER },
    no: { isModerator: false, userId: USER },
  },
  {
    name: "complianceAccessCheck",
    fn: complianceAccessCheck as unknown,
    rpcs: [
      ["has_role", { _user_id: USER, _role: "admin" }],
      ["is_superadmin", { _user_id: USER }],
    ],
    yes: { allowed: true, userId: USER },
    no: { allowed: false, userId: USER },
  },
] as const;

describe.each(CHECKS)("$name", ({ fn, rpcs, yes, no }) => {
  it("throws when the role read fails, instead of answering no", async () => {
    const { rpc, result } = run(fn, {
      data: null,
      error: { message: "canceling statement due to statement timeout" },
    });
    await expect(result).rejects.toThrow("canceling statement due to statement timeout");
    for (const [name, args] of rpcs) expect(rpc).toHaveBeenCalledWith(name, args);
  });

  it("throws on an error even when data says true: an error never grants access", async () => {
    const { result } = run(fn, { data: true, error: { message: "upstream failure" } });
    await expect(result).rejects.toThrow("upstream failure");
  });

  it("grants when the read says true, asking about the signed-in account", async () => {
    const { rpc, result } = run(fn, { data: true, error: null });
    await expect(result).resolves.toEqual(yes);
    expect(rpc).toHaveBeenCalledTimes(rpcs.length);
    for (const [name, args] of rpcs) expect(rpc).toHaveBeenCalledWith(name, args);
  });

  it.each([null, false])("answers no when the read says %s", async (data) => {
    const { result } = run(fn, { data, error: null });
    await expect(result).resolves.toEqual(no);
  });

  it.each(["true", 1, {}])(
    "grants nothing for %j, a truthy answer that is not true",
    async (data) => {
      const { result } = run(fn, { data, error: null });
      await expect(result).resolves.toEqual(no);
    },
  );
});

describe("complianceAccessCheck: admin or superadmin", () => {
  /** has_role and is_superadmin answer separately. */
  function runCompliance(admin: RpcAnswer, superadmin: RpcAnswer) {
    const rpc = vi.fn(async (name: string) => (name === "has_role" ? admin : superadmin));
    return (complianceAccessCheck as unknown as Run)({
      data: undefined,
      context: { userId: USER, supabase: { rpc } },
    });
  }
  const yes = { data: true, error: null };
  const no = { data: false, error: null };
  const failed = { data: null, error: { message: "role read failed" } };

  it("allows an admin who is not a superadmin", async () => {
    await expect(runCompliance(yes, no)).resolves.toEqual({ allowed: true, userId: USER });
  });

  it("allows a superadmin who is not an admin", async () => {
    await expect(runCompliance(no, yes)).resolves.toEqual({ allowed: true, userId: USER });
  });

  it("throws when has_role fails, even though is_superadmin said yes", async () => {
    await expect(runCompliance(failed, yes)).rejects.toThrow("role read failed");
  });

  it("throws when is_superadmin fails, even though has_role said yes", async () => {
    await expect(runCompliance(yes, failed)).rejects.toThrow("role read failed");
  });
});

describe("getMyStaffAccess: each tier from its own read", () => {
  const ARGS = {
    is_superadmin: { _user_id: USER },
    has_role: { _user_id: USER, _role: "admin" },
    is_moderator: { _user_id: USER },
  } as const;
  type Rpc = keyof typeof ARGS;
  const RPCS = Object.keys(ARGS) as Rpc[];
  const yes = { data: true, error: null };

  /** Each rpc answers from `answers`, or `otherwise`. */
  function runStaff(answers: Partial<Record<Rpc, RpcAnswer>>, otherwise: RpcAnswer = yes) {
    const rpc = vi.fn(async (name: string, _args: Record<string, unknown>) => {
      return answers[name as Rpc] ?? otherwise;
    });
    return {
      rpc,
      result: (getMyStaffAccess as unknown as Run)({
        data: undefined,
        context: { userId: USER, supabase: { rpc } },
      }),
    };
  }

  it.each(RPCS.flatMap((name) => [null, true].map((data) => [name, data] as const)))(
    "throws when %s fails (data %s), even though the other two said yes: no lower tier",
    async (name, data) => {
      const { result } = runStaff({ [name]: { data, error: { message: `${name} failed` } } });
      await expect(result).rejects.toThrow(`${name} failed`);
    },
  );

  it("answers every tier when all three say true, asking about the signed-in account", async () => {
    const { rpc, result } = runStaff({});
    await expect(result).resolves.toEqual({ isSuperadmin: true, isAdmin: true, isModerator: true });
    expect(rpc).toHaveBeenCalledTimes(3);
    for (const name of RPCS) expect(rpc).toHaveBeenCalledWith(name, ARGS[name]);
  });

  it("answers each tier from its own read", async () => {
    const no = { data: false, error: null };
    const { result } = runStaff({ is_superadmin: no, is_moderator: no });
    await expect(result).resolves.toEqual({
      isSuperadmin: false,
      isAdmin: true,
      isModerator: false,
    });
  });

  it.each([null, false])("answers no tier when every read says %s", async (data) => {
    const { result } = runStaff({}, { data, error: null });
    await expect(result).resolves.toEqual({
      isSuperadmin: false,
      isAdmin: false,
      isModerator: false,
    });
  });

  it.each(["true", 1, {}])(
    "grants no tier for %j, a truthy answer that is not true",
    async (data) => {
      const { result } = runStaff({}, { data, error: null });
      await expect(result).resolves.toEqual({
        isSuperadmin: false,
        isAdmin: false,
        isModerator: false,
      });
    },
  );
});
