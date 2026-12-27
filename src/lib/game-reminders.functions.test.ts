import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * flushMyDueGameReminders, the sweep the app runs for a signed-in player, files what it could not do as the scheduled run
 * does. A reminder it claimed and did not write is never due again, so the scheduled run can't see it and report it. The
 * same goes for a claim that went through with its answer lost. Every open app runs it every 5 minutes, so the same
 * failure is filed at most once every 30 minutes (reportWorkerFailure, real here).
 */
const h = vi.hoisted(() => ({
  sweep: vi.fn(),
  report: vi.fn(async (..._args: unknown[]) => {}),
  /** When a failure was filed, for the check of the last 30 minutes, and what that check asked for. */
  filedAt: null as string | null,
  asked: [] as unknown[][],
}));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<object>()),
  createServerFn: () => {
    const builder = { middleware: () => builder, handler: (fn: unknown) => fn };
    return builder;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => {
  const query = {
    eq: (...a: unknown[]) => (h.asked.push(a), query),
    gte: (_col: string, since: string) => ({
      limit: async () => ({
        data: h.filedAt && h.filedAt >= since ? [{ id: 1 }] : [],
        error: null,
      }),
    }),
  };
  return { supabaseAdmin: { from: () => ({ select: () => query }) } };
});
vi.mock("@/lib/game-reminders.server", async (original) => ({
  ...(await original<object>()),
  sendDueGameReminders: h.sweep,
}));
vi.mock("@/lib/error-report.server", async (original) => ({
  ...(await original<object>()),
  reportServerError: h.report,
}));

const { flushMyDueGameReminders } = await import("./game-reminders.functions");
const flush = flushMyDueGameReminders as unknown as (arg: {
  context: { userId: string };
}) => Promise<unknown>;

const SUMMARY = { sent: 2, checked: 4, pushed: 0, removed: 0, deferred: 0 };

describe("flushMyDueGameReminders", () => {
  beforeEach(() => {
    h.sweep.mockReset();
    h.report.mockClear();
    h.filedAt = null;
    h.asked = [];
  });

  it.each([
    [{ failed: 1 }, "reminder_write_failed"],
    [{ failed: 1, lost: 1 }, "reminder_write_failed; reminder_lost"],
  ])("reports %o, and still answers", async (counts, message) => {
    h.sweep.mockResolvedValue({ ...SUMMARY, ...counts });
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.sweep).toHaveBeenCalledWith(expect.anything(), { userId: "u1" });
    const route = "/_serverFn/flushMyDueGameReminders";
    expect(h.report.mock.calls).toEqual([
      [`flushMyDueGameReminders: ${message}`, null, "server_fn", { route }],
    ]);
  });

  it("files the same failure at most once every 30 minutes", async () => {
    h.sweep.mockResolvedValue({ ...SUMMARY, failed: 1 });
    h.filedAt = new Date(Date.now() - 29 * 60_000).toISOString();
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.report).not.toHaveBeenCalled();
    expect(h.asked).toContainEqual(["route", "/_serverFn/flushMyDueGameReminders"]);
    h.filedAt = new Date(Date.now() - 31 * 60_000).toISOString();
    await flush({ context: { userId: "u2" } });
    expect(h.report).toHaveBeenCalledTimes(1);
  });

  it("reports nothing when nothing failed", async () => {
    h.sweep.mockResolvedValue(SUMMARY);
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.report).not.toHaveBeenCalled();
  });
});
