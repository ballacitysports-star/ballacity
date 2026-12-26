import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * sendTestPushToSelf, the superadmin's push tester (finding F15). A delivery-log write that failed is no record: the
 * answer says delivery null, so the panel shows "not recorded" rather than "sent". An identity lookup that failed is
 * neither linked nor not linked: the answer says linked null. Answers that came back are unchanged. The push provider
 * is a stub here; nothing leaves the test.
 */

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

const log = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  error: null as { message: string } | null,
  /** Answer a row together with the error (supabase-js never does; the guard must not trust the row). */
  rowWithError: false,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        select: () => ({
          maybeSingle: async () => {
            if (log.error && log.rowWithError)
              return {
                data: { status: row.status, created_at: "2026-12-13T10:00:00Z" },
                error: log.error,
              };
            if (log.error) return { data: null, error: log.error };
            log.rows.push(row);
            return {
              data: { status: row.status, created_at: "2026-12-13T10:00:00Z" },
              error: null,
            };
          },
        }),
      }),
    }),
  },
}));

import { sendTestPushToSelf } from "@/lib/push.functions";

const USER = "55555555-5555-4555-8555-555555555555";
type Answer = {
  ok: boolean;
  linked: boolean | null;
  identityError: string | null;
  enabledSubscriptions: number;
  delivery: { status: string; at: string } | null;
};
const run = () =>
  (sendTestPushToSelf as unknown as (a: { data: unknown; context: unknown }) => Promise<Answer>)({
    data: {},
    context: { userId: USER },
  });

/** The provider's answers: the identity lookup, then the send. */
function provider(identity: () => Promise<Response>) {
  return vi.fn(async (url: string) =>
    url.includes("/users/by/external_id/")
      ? identity()
      : new Response(JSON.stringify({ id: "n-1", recipients: 1 }), { status: 200 }),
  );
}
const linkedUser = () =>
  Promise.resolve(
    new Response(
      JSON.stringify({ subscriptions: [{ id: "s-1", type: "ChromePush", enabled: true }] }),
      { status: 200 },
    ),
  );

beforeEach(() => {
  log.rows = [];
  log.error = null;
  log.rowWithError = false;
  vi.stubEnv("ONESIGNAL_REST_API_KEY", "test-key");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendTestPushToSelf delivery log", () => {
  it("answers delivery null when the log write fails, never a 'sent' it did not record", async () => {
    vi.stubGlobal("fetch", provider(linkedUser));
    log.error = { message: "permission denied for table notification_delivery_log" };
    const out = await run();
    expect(out.ok).toBe(true);
    expect(out.delivery).toBeNull();
    expect(log.rows).toEqual([]);
  });

  it("answers delivery null when the log answers an error, even with a row", async () => {
    vi.stubGlobal("fetch", provider(linkedUser));
    log.error = { message: "insert failed" };
    log.rowWithError = true;
    const out = await run();
    expect(out.delivery).toBeNull();
  });

  it("answers the row the log recorded, as before", async () => {
    vi.stubGlobal("fetch", provider(linkedUser));
    const out = await run();
    expect(out.delivery).toEqual({ status: "sent", at: "2026-12-13T10:00:00Z" });
    expect(log.rows).toEqual([
      expect.objectContaining({ user_id: USER, channel: "push", status: "sent" }),
    ]);
  });
});

describe("sendTestPushToSelf identity lookup", () => {
  it("answers linked null when the lookup fails with a server error", async () => {
    vi.stubGlobal(
      "fetch",
      provider(() => Promise.resolve(new Response("bad gateway", { status: 502 }))),
    );
    const out = await run();
    expect(out.linked).toBeNull();
    expect(out.identityError).toBe("http_502");
  });

  it("answers linked null when the lookup cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      provider(() => Promise.reject(new TypeError("fetch failed"))),
    );
    const out = await run();
    expect(out.linked).toBeNull();
    expect(out.identityError).toBe("identity_fetch_failed");
  });

  it("answers linked null when the lookup answers 200 with a body that is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      provider(() => Promise.resolve(new Response("<html>oops</html>", { status: 200 }))),
    );
    const out = await run();
    expect(out.linked).toBeNull();
    expect(out.identityError).toBe("identity_parse_failed");
  });

  it("answers linked false only when the provider says the account is unknown (404)", async () => {
    vi.stubGlobal(
      "fetch",
      provider(() => Promise.resolve(new Response("{}", { status: 404 }))),
    );
    const out = await run();
    expect(out.linked).toBe(false);
    expect(out.identityError).toBeNull();
  });

  it("answers linked true with the subscriptions when the lookup works", async () => {
    vi.stubGlobal("fetch", provider(linkedUser));
    const out = await run();
    expect(out.linked).toBe(true);
    expect(out.enabledSubscriptions).toBe(1);
  });
});
