import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Restore in the moderation queue undoes only what this report's own action did (owner decisions 2026-11-28 a and b,
 * moderation-restore.ts), for every report type: the account's suspension or ban, its warning, and the hide on its game,
 * reel or post. Remove content, Suspend, Ban and Warn never take over or lower a change someone else made, and record
 * what they wrote in their audit entry, so a later action on the same report never loses its undo. When another report
 * keeps this report's own action, Restore is refused and changes nothing. These tests run the queue's server functions
 * against a small in-memory database that applies each query's filters the way PostgREST does (and the hosted_games hide
 * trigger, sync_listing_hidden), with the audit log written by the actions themselves, so they check what is left in the
 * rows, not only which calls were made (the database is in moderation-restore-test-db.ts). moderation.functions.restore-
 * undo.test.ts covers what keeps a report's own undo and what another report does while Restore runs;
 * moderation.functions.post-reports.test.ts covers post reports call by call.
 */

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

import { applyModerationAction, listReports, setReportStatus } from "@/lib/moderation.functions";
import {
  ACTION_NOTES_NOT_UPDATED,
  ACTION_NOT_RESOLVED,
  ACTION_REPORT_CHANGED,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  HOST_HIDE_STAYS,
  MESSAGE_STAYS_REMOVED,
  NO_REEL_SCREEN,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  RESTORE_LEFT_REPORT,
  RESTORE_READ_FAILED,
  RESTORE_REFUSED_PREFIX,
  RESTORE_REPORT_CHANGED,
  keptAccount,
  keptOlderAccount,
  keptOwnState,
  keptSentence,
  keptState,
  keptWarning,
  restoreRefusal,
} from "@/lib/moderation-restore";
import {
  ME,
  OTHER,
  THIRD,
  T_EARLIER,
  T_LATER,
  T_MINE,
  at,
  audits,
  author,
  banned,
  entry,
  fresh,
  h,
  hidEntry,
  other,
  profileNow,
  report,
  reportNow,
  resetDb,
  restoreAudit,
  restrictEntry,
  row,
  writesTo,
  type Row,
} from "@/lib/moderation-restore-test-db";

const restore = (reportId = ME) =>
  applyModerationAction({ data: { reportId, action: "restore", reason: "appeal upheld" } });
const act = (action: string, reportId = ME) =>
  applyModerationAction({ data: { reportId, action, reason: "abuse" } });
