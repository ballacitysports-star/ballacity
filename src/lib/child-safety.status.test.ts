/**
 * getMyChildStatus: the signed-in member's own cohort, consent, guardian controls and age policy, which the consent
 * screen (/onboarding/child) and every useMyChildStatus().can(...) check read.
 *
 * A failed read is not an answer. Only the my_child_context read was checked: a failed consent read came back as
 * consent: null, so the consent screen offered a new request that would replace the link the parent already has, and a
 * failed controls or policy read came back as the defaults. Each read's failure now throws the fixed account-status
 * sentence with the failure behind it (errorInsteadOf), never database text. No row is still an answer. These run the
 * real server function with the database faked. A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { DEFAULT_AGE_POLICY } from "@/lib/child-policy";

const USER = "44444444-4444-4444-8444-444444444444";

type Read = { data: unknown; error: unknown };

const h = vi.hoisted(() => ({
  /** Each read's answer, by `table(columns)` or `rpc:name`; a read with none answers ANSWERS' row. */
  reads: {} as Record<string, Read>,
  /** The reads made. */
  asked: [] as string[],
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
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

const fns = await import("./child-safety.functions");

const READS = {
  context: "rpc:my_child_context",
  consent:
    "parental_consents(status, method, parent_email, requested_at, approved_at, revoked_at, reverify_at)",
  controls: "child_controls(*)",
  policy: "app_settings(value)",
};

const PENDING = {
  status: "pending",
  method: "email_confirmation",
  parent_email: "parent@example.test",
  requested_at: "2026-12-01T00:00:00Z",
  approved_at: null,
  revoked_at: null,
  reverify_at: null,
};

/** A child with a request out to their parent; no stored controls or policy row. */
const ANSWERS: Record<string, Read> = {
  [READS.context]: {
    data: [
      {
        cohort: "child_under_13",
        age_review_required: false,
        jurisdiction: "US_FEDERAL",
        has_birthday: true,
      },
    ],
    error: null,
  },
  [READS.consent]: { data: PENDING, error: null },
  [READS.controls]: { data: null, error: null },
  [READS.policy]: { data: null, error: null },
};

const answer = (name: string): Read => {
  h.asked.push(name);
  return h.reads[name] ?? ANSWERS[name] ?? { data: null, error: null };
};

/** A PostgREST maybeSingle() read that answers its `table(columns)` read, whatever filters it was given. */
function query(table: string) {
  let columns = "";
  const q: Record<string, unknown> = {};
  q.select = (c: string) => {
    columns = c;
    return q;
  };
  q.eq = () => q;
  q.maybeSingle = async () => answer(`${table}(${columns})`);
  return q;
}

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;

function run() {
  return (fns.getMyChildStatus as unknown as Run)({
    data: undefined,
    context: {
      userId: USER,
      supabase: {
        rpc: async (name: string) => answer(`rpc:${name}`),
        from: (table: string) => query(table),
      },
    },
  });
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const STATUS_CHECK_FAILED = "Could not check your account status. Please try again.";
/** What postgrest-js answers for a failed call: it does not throw. */
const timeout = () => ({ code: "57014", message: "canceling statement due to statement timeout" });

beforeEach(() => {
  h.reads = {};
  h.asked.length = 0;
});

describe("getMyChildStatus", () => {
  it("answers from every read when each one answers", async () => {
    const status = await run();
    expect(status).toMatchObject({
      cohort: "child_under_13",
      ageReviewRequired: false,
      jurisdiction: "US_FEDERAL",
      consent: { status: "pending", parentEmail: "parent@example.test" },
      controls: null,
      policy: DEFAULT_AGE_POLICY,
      hasBirthday: true,
    });
    expect([...h.asked].sort()).toEqual(Object.values(READS).sort());
  });

  it("answers no request as consent: null, and no stored policy as the built-in one, when the reads find no row", async () => {
    h.reads[READS.consent] = { data: null, error: null };
    const status = (await run()) as { consent: unknown; policy: unknown };
    expect(status.consent).toBeNull();
    expect(status.policy).toEqual(DEFAULT_AGE_POLICY);
  });

  it.each(Object.entries(READS))(
    "throws the account-status sentence, not an answer, when the %s read fails",
    async (_label, read) => {
      const readError = timeout();
      h.reads[read] = { data: null, error: readError };
      const err = await rejection(run());
      expect(err.message).toBe(STATUS_CHECK_FAILED);
      expect(err.message).not.toContain("canceling statement");
      expect(failureBehind(err)).toBe(readError);
    },
  );
});
