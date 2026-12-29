import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * publishStudioDraft's reads of the destination Page's connection and token (finding F8). A failed read says nothing
 * about the token, so it is never recorded as TOKEN_EXPIRED and never tells the superadmin to reconnect the Page: the
 * answer is a failed one in fixed words (READ_FAILED; the reporter keeps the database's failure) and nothing is posted.
 * The attempt is closed as READ_FAILED, so the draft can be published again, instead of staying "publishing" for good,
 * and the studio's next request (a new key, as after any failed answer) starts a new attempt. A failure to close the
 * attempt goes to the reporter too, and the answer stays the same. A connection or token that is really missing or
 * inactive is still TOKEN_EXPIRED, and a publish that works is unchanged.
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
  /** begin_content_publish's attempt for each idempotency key, and what finish_content_publish recorded on each. */
  keys: {} as Record<string, string>,
  attempts: {} as Record<string, Record<string, unknown>>,
  /** What the handler filed with the error reporter. */
  reported: [] as Array<[unknown, unknown]>,
  /** What finish_content_publish answers: it records the outcome unless this is set. */
  finishError: null as { message: string } | null,
}));

vi.mock("@/lib/superadmin.server", () => {
  const admin = {
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (c: string, v: unknown) => {
        filters[c] = v;
        return q;
      };
      q.maybeSingle = async (): Promise<Result> => h.reads[table] ?? { data: null, error: null };
      // A retried request's read of the attempt it reports.
      q.single = async (): Promise<Result> => ({
        data: h.attempts[filters.id as string] ?? null,
        error: null,
      });
      q.update = (row: unknown) => {
        h.calls.push({ name: `update ${table}`, args: row });
        return { eq: async () => ({ data: null, error: null }) };
      };
      return q;
    },
    rpc: async (name: string, args: unknown) => {
      h.calls.push({ name, args });
      if (name === "finish_content_publish") {
        if (h.finishError) return { data: null, error: h.finishError };
        const a = args as Record<string, unknown>;
        h.attempts[a._attempt as string] = {
          status: a._succeeded ? "succeeded" : "failed",
          external_post_id: a._external_post_id,
          error_code: a._error_code,
          error_message: a._error_message,
        };
      }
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
vi.mock("@/lib/server-fn-report.server", () => ({
  reportServerFnError: async (error: unknown, route: unknown) => {
    h.reported.push([error, route]);
  },
}));

import { publishStudioDraft } from "@/lib/content-studio.functions";
import { PUBLISH_ERROR_MESSAGES } from "@/lib/content-studio";

const DRAFT = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";
const TIMEOUT = { message: "canceling statement due to statement timeout" };

/**
 * The superadmin's own client: is_superadmin says yes, and begin_content_publish starts a new attempt for a new key
 * (ATTEMPT first, then attempt-2, ...) and hands back the same attempt for a key it has seen.
 */
const context = () => ({
  userId: "33333333-3333-4333-8333-333333333333",
  supabase: {
    rpc: vi.fn(async (name: string, args?: { _idempotency_key: string }) => {
      if (name === "is_superadmin") return { data: true, error: null };
      const key = args!._idempotency_key;
      const created = !(key in h.keys);
      if (created) {
        const n = Object.keys(h.keys).length;
        h.keys[key] = n === 0 ? ATTEMPT : `attempt-${n + 1}`;
        h.attempts[h.keys[key]] = { status: "pending" };
      }
      return {
        data: [
          {
            attempt_id: h.keys[key],
            attempt_status: h.attempts[h.keys[key]].status,
            created,
            destination_page_id: "page-1",
            payload: { message: "Hello" },
          },
        ],
        error: null,
      };
    }),
  },
});
const run = (idempotencyKey = "key-12345678") =>
  (publishStudioDraft as unknown as (a: { data: unknown; context: unknown }) => Promise<unknown>)({
    data: { id: DRAFT, idempotencyKey },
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
  h.keys = {};
  h.attempts = {};
  h.reported = [];
  h.finishError = null;
  h.publish.mockReset();
  h.publish.mockResolvedValue({ ok: true, postId: "1_2" });
});

describe("publishStudioDraft when the connection or token read fails", () => {
  const READ_FAILED = {
    status: "failed",
    code: "READ_FAILED",
    message: "Couldn't load the Page connection.",
  };

  it.each(["social_page_connections", "social_page_tokens"])(
    "a failed %s read answers READ_FAILED in fixed words, reports the failure, posts nothing and records no TOKEN_EXPIRED",
    async (table) => {
      h.reads[table] = { data: null, error: TIMEOUT };
      await expect(run()).resolves.toEqual(READ_FAILED);
      expect(PUBLISH_ERROR_MESSAGES.READ_FAILED).toBe(READ_FAILED.message);
      // The reporter gets the database's failure; the answer never does.
      expect(h.reported).toEqual([[TIMEOUT, "/_serverFn/publishStudioDraft"]]);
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

  it("reports a failure to close the attempt as well, and still answers READ_FAILED in the same words", async () => {
    const FINISH_FAILED = { message: "TypeError: fetch failed" };
    h.reads.social_page_tokens = { data: null, error: TIMEOUT };
    h.finishError = FINISH_FAILED;
    await expect(run()).resolves.toEqual(READ_FAILED);
    expect(finishes()).toHaveLength(1);
    // Both failures go to the reporter; neither reaches the answer.
    expect(h.reported).toEqual([
      [TIMEOUT, "/_serverFn/publishStudioDraft"],
      [FINISH_FAILED, "/_serverFn/publishStudioDraft"],
    ]);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.calls.filter((c) => c.name.startsWith("update"))).toEqual([]);
  });

  it("a second request after READ_FAILED, with the new key the studio sends, starts a new attempt and posts", async () => {
    h.reads.social_page_tokens = { data: null, error: TIMEOUT };
    await expect(run("key-first-1")).resolves.toEqual(READ_FAILED);
    // The same key reports the finished attempt again, without reading or posting: why the studio sends a new one.
    await expect(run("key-first-1")).resolves.toEqual(READ_FAILED);
    h.reads.social_page_tokens = { data: { token_ciphertext: "sealed" }, error: null };
    await expect(run("key-second-2")).resolves.toEqual({ status: "published", postId: "1_2" });
    expect(h.publish).toHaveBeenCalledTimes(1);
    expect(
      finishes().map((c) => {
        const a = c.args as { _attempt: string; _succeeded: boolean; _error_code: string | null };
        return [a._attempt, a._succeeded, a._error_code];
      }),
    ).toEqual([
      [ATTEMPT, false, "READ_FAILED"],
      ["attempt-2", true, null],
    ]);
    expect(h.reported).toHaveLength(1);
  });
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