const accountStays = (state: string, why: string) => keptSentence(keptAccount(state, why));
/** An older action's suspension or ban, kept for a superadmin (owner decision 2026-11-29), as the summary says it. */
const olderAccountStays = (state: string) => keptSentence(keptOlderAccount(state));
/** A Restore that undid nothing, or keeps this report's own change for now, leaves the report as it is, and says so. */
const left = (summary: string) => `${summary} ${RESTORE_LEFT_AS_IS}`;
const WHO = RESTORE_KEEPS.account;

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe("Restore on an account (a suspension or ban)", () => {
  it("lifts the ban this report's own Ban made, and audits what it cleared on the user too", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    const out = await restore();
    expect(out.summary).toBe("Ban lifted.");
    expect(profileNow()).toMatchObject({
      suspended_at: null,
      suspended_reason: null,
      moderation_state: "active",
    });
    // only while suspended_at and moderation_state still hold this report's ban
    expect(writesTo("profiles")[0].filters).toEqual([
      ["eq", "id", "author"],
      ["eq", "suspended_at", T_MINE],
      ["eq", "moderation_state", "banned"],
    ]);
    expect(reportNow()).toMatchObject({
      status: "dismissed",
      resolution_notes: "Ban lifted. — appeal upheld",
    });
    const cleared = {
      suspended_at: T_MINE,
      suspended_reason: "Moderation action: ban",
      moderation_state: "banned",
      moderation_state_after: "active",
    };
    const [onReport, onUser] = audits().filter((a) => a.action === "user.restore");
    expect(onReport).toMatchObject({
      target_type: "user",
      metadata: {
        restore: { lifted: [{ what: "account", ...cleared }], kept: [], reportUpdated: true },
      },
    });
    expect(onUser).toMatchObject({
      target_type: "user",
      target_id: "author",
      before: { reportId: ME, ...cleared },
    });
  });

  it("lifts the suspension this report's own Suspend made", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account suspended" })];
    h.db.profiles = [banned(T_MINE, "suspended")];
    h.db.admin_audit_log = [restrictEntry("user.suspend")];
    expect((await restore()).summary).toBe("Suspension lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("keeps a later ban, whoever made it, and says where a superadmin lifts it", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account suspended — abuse" }),
      other({ resolution_notes: "Account banned — spam" }),
    ];
    h.db.profiles = [banned(T_LATER)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(left(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`));
    expect(out.summary).toContain("/superadmin, Users & profiles, Restore account");
    // it undid nothing, so the report keeps its status, notes and reviewed_at
    expect(reportNow()).toMatchObject({
      status: "resolved",
      reviewed_at: T_MINE,
      resolution_notes: "Account suspended — abuse",
    });
    expect(writesTo("user_reports")).toEqual([]);
    // the attempt is still on record
    expect(restoreAudit()).toMatchObject({
      metadata: { restore: { lifted: [], reportUpdated: false } },
    });
  });

  it("keeps an older report's own suspension, which may have overwritten an earlier report's ban, for a superadmin (owner decision 2026-11-29)", async () => {
    // before Suspend was guarded, this report's Suspend could rewrite suspended_at over the other report's ban; no audit
    // entry records what it wrote, so only its notes and reviewed_at say the suspension is its own
    h.db.user_reports = [
      report({ resolution_notes: "Account suspended — abuse" }),
      other({ resolution_notes: "Account banned — spam", reviewed_at: T_EARLIER }),
    ];
    h.db.profiles = [banned(T_MINE, "suspended")];
    const out = await restore();
    // it changes nothing, is not refused (dismissing the other report would not let it lift this), and says where a
    // superadmin lifts it
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "suspended" });
    expect(out.summary).toBe(left(`Nothing undone. ${olderAccountStays("suspended")}`));
    expect(out.summary).toContain("/superadmin, Users & profiles, Restore account");
    expect(writesTo("user_reports")).toEqual([]);
    expect(reportNow()).toMatchObject({
      status: "resolved",
      reviewed_at: T_MINE,
      resolution_notes: "Account suspended — abuse",
    });
    expect(restoreAudit()).toMatchObject({
      after: { undid: [] },
      metadata: {
        restore: {
          lifted: [],
          kept: [{ what: "account", state: "suspended", why: WHO.olderAction }],
          reportUpdated: false,
        },
      },
    });
  });

  it("counts only another report, not dismissed, that suspended or banned the account", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account banned — abuse" }),
      other({ resolution_notes: "Account banned — spam", status: "dismissed" }),
      other({ id: THIRD, resolution_notes: "Game hidden" }),
      other({ id: "44444444-4444-4444-8444-444444444444", resolution_notes: null }),
    ];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    expect((await restore()).summary).toBe("Ban lifted.");
  });

  it("keeps a suspension a superadmin made, whatever this report's notes say", async () => {
    // a superadmin's suspension (superadminSuspendUser) writes suspended_at, not moderation_state
    for (const notes of ["Account banned — abuse", null, "Warning issued"]) {
      h.db.user_reports = [report({ resolution_notes: notes })];
      h.db.profiles = [banned(T_LATER, "active")];
      h.writes = [];
      const out = await restore();
      expect(writesTo("profiles")).toEqual([]);
      expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "active" });
      expect(out.summary).toBe(
        left(
          `Nothing undone. ${accountStays("suspended", notes?.startsWith("Account") ? WHO.changedSince : WHO.notThisReport)}`,
        ),
      );
    }
  });

  it("keeps the ban once this report's reviewed_at changed after a Ban it did not record", async () => {
    // a report acted on before actions were recorded: a status change re-stamps reviewed_at, and the rule fails safe
    h.db.user_reports = [
      report({
        resolution_notes: "Account banned — abuse",
        status: "escalated",
        reviewed_at: T_LATER,
      }),
    ];
    h.db.profiles = [banned(T_MINE)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(out.summary).toBe(left(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`));
  });

  it("leaves moderation_state as it is once a superadmin lifted only the suspension, when only its notes claim the ban, and names no screen", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [author({ moderation_state: "banned" })];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()?.moderation_state).toBe("banned");
    expect(out.summary).toBe(
      left(`Nothing undone. ${keptSentence(keptState("banned", RESTORE_KEEPS_STATE.unknown))}`),
    );
    expect(out.summary).not.toContain("superadmin");
  });

  it("does not lift a suspension at the same instant that this report's notes do not claim", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(out.summary).toBe(left(`Nothing undone. ${accountStays("banned", WHO.notThisReport)}`));
  });

  it("keeps a ban made between its read and its write", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    h.beforeWrite = (table) => {
      if (table === "profiles") Object.assign(profileNow()!, { suspended_at: T_LATER });
    };
    const out = await restore();
    expect(writesTo("profiles")).toHaveLength(1);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(left(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`));
  });

  it("leaves the report as it was when lifting the ban failed, so Restore can run again", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    h.failWrite = (table) => table === "profiles";
    const out = await restore();
    expect(out.summary).toBe(
      `Nothing undone. ${accountStays("banned", "lifting it failed")} ${RESTORE_LEFT_REPORT}`,
    );
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Account banned — abuse",
    });
    expect(writesTo("user_reports")).toEqual([]);
  });

  it("lifts no suspension on a report whose own action hid content", async () => {
    h.db.user_reports = [
      report({ subject_type: "game", game_id: "g-1", resolution_notes: "Game hidden" }),
    ];
    h.db.hosted_games = [
      { id: "g-1", title: "Sunday run", hidden_at: T_MINE, moderator_hidden_at: T_MINE },
    ];
    h.db.profiles = [banned(T_EARLIER)];
    h.db.admin_audit_log = [hidEntry("game", "g-1")];
    const out = await restore();
    expect(row("hosted_games", "g-1")).toMatchObject({
      hidden_at: null,
      moderator_hidden_at: null,
    });
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
    expect(out.summary).toBe(`Game unhidden. ${accountStays("banned", WHO.notThisReport)}`);
    expect(restoreAudit()).toMatchObject({
      metadata: {
        restore: {
          lifted: [{ what: "game", moderator_hidden_at: T_MINE }],
          kept: [{ what: "account", state: "banned", why: WHO.notThisReport }],
        },
      },
    });
  });

  it("a second Restore of the same report undoes nothing more", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    expect((await restore()).summary).toBe("Ban lifted.");
    // a superadmin suspends the account later: its own entry records a suspension that is no longer there
    Object.assign(profileNow()!, { suspended_at: T_LATER });
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "active" });
    expect(out.summary).toBe(
      left(`Nothing undone. ${accountStays("suspended", WHO.changedSince)}`),
    );
  });
});

describe("Suspend, Ban and Warn, on any report type", () => {
  it.each(["suspend", "ban"])(
    "%s writes one timestamp to suspended_at, the report's reviewed_at and its audit entry",
    async (a) => {
      h.db.user_reports = [fresh()];
      h.db.profiles = [author()];
      at(T_MINE);
      await act(a);
      expect(profileNow()?.suspended_at).toBe("2026-11-27T11:00:00.123Z");
      expect(reportNow()?.reviewed_at).toBe(profileNow()?.suspended_at);
      expect(audits()[0]).toMatchObject({ after: { suspendedAt: profileNow()?.suspended_at } });
    },
  );

  it("Ban then Restore of the same report lifts exactly that ban, even after a later status change", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author()];
    at(T_MINE);
    await act("ban");
    expect(profileNow()?.moderation_state).toBe("banned");
    at(T_LATER);
    await setReportStatus({ data: { reportId: ME, status: "escalated", notes: "senior review" } });
    expect((await restore()).summary).toBe("Ban lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("Ban keeps a suspension that was already there (an image-upload suspension), owns none of it, and says the ban state it set is its own", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author({ suspended_at: T_EARLIER, suspended_reason: "Abusive image upload" })];
    const out = await act("ban");
    expect(out.summary).toBe("Account banned (it was already restricted)");
    expect(profileNow()).toMatchObject({
      suspended_at: T_EARLIER,
      suspended_reason: "Abusive image upload",
      moderation_state: "banned",
    });
    // it raised the state to a ban, and records that and the state it replaced (not the suspension, which was there before)
    expect(audits()[0].after).toEqual({
      summary: "Account banned (it was already restricted)",
      reportedUserId: "author",
      moderationState: "banned",
      previousState: "active",
      fresh: false,
      actedAt: new Date(T_LATER).toISOString(),
    });
    const kept = await restore();
    expect(writesTo("profiles").filter((w) => w.set.suspended_at === null)).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
    // the ban state is this report's own: the summary says what to do next, and the report is left as it is
    expect(kept.summary).toBe(left(`Nothing undone. ${keptSentence(keptOwnState("banned"))}`));
    expect(reportNow()?.status).toBe("resolved");
  });

  it("Suspend never lowers a ban, and Warn never lowers a suspension or ban", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [banned(T_EARLIER)];
    expect((await act("suspend")).summary).toBe("Account suspended (it was already restricted)");
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
    expect((await act("warn")).summary).toBe("Warning issued (it was already restricted)");
    expect(profileNow()?.moderation_state).toBe("banned");
  });

  it("fails without resolving the report when a write fails", async () => {
    for (const a of ["ban", "warn"]) {
      h.db.user_reports = [fresh()];
      h.db.profiles = [author()];
      h.db.admin_audit_log = [];
      h.failWrite = (table) => table === "profiles";
      await expect(act(a)).rejects.toThrow("write failed");
      expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null });
      expect(audits()).toEqual([]);
    }
  });

  it("restores stacked bans in either order, refusing the owner while the other stands", async () => {
    // ME banned an account nobody had restricted; OTHER's later Ban found it banned and kept it
    const setUp = async () => {
      h.db = { user_reports: [fresh(), fresh({ id: OTHER })], profiles: [author()] };
      at(T_MINE);
      await act("ban", ME);
      at(T_LATER);
      expect((await act("ban", OTHER)).summary).toBe("Account banned (it was already restricted)");
    };
    const refusal = restoreRefusal([{ ...keptAccount("banned", WHO.otherReport), by: [OTHER] }]);
    await setUp();
    // OTHER first: it owns nothing, so Restore undoes nothing and leaves OTHER as it is; ME is still refused, naming
    // OTHER, and lifts its own ban once OTHER is dismissed
    expect((await restore(OTHER)).summary).toBe(
      left(`Nothing undone. ${accountStays("banned", WHO.already)}`),
    );
    expect(reportNow(OTHER)).toMatchObject({
      status: "resolved",
      reviewed_at: "2026-11-27T12:30:00.456Z",
    });
    await expect(restore(ME)).rejects.toThrow(refusal);
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    expect((await restore(ME)).summary).toBe("Ban lifted.");

    await setUp();
    // ME first: refused while OTHER (not dismissed) claims the ban, changing nothing; it lifts once OTHER is dismissed
    await expect(restore(ME)).rejects.toThrow(refusal);
    expect(profileNow()?.moderation_state).toBe("banned");
    expect(reportNow(ME)?.resolution_notes).toBe("Account banned — abuse");
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    expect((await restore(ME)).summary).toBe("Ban lifted.");
  });
});

describe("Restore and a warning", () => {
  it("clears a warning this report issued, only while the account is still just warned", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    const out = await restore();
    expect(out.summary).toBe("Warning cleared.");
    expect(profileNow()?.moderation_state).toBe("active");
    expect(writesTo("profiles")[0]).toMatchObject({
      set: { moderation_state: "active" },
      filters: [
        ["eq", "id", "author"],
        ["eq", "moderation_state", "warned"],
      ],
    });
  });

  it("keeps a warning this report did not issue, or another report issued too", async () => {
    h.db.user_reports = [report({ resolution_notes: "Game hidden" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    expect((await restore()).summary).toBe(
      left(`Nothing undone. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport))}`),
    );
    h.db.user_reports = [
      report({ resolution_notes: "Warning issued" }),
      other({ status: "escalated", resolution_notes: "Warning issued — spam" }),
    ];
    expect((await restore()).summary).toBe(
      left(
        `Nothing undone. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER]))}`,
      ),
    );
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()?.moderation_state).toBe("warned");
  });

  it("keeps a warning another report's recorded Warn wrote when this report never warned but its typed notes say so (finding: typed notes)", async () => {
    h.db.user_reports = [fresh(), fresh({ id: OTHER })];
    h.db.profiles = [author()];
    // OTHER's Warn writes the warning and records it; OTHER is then dismissed, which leaves the warning
    await act("warn", OTHER);
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    // this report never warned: a moderator resolves it, typing the notes "Warning issued"
    await setReportStatus({ data: { reportId: ME, status: "resolved", notes: "Warning issued" } });
    expect(profileNow()?.moderation_state).toBe("warned");
    const out = await restore();
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.recordedByOther, [OTHER]))}`,
      ),
    );
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(writesTo("profiles").filter((w) => w.set.moderation_state === "active")).toEqual([]);
  });

  it("lifts its own ban back to 'warned' while another report's warning stands", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account banned — abuse" }),
      other({ resolution_notes: "Warning issued" }),
    ];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    expect((await restore()).summary).toBe(
      `Ban lifted. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER]))}`,
    );
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "warned" });
  });

  it("never turns a suspension or ban that lands meanwhile into active", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    h.beforeWrite = (table) => {
      if (table === "profiles") Object.assign(profileNow()!, banned(T_LATER));
    };
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(left("Nothing to undo."));
  });
});

