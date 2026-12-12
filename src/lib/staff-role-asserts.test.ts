/**
 * The server role gates in front of the staff server functions: assertSuperadmin, assertModerator, and the gates
 * inside admin, audit log, legal documents, monetization analytics and the test-account seed. Only an explicit true
 * grants. A truthy answer that is not true is refused with the gate's own text. A failed role read throws its own
 * error: it is neither a refusal nor a grant. A gate that reads two roles throws when either read failed, even when
 * the other said yes. A grant is seen as PAST_THE_GATE, which the first read after the gate throws; a refusal or an
 * error comes before any such read. A server function is its handler here, as in staff-access-checks.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const USER = "55555555-5555-4555-8555-555555555555";
const PAST = "PAST_THE_GATE";
const TIMEOUT = "canceling statement due to statement timeout";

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
// The service-role client is only reached past a gate.
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: new Proxy(
    {},
    {
      get() {
        throw new Error("PAST_THE_GATE");
      },
    },
  ),
}));

import { assertSuperadmin } from "./superadmin.server";
import { assertModerator } from "./moderation.server";
import { adminListUsers } from "./admin.functions";
import { auditLogFacets, exportAuditLogs } from "./audit-log.functions";
import { adminListLegalDocuments } from "./legal-documents.functions";
import { monetizationAnalytics } from "./monetization/analytics.functions";
import { seedTestAccounts } from "./seed-test-accounts.functions";

type RpcAnswer = { data: unknown; error: { message: string } | null };
type Args = Record<string, unknown>;
type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;

/**
 * A caller's Supabase client. `answer` gives the role reads; any other rpc, and every table read, is past the gate.
 */
function client(answer: (name: string, args: Args) => RpcAnswer | undefined) {
  const rpc = vi.fn(async (name: string, args: Args) => {
    const a = answer(name, args);
    if (!a) throw new Error(PAST);
    return a;
  });
  const from = vi.fn((_table: string) => {
    throw new Error(PAST);
  });
  return { rpc, from };
}

type Supabase = ReturnType<typeof client>;

/** Runs a server function as the signed-in USER. */
const serverFn = (fn: unknown) => (supabase: Supabase) =>
  (fn as Run)({ data: undefined, context: { userId: USER, supabase } });

/** Runs an exported gate as the first step of a server function. */
const gate =
  (assert: (ctx: { supabase: unknown; userId: string }) => Promise<void>) =>
  async (supabase: Supabase) => {
    await assert({ supabase, userId: USER });
    throw new Error(PAST);
  };

