import { describe, expect, it, vi } from "vitest";

/**
 * generateStudioDraftWithAi hands on what the AI session throws as it is. Those are words for the reader already (which
 * limit is reached, or what the safety check refused), and the error reports find a database failure behind them.
 */
const h = vi.hoisted(() => ({ generate: vi.fn(), insert: vi.fn() }));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware: () => b,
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
vi.mock("@/lib/superadmin.server", () => {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.maybeSingle = async () => ({ data: { id: "source", status: "new" }, error: null });
  q.insert = h.insert;
  return { getAdmin: async () => ({ from: () => q }), writeAudit: vi.fn() };
});
vi.mock("@/lib/content-studio.server", () => ({
  loadContentStudioSettings: async () => ({ aiDrafts: true }),
  generateStudioDraft: h.generate,
}));

import { generateStudioDraftWithAi } from "@/lib/content-studio.functions";
import { AI_ERROR_MESSAGES } from "@/lib/ai/errors";
import { errorInsteadOf } from "@/lib/error-report";

const draft = () =>
  (
    generateStudioDraftWithAi as unknown as (a: {
      data: unknown;
      context: unknown;
    }) => Promise<unknown>
  )({
    data: { sourceId: "11111111-1111-4111-8111-111111111111", kind: "event" },
    context: { userId: "staff", supabase: { rpc: async () => ({ data: true, error: null }) } },
  });

describe("an AI draft that can't be made", () => {
  it.each([
    ["the limit is reached", new Error(AI_ERROR_MESSAGES.QUOTA_EXCEEDED)],
    [
      "the database fails",
      errorInsteadOf(
        { message: "permission denied for function ai_reserve_quota", code: "42501" },
        AI_ERROR_MESSAGES.PROVIDER_ERROR,
      ),
    ],
  ])("hands on the session's own error when %s, and saves nothing", async (_why, error) => {
    h.generate.mockRejectedValueOnce(error);
    await expect(draft()).rejects.toBe(error);
    expect(h.insert).not.toHaveBeenCalled();
  });
});