describe.each([
  {
    target: "game",
    table: "hosted_games",
    idCol: "game_id",
    hide: "moderator_hidden_at",
    noun: "Game",
  },
  { target: "reel", table: "highlight_reels", idCol: "reel_id", hide: "hidden_at", noun: "Reel" },
  { target: "post", table: "posts", idCol: "post_id", hide: "hidden_at", noun: "Post" },
] as const)(
  "Remove content and Restore on a $target report",
  ({ target, table, idCol, hide, noun }) => {
    const ID = `${target}-1`;
    const notes = `${noun} hidden`;
    const mine = (over: Row = {}) =>
      report({ subject_type: target, [idCol]: ID, resolution_notes: `${notes} — abuse`, ...over });
    const content = (hiddenAt: string | null, over: Row = {}) => ({
      id: ID,
      title: "Sunday run",
      body: "x",
      user_id: "author",
      hidden_at: hiddenAt,
      ...(target === "game" ? { moderator_hidden_at: hiddenAt, owner_hidden_at: null } : {}),
      ...over,
    });
    const stays = (why: string) => keptSentence({ target, state: "hidden", why });
    const WHY = RESTORE_KEEPS[target];
    const hiddenNow = () => row(table, ID)?.hidden_at;
    /** This report's own Remove content, as its audit entry records the hide it wrote. */
    const ownHide = (hiddenAt = T_MINE) => hidEntry(target, ID, { hiddenAt });
    /** An older action's hide, known only by this report's notes: kept for a superadmin (owner decision 2026-11-29). */
    const olderHide = keptSentence({
      target,
      state: "hidden",
      why: WHY.olderAction,
      ...(target === "reel" ? { next: NO_REEL_SCREEN } : {}),
    });

    it(`writes one timestamp to the ${target}'s hide, the report's reviewed_at and its audit entry`, async () => {
      h.db.user_reports = [fresh({ subject_type: target, [idCol]: ID })];
      h.db[table] = [content(null)];
      at(T_MINE);
      expect((await act("remove_content")).summary).toBe(notes);
      expect(row(table, ID)).toMatchObject({
        hidden_at: "2026-11-27T11:00:00.123Z",
        [hide]: "2026-11-27T11:00:00.123Z",
      });
      expect(reportNow()?.reviewed_at).toBe(hiddenNow());
      expect(audits()[0]).toMatchObject({
        target_type: target,
        target_id: ID,
        after: { hiddenAt: hiddenNow() },
      });
      expect(writesTo(table)[0].filters).toEqual([
        ["eq", "id", ID],
        ["is", hide, null],
      ]);
    });

    it(`leaves a ${target} hide made before it as it is, and Restore keeps it (superadmin at T0, Remove content at T1)`, async () => {
      h.db.user_reports = [fresh({ subject_type: target, [idCol]: ID })];
      h.db[table] = [content(T_EARLIER)];
      expect((await act("remove_content")).summary).toBe(`${noun} already hidden`);
      expect(row(table, ID)?.[hide]).toBe(T_EARLIER);
      expect(audits()[0].after).toEqual({
        summary: `${noun} already hidden`,
        reportedUserId: "author",
      });
      const out = await restore();
      expect(hiddenNow()).toBe(T_EARLIER);
      expect(out.summary).toBe(left(`Nothing undone. ${stays(WHY.already)}`));
    });

    it(`fails without resolving the report when hiding the ${target} fails`, async () => {
      h.db.user_reports = [fresh({ subject_type: target, [idCol]: ID })];
      h.db[table] = [content(null)];
      h.failWrite = (t) => t === table;
      await expect(act("remove_content")).rejects.toThrow("write failed");
      expect(reportNow()?.status).toBe("new");
    });

    it(`unhides the ${target} this report's own Remove content hid, only while its hide is as read`, async () => {
      h.db.user_reports = [mine()];
      h.db[table] = [content(T_MINE)];
      h.db.admin_audit_log = [ownHide()];
      const out = await restore();
      expect(out.summary).toBe(`${noun} unhidden.`);
      expect(hiddenNow()).toBeNull();
      expect(writesTo(table)[0]).toEqual({
        table,
        set: { [hide]: null },
        filters: [
          ["eq", "id", ID],
          ["eq", hide, T_MINE],
        ],
      });
    });

    it(`unhides its own hide after a later action on the report, from its audit entry`, async () => {
      h.db.user_reports = [fresh({ subject_type: target, [idCol]: ID })];
      h.db[table] = [content(null)];
      h.db.profiles = [author()];
      at(T_MINE);
      await act("remove_content");
      at(T_LATER);
      await act("ban");
      expect((await restore()).summary).toBe(`Ban lifted, ${target} unhidden.`);
      expect(hiddenNow()).toBeNull();
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    });

    it(`keeps a ${target} hidden that someone hid later`, async () => {
      h.db.user_reports = [
        mine(),
        other({ subject_type: target, [idCol]: ID, resolution_notes: notes }),
      ];
      h.db[table] = [content(T_LATER)];
      const out = await restore();
      expect(writesTo(table)).toEqual([]);
      expect(hiddenNow()).toBe(T_LATER);
      expect(out.summary).toBe(left(`Nothing undone. ${stays(WHY.changedSince)}`));
    });

    it(`refuses while another report about the ${target} is acted on, then unhides once it is dismissed`, async () => {
      h.db.user_reports = [
        mine(),
        other({ subject_type: target, [idCol]: ID, status: "actioned" }),
      ];
      h.db[table] = [content(T_MINE)];
      h.db.admin_audit_log = [ownHide()];
      await expect(restore()).rejects.toThrow(
        restoreRefusal([{ target, state: "hidden", why: WHY.otherReport, by: [OTHER] }]),
      );
      expect(h.writes).toEqual([]);
      expect(reportNow()).toMatchObject({
        status: "resolved",
        resolution_notes: `${notes} — abuse`,
      });
      await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
      expect((await restore()).summary).toBe(`${noun} unhidden.`);
    });

    it(`is not refused by an open report about the ${target} that chose nothing, or by another kind of report`, async () => {
      h.db.user_reports = [
        mine(),
        other({ subject_type: target, [idCol]: ID, status: "new", resolution_notes: null }),
        ...(target === "post"
          ? []
          : [
              other({
                id: THIRD,
                subject_type: "user",
                [idCol]: ID,
                resolution_notes: "Warning issued",
              }),
            ]),
      ];
      h.db[table] = [content(T_MINE)];
      h.db.admin_audit_log = [ownHide()];
      expect((await restore()).summary).toBe(`${noun} unhidden.`);
    });

    it(`keeps an older action's hide on the ${target}, known only by its notes, for a superadmin, even while another report acted on it (owner decision 2026-11-29)`, async () => {
      // its notes are its Remove content's and the hide is exactly its reviewed_at, but no audit entry records the hide
      h.db.user_reports = [
        mine(),
        other({ subject_type: target, [idCol]: ID, status: "actioned" }),
      ];
      h.db[table] = [content(T_MINE)];
      // the card says so before Restore runs
      const card = await listReports({ data: { status: "all", subjectType: "all" } });
      expect(card.reports.find((r) => r.id === ME)?.restoreKeeps).toEqual([olderHide]);
      const out = await restore();
      // kept, not refused: it changes nothing, and the report is left as it is
      expect(writesTo(table)).toEqual([]);
      expect(hiddenNow()).toBe(T_MINE);
      expect(out.summary).toBe(left(`Nothing undone. ${olderHide}`));
      expect(writesTo("user_reports")).toEqual([]);
      expect(reportNow()).toMatchObject({
        status: "resolved",
        reviewed_at: T_MINE,
        resolution_notes: `${notes} — abuse`,
      });
      expect(restoreAudit()).toMatchObject({
        metadata: {
          restore: {
            lifted: [],
            kept: [{ what: target, state: "hidden", why: WHY.olderAction }],
            reportUpdated: false,
          },
        },
      });
    });

    it(`lifts this report's own recorded ban but keeps an older hide on the ${target}, and leaves the report as it is (owner decision 2026-11-29)`, async () => {
      // its Ban is recorded in its audit entry; its later Remove content is known only by its notes
      h.db.user_reports = [mine()];
      h.db[table] = [content(T_MINE)];
      h.db.profiles = [banned(T_EARLIER)];
      h.db.admin_audit_log = [restrictEntry("user.ban", { at: T_EARLIER })];
      const out = await restore();
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
      expect(hiddenNow()).toBe(T_MINE);
      expect(out.summary).toBe(left(`Ban lifted. ${olderHide}`));
      expect(writesTo("user_reports")).toEqual([]);
      expect(reportNow()).toMatchObject({
        status: "resolved",
        resolution_notes: `${notes} — abuse`,
      });
    });

    it(`unhides this report's own recorded hide on the ${target} but keeps an older ban, and leaves the report as it is (owner decision 2026-11-29)`, async () => {
      // its Remove content is recorded in its audit entry; its later Ban is known only by its notes
      h.db.user_reports = [mine({ resolution_notes: "Account banned — abuse" })];
      h.db[table] = [content(T_EARLIER)];
      h.db.profiles = [banned(T_MINE)];
      h.db.admin_audit_log = [ownHide(T_EARLIER)];
      const out = await restore();
      expect(hiddenNow()).toBeNull();
      expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "banned" });
      expect(out.summary).toBe(left(`${noun} unhidden. ${olderAccountStays("banned")}`));
      expect(writesTo("user_reports")).toEqual([]);
      expect(reportNow()).toMatchObject({
        status: "resolved",
        resolution_notes: "Account banned — abuse",
      });
    });

    it(`keeps a ${target} hidden that this report's notes do not say it hid, even at the same instant`, async () => {
      for (const n of [null, "Warning issued — abuse", `${noun} unhidden. — x`]) {
        h.db.user_reports = [mine({ resolution_notes: n })];
        h.db[table] = [content(T_MINE)];
        h.writes = [];
        const out = await restore();
        expect(writesTo(table)).toEqual([]);
        expect(out.summary).toBe(left(`Nothing undone. ${stays(WHY.notThisReport)}`));
      }
    });

    it(`keeps the ${target} hidden once this report's reviewed_at changed after a Remove content it did not record`, async () => {
      h.db.user_reports = [mine({ status: "investigating", reviewed_at: T_LATER })];
      h.db[table] = [content(T_MINE)];
      const out = await restore();
      expect(hiddenNow()).toBe(T_MINE);
      expect(out.summary).toBe(left(`Nothing undone. ${stays(WHY.changedSince)}`));
    });

    it(`keeps a superadmin's later hide on the ${target}`, async () => {
      h.db.user_reports = [mine()];
      h.db[table] = [content(T_LATER)];
      expect((await restore()).summary).toBe(left(`Nothing undone. ${stays(WHY.changedSince)}`));
      expect(writesTo(table)).toEqual([]);
    });

    it(`keeps a hide on the ${target} made between its read and its write`, async () => {
      h.db.user_reports = [mine()];
      h.db[table] = [content(T_MINE)];
      h.db.admin_audit_log = [ownHide()];
      h.beforeWrite = (t) => {
        if (t === table) Object.assign(row(table, ID)!, { hidden_at: T_LATER, [hide]: T_LATER });
      };
      const out = await restore();
      expect(hiddenNow()).toBe(T_LATER);
      expect(out.summary).toBe(left(`Nothing undone. ${stays(WHY.changedSince)}`));
    });

    it(`writes nothing to a ${target} that is not hidden`, async () => {
      h.db.user_reports = [mine()];
      h.db[table] = [content(null)];
      expect((await restore()).summary).toBe(left("Nothing to undo."));
      expect(writesTo(table)).toEqual([]);
    });
  },
);

