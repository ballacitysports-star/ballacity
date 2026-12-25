import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * flushMyDueGameReminders, the sweep the app runs for a signed-in player. A reminder it loses (claimed, not written, and
 * the claim not given back) is never due again, so no later run can report it: this one has to. What failed but is still
 * due is left to the scheduled run, which tries it again and reports it if it fails there too.
 */
const h = vi.hoisted(() => ({
  sweep: vi.fn(),
  report: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<object>()),
  createServerFn: () => {
    const builder = { middleware: () => builder, handler: (fn: unknown) => fn };
    return builder;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { admin: true } }));
vi.mock("@/lib/game-reminders.server", () => ({ sendDueGameReminders: h.sweep }));
vi.mock("@/lib/error-report.server", () => ({ reportServerError: h.report }));

const { flushMyDueGameReminders } = await import("./game-reminders.functions");
const flush = flushMyDueGameReminders as unknown as (arg: {
  context: { userId: string };
}) => Promise<unknown>;

const SUMMARY = { sent: 2, checked: 4, pushed: 0, removed: 0, deferred: 0 };

describe("flushMyDueGameReminders", () => {
  beforeEach(() => {
    h.sweep.mockReset();
    h.report.mockClear();
  });

  it("reports a reminder it lost, and still answers", async () => {
    h.sweep.mockResolvedValue({ ...SUMMARY, lost: 1 });
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.sweep).toHaveBeenCalledWith({ admin: true }, { userId: "u1" });
    expect(h.report).toHaveBeenCalledTimes(1);
    const [error, request, kind, options] = h.report.mock.calls[0]!;
    expect((error as Error).message).toBe("reminder_lost");
    expect([request, kind, options]).toEqual([
      null,
      "server_fn",
      { route: "/_serverFn/flushMyDueGameReminders" },
    ]);
  });

  it.each([
    ["nothing failed", {}],
    ["what failed is still due", { failed: 1 }],
  ])("reports nothing when %s", async (_n, counts) => {
    h.sweep.mockResolvedValue({ ...SUMMARY, ...counts });
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.report).not.toHaveBeenCalled();
  });
});