beforeEach(() => {
  // seedTestAccounts runs its role gate only on a local Supabase or the E2E sandbox.
  vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54321");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const GATES = [
  {
    name: "assertSuperadmin",
    run: gate(assertSuperadmin),
    read: ["is_superadmin", { _user_id: USER }],
    refusal: "Forbidden",
  },
  {
    name: "assertModerator",
    run: gate(assertModerator),
    read: ["is_moderator", { _user_id: USER }],
    refusal: "Forbidden",
  },
  {
    name: "assertAdmin, through adminListUsers",
    run: serverFn(adminListUsers),
    read: ["has_role", { _user_id: USER, _role: "admin" }],
    refusal: "Forbidden",
  },
  {
    name: "assertAuditReader, through auditLogFacets",
    run: serverFn(auditLogFacets),
    read: ["is_moderator", { _user_id: USER }],
    refusal: "Admin access required",
  },
  {
    name: "the monetization assertAdmin, through monetizationAnalytics",
    run: serverFn(monetizationAnalytics),
    read: ["is_superadmin", { _user_id: USER }],
    refusal: "Superadmin access required",
  },
  {
    name: "the admin gate in seedTestAccounts",
    run: serverFn(seedTestAccounts),
    read: ["has_role", { _user_id: USER, _role: "admin" }],
    refusal: "Forbidden: admin role required",
  },
] as const;

describe.each(GATES)("$name", ({ run, read, refusal }) => {
  const [readName, readArgs] = read;

  /** Every read of the gate's role gives `answer`. */
  function withAnswer(answer: RpcAnswer) {
    const supabase = client((name, args) =>
      name === readName && args._role === (readArgs as Args)._role ? answer : undefined,
    );
    return { supabase, result: run(supabase) };
  }

  it("throws the read's own error when the role read fails, not the refusal", async () => {
    const { supabase, result } = withAnswer({ data: null, error: { message: TIMEOUT } });
    await expect(result).rejects.toHaveProperty("message", TIMEOUT);
    expect(supabase.rpc).toHaveBeenCalledWith(readName, readArgs);
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it("throws on an error even when data says true: an error never grants", async () => {
    const { result } = withAnswer({ data: true, error: { message: "upstream failure" } });
    await expect(result).rejects.toHaveProperty("message", "upstream failure");
  });

  it("grants when the read says true, asking about the signed-in account", async () => {
    const { supabase, result } = withAnswer({ data: true, error: null });
    await expect(result).rejects.toHaveProperty("message", PAST);
    expect(supabase.rpc).toHaveBeenCalledWith(readName, readArgs);
  });

  it.each([false, null, undefined])("refuses when the read says %s", async (data) => {
    const { supabase, result } = withAnswer({ data, error: null });
    await expect(result).rejects.toHaveProperty("message", refusal);
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it.each(["true", 1, {}])("refuses %j, a truthy answer that is not true", async (data) => {
    const { supabase, result } = withAnswer({ data, error: null });
    await expect(result).rejects.toHaveProperty("message", refusal);
    expect(supabase.from).not.toHaveBeenCalled();
  });
});

const yes: RpcAnswer = { data: true, error: null };
const no: RpcAnswer = { data: false, error: null };
const adminFailed: RpcAnswer = { data: null, error: { message: "admin read failed" } };
const superadminFailed: RpcAnswer = { data: null, error: { message: "superadmin read failed" } };

const TWO_READ_GATES = [
  {
    name: "assertAuditExporter, through exportAuditLogs",
    run: serverFn(exportAuditLogs),
    refusal: "Admin access required to export audit history",
  },
  {
    name: "the legal documents assertAdmin, through adminListLegalDocuments",
    run: serverFn(adminListLegalDocuments),
    refusal: "Admin access required",
  },
] as const;

describe.each(TWO_READ_GATES)("$name: admin or superadmin", ({ run, refusal }) => {
  /** has_role answers `admin` and `superadmin` separately; exportAuditLogs's reader check says yes first. */
  function withRoles(admin: RpcAnswer, superadmin: RpcAnswer) {
    const supabase = client((name, args) => {
      if (name === "is_moderator") return yes;
      if (name === "has_role" && args._role === "admin") return admin;
      if (name === "has_role" && args._role === "superadmin") return superadmin;
      return undefined;
    });
    return { supabase, result: run(supabase) };
  }

  it.each([
    ["an admin who is not a superadmin", yes, no],
    ["a superadmin who is not an admin", no, yes],
    ["an admin who is also a superadmin", yes, yes],
  ])("grants %s, asking about the signed-in account", async (_who, admin, superadmin) => {
    const { supabase, result } = withRoles(admin, superadmin);
    await expect(result).rejects.toHaveProperty("message", PAST);
    expect(supabase.rpc).toHaveBeenCalledWith("has_role", { _user_id: USER, _role: "admin" });
    expect(supabase.rpc).toHaveBeenCalledWith("has_role", { _user_id: USER, _role: "superadmin" });
  });

  it.each([false, null, undefined, "true", 1, {}])(
    "refuses when both reads say %j",
    async (data) => {
      const { supabase, result } = withRoles({ data, error: null }, { data, error: null });
      await expect(result).rejects.toHaveProperty("message", refusal);
      expect(supabase.from).not.toHaveBeenCalled();
    },
  );

  it("throws when the admin read fails, even though the superadmin read said yes", async () => {
    const { supabase, result } = withRoles(adminFailed, yes);
    await expect(result).rejects.toHaveProperty("message", "admin read failed");
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it("throws when the superadmin read fails, even though the admin read said yes", async () => {
    const { supabase, result } = withRoles(yes, superadminFailed);
    await expect(result).rejects.toHaveProperty("message", "superadmin read failed");
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it("throws on an error even when that read's data says true", async () => {
    const { result } = withRoles({ data: true, error: { message: "upstream failure" } }, no);
    await expect(result).rejects.toHaveProperty("message", "upstream failure");
  });

  it.each([
    ["the admin read fails and the superadmin read says no", adminFailed, no, "admin read failed"],
    [
      "the superadmin read fails and the admin read says no",
      no,
      superadminFailed,
      "superadmin read failed",
    ],
    ["both reads fail", adminFailed, superadminFailed, "admin read failed"],
  ])(
    "throws the read's own error, not the refusal, when %s",
    async (_c, admin, superadmin, msg) => {
      const { result } = withRoles(admin, superadmin);
      await expect(result).rejects.toHaveProperty("message", msg);
    },
  );
});