describe.each([
  { target: "game", table: "hosted_games", idCol: "game_id", noun: "Game" },
  { target: "reel", table: "highlight_reels", idCol: "reel_id", noun: "Reel" },
] as const)("another $target report filed under another user", ({ target, table, idCol, noun }) => {
  // a game or reel report names the user the reporter chose, so another report's Remove content may sit under another
  const setUp = () => {
    h.db.user_reports = [
      report({ subject_type: target, [idCol]: "c-1", resolution_notes: `${noun} hidden — abuse` }),
      other({
        subject_type: target,
        [idCol]: "c-1",
        reported_id: "someone-else",
        status: "escalated",
        resolution_notes: "senior review",
      }),
    ];
    h.db[table] = [
      { id: "c-1", title: "x", hidden_at: T_MINE, moderator_hidden_at: T_MINE, user_id: "author" },
    ];
    h.db.admin_audit_log = [
      // this report's own Remove content, as its audit entry records the hide
      hidEntry(target, "c-1"),
      {
        action: "content.remove",
        target_type: target,
        target_id: "c-1",
        before: { reportId: OTHER },
        after: { summary: `${noun} already hidden`, reportedUserId: "someone-else" },
        created_at: T_LATER,
      },
    ];
  };

  it("refuses Restore while that report chose Remove content, by its audit entry on the content", async () => {
    setUp();
    await expect(restore()).rejects.toThrow(RESTORE_REFUSED_PREFIX);
    expect(h.writes).toEqual([]);
  });

  it("says so on the card, also when that report is not on the page", async () => {
    setUp();
    // the Resolved queue lists this report only: the other one's entry is found by the content, not its user
    const out = await listReports({ data: { status: "resolved", subjectType: "all" } });
    expect(out.reports.map((r) => r.id)).toEqual([ME]);
    expect(out.reports.find((r) => r.id === ME)?.restoreKeeps).toEqual([
      expect.stringMatching(
        new RegExp(`^Restore changes nothing while another report about this ${target}`),
      ),
    ]);
  });
});

