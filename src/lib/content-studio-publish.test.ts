import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * publishStudioDraft's reads of the destination Page's connection and token (finding F8). A failed read says nothing
 * about the token, so it is never recorded as TOKEN_EXPIRED and never tells the superadmin to reconnect the Page: the
 * request fails in fixed words (the reporter keeps the database's failure) and nothing is posted. The attempt is closed
 * as READ_FAILED, so the draft can be published again, instead of staying "publishing" for good. A connection or token
 * that is really missing or inactive is still TOKEN_EXPIRED, and a publish that works is unchanged.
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

type Result = { data: unknown; error: { message: string } | null };

const h = vi.hoisted(() => ({
  /** What each service-role read answers, by table. */
  reads: {} as Record<string, { data: unknown; error: { message: string } | null }>,
  /** Every service-role rpc and update, in order. */
  calls: [] as Array<{ name: string; args?: unknown }>,
  /** The Graph API post. */
  publish: vi.fn(),
}));

vi.mock("@/lib/superadmin.server", () => {
  const admin = {
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async (): Promise<Result> => h.reads[table] ?? { data: null, error: null };
      q.update = (row: unknown) => {
        h.calls.push({ name: `update ${table}`, args: row });
        return { eq: async () => ({ data: null, error: null }) };
      };
      return q;
    },
    rpc: async (name: string, args: unknown) => {
      h.calls.push({ name, args });
      return { data: null, error: null };
    },
  };
  return { getAdmin: async () => admin, writeAudit: vi.fn() };
});
vi.mock("@/lib/content-studio.server", () => ({
  metaConfig: () => ({ ready: true, tokenKey: "key" }),
  loadContentStudioSettings: async () => ({ publishing: true }),
  decryptToken: async () => "page-token",
  publishToFacebookPage: (...args: unknown[]) => h.publish(...args),
}));

import { publishStudioDraft } from "@/lib/content-studio.functions";
import { failureBehind } from "@/lib/error-report";
import { PUBLISH_ERROR_MESSAGES } from "@/lib/content-studio";

const DRAFT = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";
const TIMEOUT = { message: "canceling statement due to statement timeout" };

/** The superadmin's own client: is_superadmin says yes, and begin_content_publish starts a new attempt. */
const context = () => ({
  userId: "33333333-3333-4333-8333-333333333333",
  supabase: {
    rpc: vi.fn(async (name: string) =>
      name === "is_superadmin"
        ? { data: true, error: null }
        : {
            data: [
              {
                attempt_id: ATTEMPT,
                attempt_status: "pending",
                created: true,
                destination_page_id: "page-1",
                payload: { message: "Hello" },
              },
            ],
            error: null,
          },
    ),
  },
});
const run = () =>
  (publishStudioDraft as unknown as (a: { data: unknown; context: unknown }) => Promise<unknown>)({
    data: { id: DRAFT, idempotencyKey: "key-12345678" },
    context: context(),
  });
const finishes = () => h.calls.filter((c) => c.name === "finish_content_publish");

beforeEach(() => {
  h.reads = {
    social_page_connections: {
      data: { id: "conn-1", page_id: "page-1", status: "active" },
      error: null,
    },
    social_page_tokens: { data: { token_ciphertext: "sealed" }, error: null },
  };
  h.calls = [];
  h.publish.mockReset();
  h.publish.mockResolvedValue({ ok: true, postId: "1_2" });
});

describe("publishStudioDraft when the connection or token read fails", () => {
  it.each(["social_page_connections", "social_page_tokens"])(
    "a failed %s read throws fixed words, posts nothing and records no TOKEN_EXPIRED",
    async (table) => {
      h.reads[table] = { data: null, error: TIMEOUT };
      const thrown = await run().catch((e: unknown) => e);
      expect((thrown as Error).message).toBe("Couldn't publish the draft. Please try again.");
      expect(failureBehind(thrown)).toEqual(TIMEOUT);
      expect(h.publish).not.toHaveBeenCalled();
      // Never TOKEN_EXPIRED, and the connection is left as it is.
      expect(finishes().map((c) => (c.args as { _error_code: string })._error_code)).toEqual([
        "READ_FAILED",
      ]);
      expect(finishes()[0].args).toEqual({
        _attempt: ATTEMPT,
        _succeeded: false,
        _external_post_id: null,
        _error_code: "READ_FAILED",
        _error_message: "Couldn't load the Page connection.",
      });
      expect(h.calls.filter((c) => c.name.startsWith("update"))).toEqual([]);
    },
  );
});

describe("publishStudioDraft with an answer, as before", () => {
  it("records TOKEN_EXPIRED when the connection is really missing", async () => {
    h.reads.social_page_connections = { data: null, error: null };
    await expect(run()).resolves.toEqual({
      status: "failed",
      code: "TOKEN_EXPIRED",
      message: PUBLISH_ERROR_MESSAGES.TOKEN_EXPIRED,
    });
    expect(finishes().map((c) => (c.args as { _error_code: string })._error_code)).toEqual([
      "TOKEN_EXPIRED",
    ]);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("records TOKEN_EXPIRED when the connection is inactive", async () => {
    h.reads.social_page_connections = {
      data: { id: "conn-1", page_id: "page-1", status: "expired" },
      error: null,
    };
    await expect(run()).resolves.toMatchObject({ status: "failed", code: "TOKEN_EXPIRED" });
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("records TOKEN_EXPIRED when there is no stored token", async () => {
    h.reads.social_page_tokens = { data: null, error: null };
    await expect(run()).resolves.toMatchObject({ status: "failed", code: "TOKEN_EXPIRED" });
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("publishes and records the post when everything reads", async () => {
    await expect(run()).resolves.toEqual({ status: "published", postId: "1_2" });
    expect(h.publish).toHaveBeenCalledWith({
      pageId: "page-1",
      pageToken: "page-token",
      payload: { message: "Hello" },
    });
    expect(finishes()).toEqual([
      {
        name: "finish_content_publish",
        args: {
          _attempt: ATTEMPT,
          _succeeded: true,
          _external_post_id: "1_2",
          _error_code: null,
          _error_message: null,
        },
      },
    ]);
  });
});
