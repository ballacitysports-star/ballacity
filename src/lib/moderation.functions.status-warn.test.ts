import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Two moderator writes that must not read as done when a step failed. setReportStatus (Investigating, Escalate,
 * Resolve, Dismiss) stops on a failed read of the report rather than write its notes over with NULL, and refuses a
 * write that matched no report; only a confirmed write is audited. Warn keeps the warning it wrote when the member's
 * notice could not be written, but says so: the audit entry records notified false, the failure is reported, and the
 * moderator is told "Warning recorded, but the member couldn't be notified." instead of "Warning issued" (after "Warning
 * issued (it was already restricted)." when Warn found the account restricted). These run the queue's server functions
 * against the in-memory database in moderation-restore-test-db.ts.
 */

const reported = vi.hoisted(() => ({ calls: [] as Array<[unknown, unknown]> }));

vi.mock(
  "@tanstack/react-start",
  async () => (await import("@/lib/moderation-restore-test-db")).reactStart,
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/moderation.server", () => ({ assertModerator: async () => undefined }));
vi.mock("@/lib/audit-log.server", async () => ({
  logAdminAction: (await import("@/lib/moderation-restore-test-db")).h.audit,
}));
vi.mock("@/integrations/supabase/client.server", async () => ({
  supabaseAdmin: (await import("@/lib/moderation-restore-test-db")).supabaseAdmin,
}));
vi.mock("@/lib/server-fn-report.server", () => ({
  reportServerFnError: async (error: unknown, route: unknown) => {
    reported.calls.push([error, route]);
  },
}));

import {
  applyModerationAction,
  setReportStatus,
  WARN_NOT_NOTIFIED,
} from "@/lib/moderation.functions";
import { failureBehind } from "@/lib/error-report";
import {
  ACTION_NOTES_NOT_UPDATED,
  ACTION_SUMMARY,
  ALREADY_RESTRICTED_NOTE,
} from "@/lib/moderation-restore";
import {
  ME,
  audits,
  author,
  fresh,
  h,
  profileNow,
  report,
  reportNow,
  resetDb,
  writesTo,
} from "@/lib/moderation-restore-test-db";

const NOTES = "Account suspended — harassment";
const status = (next: string, notes?: string) =>
  setReportStatus({ data: { reportId: ME, status: next, ...(notes ? { notes } : {}) } });
const warn = () =>
  applyModerationAction({ data: { reportId: ME, action: "warn", reason: "abuse" } });

beforeEach(() => {
  resetDb();
  reported.calls.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("setReportStatus: a failed step is never 'Report updated' (finding F1)", () => {
  beforeEach(() => {
    h.db.user_reports = [report({ resolution_notes: NOTES })];
  });

  it("stops on a failed read with fixed words: the notes are not erased and nothing is audited", async () => {
    const dbError = { message: "read failed" };
    h.failRead = (table) => table === "user_reports";
    const thrown = await status("dismissed").catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Couldn't update the report. Please try again.");
    // The reporter still gets the database's failure; the browser never does.
    expect(failureBehind(thrown)).toEqual(dbError);
    expect(writesTo("user_reports")).toEqual([]);
    expect(reportNow()).toMatchObject({ status: "resolved", resolution_notes: NOTES });
    expect(audits()).toEqual([]);
  });

  it("refuses a report that is gone with its own sentence, writing nothing", async () => {
    h.db.user_reports = [];
    await expect(status("investigating")).rejects.toThrow(/^Report not found$/);
    expect(writesTo("user_reports")).toEqual([]);
    expect(audits()).toEqual([]);
  });

  it("refuses a write that matched no report (deleted after the read), and audits nothing", async () => {
    h.beforeWrite = (table) => {
      if (table === "user_reports") h.db.user_reports.splice(0);
    };
    await expect(status("escalated")).rejects.toThrow(/^Report not found$/);
    expect(writesTo("user_reports")).toHaveLength(1);
    expect(audits()).toEqual([]);
  });

  it("fails visibly when the write fails, and audits nothing", async () => {
    h.failWrite = (table) => table === "user_reports";
    // The write's own failure, never "Report not found": the report is still there.
    await expect(status("dismissed")).rejects.toThrow(/^write failed$/);
    expect(reportNow()).toMatchObject({ status: "resolved", resolution_notes: NOTES });
    expect(audits()).toEqual([]);
  });

  it("keeps the notes an empty note box leaves, and audits the change it made, as before", async () => {
    await expect(status("dismissed")).resolves.toEqual({ ok: true });
    expect(reportNow()).toMatchObject({
      status: "dismissed",
      resolution_notes: NOTES,
      reviewed_by: "mod-1",
    });
    expect(audits()).toEqual([
      expect.objectContaining({
        action: "report.dismiss",
        target_type: "report",
        target_id: ME,
        before: { status: "resolved" },
        after: { status: "dismissed" },
        metadata: { status: "dismissed" },
      }),
    ]);
  });

  it("writes typed notes over the old ones, as before", async () => {
    await expect(status("escalated", "senior review")).resolves.toEqual({ ok: true });
    expect(reportNow()).toMatchObject({ status: "escalated", resolution_notes: "senior review" });
    expect(audits()).toHaveLength(1);
  });
});

describe("Warn when the member's notice could not be written (finding F3)", () => {
  beforeEach(() => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author()];
  });

  it("keeps the warning, records notified false, reports the failure and says the member wasn't notified", async () => {
    h.failInsert = (table) => table === "notifications";
    await expect(warn()).resolves.toEqual({
      ok: true,
      summary: WARN_NOT_NOTIFIED,
      notified: false,
    });
    expect(WARN_NOT_NOTIFIED).toBe("Warning recorded, but the member couldn't be notified.");
    // The warning stays, and the notes still start with Warn's own summary, which Restore reads.
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: `${ACTION_SUMMARY.warn} — abuse`,
    });
    expect(h.db.notifications ?? []).toEqual([]);
    const entries = audits().filter((a) => a.action === "user.warn");
    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({
      summary: ACTION_SUMMARY.warn,
      moderationState: "warned",
      notified: false,
    });
    expect(reported.calls).toEqual([
      [{ message: "insert failed" }, "/_serverFn/applyModerationAction"],
    ]);
  });

  it("keeps 'it was already restricted' and adds that the member wasn't notified, in the existing sentences", async () => {
    h.db.profiles = [author({ moderation_state: "suspended" })];
    h.failInsert = (table) => table === "notifications";
    await expect(warn()).resolves.toEqual({
      ok: true,
      summary: `${ACTION_SUMMARY.warn}${ALREADY_RESTRICTED_NOTE}. ${WARN_NOT_NOTIFIED}`,
      notified: false,
    });
    // The suspension stays, and the notes keep Warn's own summary with the note, which Restore reads.
    expect(profileNow()?.moderation_state).toBe("suspended");
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: `${ACTION_SUMMARY.warn}${ALREADY_RESTRICTED_NOTE} — abuse`,
    });
    const entries = audits().filter((a) => a.action === "user.warn");
    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({ notified: false });
    expect(reported.calls).toHaveLength(1);
  });

  it("says both, with one period between, when the notice failed and rewriting the notes failed too", async () => {
    // Warn finds the account restricted; another report's Restore lowers it before the check, which warns it after
    // all, so the notes are rewritten to "Warning issued", and that write fails.
    h.db.profiles = [author({ moderation_state: "suspended" })];
    h.failInsert = (table) => table === "notifications";
    let reportWrites = 0;
    h.beforeWrite = (table) => {
      if (table === "user_reports" && ++reportWrites === 1)
        profileNow()!.moderation_state = "active";
    };
    h.failWrite = (table) => table === "user_reports" && reportWrites === 2;
    await expect(warn()).resolves.toEqual({
      ok: true,
      summary: `${WARN_NOT_NOTIFIED} ${ACTION_NOTES_NOT_UPDATED}`,
      notified: false,
    });
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: `${ACTION_SUMMARY.warn}${ALREADY_RESTRICTED_NOTE} — abuse`,
    });
    const entries = audits().filter((a) => a.action === "user.warn");
    expect(entries).toEqual([
      expect.objectContaining({
        after: expect.objectContaining({
          summary: ACTION_SUMMARY.warn,
          moderationState: "warned",
          notified: false,
        }),
        metadata: { recheckFailed: true },
      }),
    ]);
  });

  it("says 'Warning issued' only when the notice was written, with the entry as before", async () => {
    await expect(warn()).resolves.toEqual({ ok: true, summary: ACTION_SUMMARY.warn });
    expect(h.db.notifications).toEqual([
      expect.objectContaining({
        user_id: "author",
        type: "moderation",
        title: "Community guidelines warning",
        body: "abuse",
        link: "/terms",
      }),
    ]);
    const entries = audits().filter((a) => a.action === "user.warn");
    expect(entries).toHaveLength(1);
    expect(entries[0].after).not.toHaveProperty("notified");
    expect(reported.calls).toEqual([]);
  });
});