describe("a game the host hid too, and a reel the guardian made private", () => {
  it("hides a game only its host hid, and Restore lifts only the moderators' hide", async () => {
    h.db.user_reports = [fresh({ subject_type: "game", game_id: "g-1" })];
    h.db.hosted_games = [
      {
        id: "g-1",
        title: "Run",
        hidden_at: T_EARLIER,
        moderator_hidden_at: null,
        owner_hidden_at: T_EARLIER,
      },
    ];
    expect((await act("remove_content")).summary).toBe("Game hidden");
    const out = await restore();
    expect(row("hosted_games", "g-1")).toMatchObject({
      moderator_hidden_at: null,
      hidden_at: T_EARLIER,
    });
    // the game stays hidden by its host: only the moderators' hide was lifted, and the summary says just that
    expect(out.summary).toBe(
      `Moderators' hide on the game lifted. ${keptSentence({ target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false })}`,
    );
  });

  it("keeps a reel this report hid while the owner's guardian has made their media private", async () => {
    h.db.user_reports = [
      report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden" }),
    ];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private" }];
    h.db.admin_audit_log = [hidEntry("reel", "r-1")];
    const out = await restore();
    expect(writesTo("highlight_reels")).toEqual([]);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "reel", state: "hidden", why: GUARDIAN_MADE_MEDIA_PRIVATE, screen: false })}`,
      ),
    );
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "team" }];
    // a reel whose owner cannot be told stays hidden too (fail closed)
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: null }];
    h.db.user_reports = [
      report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden" }),
    ];
    expect((await restore()).summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "reel", state: "hidden", why: GUARDIAN_MADE_MEDIA_PRIVATE, screen: false })}`,
      ),
    );
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.user_reports = [
      report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden" }),
    ];
    expect((await restore()).summary).toBe("Reel unhidden.");
  });
});

