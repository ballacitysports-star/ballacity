import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * flushMyDueGameReminders, the sweep the app runs for a signed-in player, files what it could not do as the scheduled run
 * does. A reminder it claimed and did not write is never due again, so the scheduled run can't see it and report it. The
 * same goes for a claim that went through with its answer lost.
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
vi.mock("@/lib/game-reminders.server", async (original) => ({
  ...(await original<object>()),
  sendDueGameReminders: h.sweep,
}));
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

  it.each([
    [{ failed: 1 }, "reminder_write_failed"],
    [{ failed: 1, lost: 1 }, "reminder_write_failed; reminder_lost"],
  ])("reports %o, and still answers", async (counts, message) => {
    h.sweep.mockResolvedValue({ ...SUMMARY, ...counts });
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.sweep).toHaveBeenCalledWith({ admin: true }, { userId: "u1" });
    expect(h.report).toHaveBeenCalledTimes(1);
    const [error, request, kind, options] = h.report.mock.calls[0]!;
    expect((error as Error).message).toBe(message);
    expect([request, kind, options]).toEqual([
      null,
      "server_fn",
      { route: "/_serverFn/flushMyDueGameReminders" },
    ]);
  });

  it("reports nothing when nothing failed", async () => {
    h.sweep.mockResolvedValue(SUMMARY);
    expect(await flush({ context: { userId: "u1" } })).toEqual({ sent: 2 });
    expect(h.report).not.toHaveBeenCalled();
  });
});