describe("Remove content and Restore on a message report", () => {
  it("removes the message, and fails without resolving the report when that write fails", async () => {
    h.db.user_reports = [fresh({ subject_type: "message", message_id: "m-1" })];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: null, conversation_id: "c-1" }];
    h.failWrite = (table) => table === "messages";
    await expect(act("remove_content")).rejects.toThrow("write failed");
    expect(reportNow()?.status).toBe("new");
    h.failWrite = null;
    at(T_MINE);
    expect((await act("remove_content")).summary).toBe("Message removed");
    expect(row("messages", "m-1")?.deleted_at).toBe("2026-11-27T11:00:00.123Z");
  });

  it("never brings a removed message back, and says so", async () => {
    h.db.user_reports = [
      report({
        subject_type: "message",
        message_id: "m-1",
        resolution_notes: "Message removed — abuse",
      }),
    ];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: T_MINE, conversation_id: "c-1" }];
    const out = await restore();
    expect(writesTo("messages")).toEqual([]);
    expect(row("messages", "m-1")?.deleted_at).toBe(T_MINE);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED })}`,
      ),
    );
  });
});

describe("Restore when it cannot read (fail closed)", () => {
  const READS = [
    "profiles",
    "user_reports",
    "admin_audit_log",
    "hosted_games",
    "highlight_reels",
    "messages",
    "child_controls",
    "parental_consents",
  ];
  for (const failing of READS) {
    it(`changes nothing, keeps the report as it was, and says so when reading ${failing} fails`, async () => {
      // this report's own ban and its own hides on a game and a reel: Restore would undo them all
      const r = report({
        subject_type: "game",
        game_id: "g-1",
        reel_id: "r-1",
        message_id: "m-1",
        resolution_notes: "Account banned — abuse",
      });
      h.db.user_reports = [r];
      h.db.profiles = [banned(T_MINE)];
      h.db.hosted_games = [{ id: "g-1", hidden_at: T_MINE, moderator_hidden_at: T_MINE }];
      h.db.highlight_reels = [{ id: "r-1", hidden_at: T_MINE, user_id: "author" }];
      h.db.messages = [{ id: "m-1", deleted_at: null }];
      const before = structuredClone(h.db);
      const unchanged = () => {
        for (const t of Object.keys(before)) expect(h.db[t]).toEqual(before[t]);
      };
      let reportRead = false;
      h.failRead = (table) => {
        // the report itself is read first; every read after it may fail
        if (table === "user_reports" && !reportRead) return !(reportRead = true);
        return table === failing;
      };
      await expect(restore()).rejects.toThrow(RESTORE_READ_FAILED);
      expect(h.writes).toEqual([]);
      expect(audits()).toEqual([]);
      unchanged();
    });
  }
});

describe("Restore while the report changes", () => {
  it("keeps the report's status and notes when another moderator acted on it meanwhile", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    h.beforeWrite = (table) => {
      if (table === "user_reports")
        Object.assign(reportNow()!, { reviewed_at: T_LATER, resolution_notes: "Warning issued" });
    };
    const out = await restore();
    expect(out.summary).toBe(`Ban lifted. ${RESTORE_REPORT_CHANGED}`);
    expect(reportNow()).toMatchObject({ status: "resolved", resolution_notes: "Warning issued" });
    expect(restoreAudit()).toMatchObject({ metadata: { restore: { reportUpdated: false } } });
  });
});

describe("listReports: what the card says before Restore", () => {
  const id = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`;

  it("gives every report what Restore would keep or refuse, from the same rule", async () => {
    h.db.user_reports = [
      // this report's own ban: nothing kept
      report({ id: id(1), resolution_notes: "Account banned — abuse", reported_id: "a1" }),
      // a superadmin's later suspension
      report({ id: id(2), resolution_notes: "Account suspended", reported_id: "a2" }),
      // a game hidden only by its host, and an account another report banned: nothing of this report's
      report({
        id: id(3),
        subject_type: "game",
        game_id: "g-1",
        resolution_notes: null,
        reported_id: "a3",
      }),
      other({ id: id(4), resolution_notes: "Account banned — spam", reported_id: "a3" }),
      // a reel hidden again later
      report({
        id: id(5),
        subject_type: "reel",
        reel_id: "r-1",
        resolution_notes: "Reel hidden",
        reported_id: "a4",
      }),
      // a removed message
      report({ id: id(6), subject_type: "message", message_id: "m-1", reported_id: "a4" }),
      // this report's own hide on a game, with another report about it acted on: Restore would be refused
      report({
        id: id(7),
        subject_type: "game",
        game_id: "g-2",
        resolution_notes: "Game hidden",
        reported_id: "a5",
      }),
      other({ id: id(8), subject_type: "game", game_id: "g-2", reported_id: "a5" }),
      // this report's own hide on a reel whose owner's guardian made their media private
      report({
        id: id(9),
        subject_type: "reel",
        reel_id: "r-2",
        resolution_notes: "Reel hidden",
        reported_id: "a6",
      }),
    ];
    h.db.profiles = [
      author({ id: "a1", suspended_at: T_MINE, moderation_state: "banned" }),
      author({ id: "a2", suspended_at: T_LATER, moderation_state: "suspended" }),
      author({ id: "a3", suspended_at: T_LATER, moderation_state: "banned" }),
      author({ id: "a4", moderation_state: "warned" }),
      author({ id: "a5" }),
      author({ id: "a6" }),
    ];
    h.db.hosted_games = [
      {
        id: "g-1",
        title: "Sunday run",
        hidden_at: T_EARLIER,
        moderator_hidden_at: null,
        owner_hidden_at: T_EARLIER,
      },
      {
        id: "g-2",
        title: "Friday run",
        hidden_at: T_MINE,
        moderator_hidden_at: T_MINE,
        owner_hidden_at: null,
      },
    ];
    h.db.highlight_reels = [
      { id: "r-1", title: "Clip", hidden_at: T_LATER, user_id: "a4" },
      { id: "r-2", title: "Clip 2", hidden_at: T_MINE, user_id: "kid" },
    ];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private" }];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: T_MINE, conversation_id: "c-1" }];
    // the actions of reports 1, 7 and 9, as their audit entries record them
    h.db.admin_audit_log = [
      restrictEntry("user.ban", { reportId: id(1), reportedUserId: "a1" }),
      hidEntry("game", "g-2", { reportId: id(7), reportedUserId: "a5" }),
      hidEntry("reel", "r-2", { reportId: id(9), reportedUserId: "a6" }),
    ];

    const out = await listReports({ data: { status: "all", subjectType: "all" } });
    const keeps = Object.fromEntries(out.reports.map((r) => [r.id, r.restoreKeeps]));
    const warningStays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport));
    expect(keeps).toEqual({
      [id(1)]: [],
      [id(2)]: [accountStays("suspended", WHO.changedSince)],
      [id(3)]: [accountStays("banned", WHO.notThisReport)],
      // the other report's own ban, known only by its notes (an older action): Restore on that report keeps it for a
      // superadmin, and its card says so (owner decision 2026-11-29)
      [id(4)]: [olderAccountStays("banned")],
      [id(5)]: [
        warningStays,
        keptSentence({ target: "reel", state: "hidden", why: RESTORE_KEEPS.reel.changedSince }),
      ],
      [id(6)]: [
        warningStays,
        keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED }),
      ],
      [id(7)]: [
        "Restore changes nothing while another report about this game was acted on (report 88888888): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.",
      ],
      [id(8)]: [
        keptSentence({ target: "game", state: "hidden", why: RESTORE_KEEPS.game.notThisReport }),
      ],
      [id(9)]: [
        keptSentence({
          target: "reel",
          state: "hidden",
          why: GUARDIAN_MADE_MEDIA_PRIVATE,
          screen: false,
        }),
      ],
    });
  });

  it("knows a report's own hide and ban from its audit entries after a second action", async () => {
    h.db.user_reports = [fresh({ subject_type: "game", game_id: "g-1" })];
    h.db.hosted_games = [{ id: "g-1", title: "Run", hidden_at: null, moderator_hidden_at: null }];
    h.db.profiles = [author()];
    at(T_MINE);
    await act("remove_content");
    await act("ban");
    at(T_LATER);
    await act("warn");
    const out = await listReports({ data: { status: "all", subjectType: "all" } });
    expect(out.reports[0].restoreKeeps).toEqual([]);
  });

  it("says it could not check when a read it needs failed, wherever Restore would touch anything", async () => {
    for (const failing of ["admin_audit_log", "child_controls", "profiles"]) {
      h.db.user_reports = [
        report({
          id: id(1),
          subject_type: "reel",
          reel_id: "r-1",
          resolution_notes: "Reel hidden",
        }),
        report({ id: id(2), resolution_notes: null, reported_id: "a2" }),
      ];
      h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "author" }];
      h.db.profiles = [author(), author({ id: "a2" })];
      h.failRead = (table) => table === failing;
      const out = await listReports({ data: { status: "all", subjectType: "all" } });
      expect(out.reports.map((r) => r.restoreKeeps)).toEqual([
        [RESTORE_CHECK_FAILED],
        failing === "child_controls" ? [] : failing === "profiles" ? [RESTORE_CHECK_FAILED] : [],
      ]);
    }
  });
});

describe("the audit entry", () => {
  it("records what Restore lifted and what it kept, unredacted", async () => {
    const { sanitizeAuditValue } =
      await vi.importActual<typeof import("@/lib/audit-log.server")>("@/lib/audit-log.server");
    h.db.user_reports = [
      report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden — abuse" }),
    ];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "author" }];
    h.db.profiles = [author({ moderation_state: "warned", suspended_at: T_LATER })];
    h.db.admin_audit_log = [hidEntry("reel", "r-1")];
    await restore();
    const meta = restoreAudit().metadata;
    expect(meta).toEqual({
      restore: {
        lifted: [{ what: "reel", hidden_at: T_MINE }],
        kept: [
          { what: "account", state: "suspended", why: WHO.notThisReport },
          { what: "warning", state: "warned", why: RESTORE_KEEPS_WARNING.notThisReport },
        ],
        reportUpdated: true,
      },
    });
    expect(sanitizeAuditValue(meta)).toEqual(meta);
  });
});

describe("an action whose write resolving the report fails (owner list, PR #491)", () => {
  const AUDIT: Record<string, string> = {
    warn: "user.warn",
    suspend: "user.suspend",
    ban: "user.ban",
    remove_content: "content.remove",
  };
  const CONTENT: Record<string, { idCol: string; table: string; id: string }> = {
    game: { idCol: "game_id", table: "hosted_games", id: "g-1" },
    reel: { idCol: "reel_id", table: "highlight_reels", id: "r-1" },
    post: { idCol: "post_id", table: "posts", id: "p-1" },
    message: { idCol: "message_id", table: "messages", id: "m-1" },
  };
  const seed = (type: string) => {
    const c = CONTENT[type];
    h.db.user_reports = [fresh({ subject_type: type, ...(c ? { [c.idCol]: c.id } : {}) })];
    h.db.profiles = [author()];
    h.db.hosted_games = [
      {
        id: "g-1",
        title: "Run",
        hidden_at: null,
        moderator_hidden_at: null,
        owner_hidden_at: null,
      },
    ];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: null, user_id: "author" }];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: null }];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: null, conversation_id: "c-1" }];
  };
  const NOW = "2026-11-27T11:00:00.123Z";
  const undone: Record<string, string> = {
    warn: "Warning cleared.",
    suspend: "Suspension lifted.",
    ban: "Ban lifted.",
  };

  for (const type of ["user", "game", "reel", "post", "message"]) {
    const actions = ["warn", "suspend", "ban", ...(type === "user" ? [] : ["remove_content"])];
    for (const action of actions) {
      it(`${action} on a ${type} report fails visibly and leaves the report as it was; its entry records what it wrote, which Restore undoes`, async () => {
        seed(type);
        at(T_MINE);
        h.failWrite = (table) => table === "user_reports";
        await expect(act(action)).rejects.toThrow(ACTION_NOT_RESOLVED);
        h.failWrite = null;
        // not resolved: status, notes and reviewed_at as they were, and no check again (one write to the report)
        expect(reportNow()).toMatchObject({
          status: "new",
          reviewed_at: null,
          resolution_notes: null,
        });
        expect(writesTo("user_reports")).toHaveLength(1);
        // what it wrote stays in place, and its one audit entry records it, and that the report was not resolved
        expect(audits()).toHaveLength(1);
        expect(audits()[0]).toMatchObject({
          action: AUDIT[action],
          before: { reportId: ME },
          after: { reportedUserId: "author" },
          metadata: { reportResolved: false },
        });
        const after = audits()[0].after as Row;
        const c = CONTENT[type];
        if (action === "warn") {
          expect(profileNow()?.moderation_state).toBe("warned");
          expect(after).toMatchObject({ summary: "Warning issued", moderationState: "warned" });
        } else if (action === "suspend" || action === "ban") {
          expect(profileNow()).toMatchObject({
            suspended_at: NOW,
            moderation_state: action === "ban" ? "banned" : "suspended",
          });
          expect(after).toMatchObject({ suspendedAt: NOW, fresh: true });
        } else if (type === "message") {
          expect(row("messages", "m-1")?.deleted_at).toBe(NOW);
          expect(after).toMatchObject({ summary: "Message removed" });
        } else {
          expect(row(c.table, c.id)?.hidden_at).toBe(NOW);
          expect(after).toMatchObject({ hiddenAt: NOW });
        }
        // the report owns it by that entry, so Restore undoes it (a removed message stays removed)
        at(T_LATER);
        const out = await restore();
        if (action === "remove_content" && type === "message") {
          expect(out.summary).toBe(
            left(
              `Nothing undone. ${keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED })}`,
            ),
          );
        } else if (action === "remove_content") {
          expect(out.summary).toBe(`${type.charAt(0).toUpperCase()}${type.slice(1)} unhidden.`);
          expect(row(c.table, c.id)?.hidden_at).toBeNull();
        } else {
          expect(out.summary).toBe(undone[action]);
          expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
        }
      });
    }
  }

  it("fails, saying the report changed while it ran, when the write resolving the report matches no row (the report is gone)", async () => {
    seed("user");
    at(T_MINE);
    h.beforeWrite = (table) => {
      if (table === "user_reports") h.db.user_reports.splice(0);
    };
    // not "the report was left as it was": there is no report left
    await expect(act("ban")).rejects.toThrow(ACTION_REPORT_CHANGED);
    expect(profileNow()).toMatchObject({ suspended_at: NOW, moderation_state: "banned" });
    expect(audits()).toEqual([
      expect.objectContaining({
        action: "user.ban",
        after: expect.objectContaining({ suspendedAt: NOW }),
        metadata: { reportResolved: false },
      }),
    ]);
  });

  it("fails the same way, in its own words, when the write resolving the report throws", async () => {
    seed("post");
    at(T_MINE);
    h.beforeWrite = (table) => {
      if (table === "user_reports") throw new Error("fetch failed");
    };
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    h.beforeWrite = null;
    expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null });
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(audits()).toEqual([
      expect.objectContaining({
        action: "content.remove",
        after: expect.objectContaining({ hiddenAt: NOW }),
        metadata: { reportResolved: false },
      }),
    ]);
  });

  it("keeps the report resolved, records that the check failed, and says the notes were not updated when rewriting its notes after the check fails", async () => {
    // Remove content finds the post hidden; another report's Restore unhides it before the check, which hides it
    // again, so this report's notes are rewritten to "Post hidden", and that write fails
    seed("post");
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    let reportWrites = 0;
    h.beforeWrite = (table) => {
      if (table === "user_reports" && ++reportWrites === 1) row("posts", "p-1")!.hidden_at = null;
    };
    h.failWrite = (table) => table === "user_reports" && reportWrites === 2;
    at(T_MINE);
    const out = await act("remove_content");
    expect(out.summary).toBe(`Post hidden. ${ACTION_NOTES_NOT_UPDATED}`);
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Post already hidden — abuse",
    });
    expect(audits()).toEqual([
      expect.objectContaining({
        after: expect.objectContaining({ summary: "Post hidden", hiddenAt: NOW }),
        metadata: { recheckFailed: true },
      }),
    ]);
  });
});
