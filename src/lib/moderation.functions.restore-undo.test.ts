import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Restore never costs a report its own undo, and never undoes what another report acted on while it ran (open part-B
 * findings, 2026-11-28): a Restore that undid nothing, or keeps this report's own change for now, leaves the report as
 * it is; a reel whose owner's guardian holds it (media private, or parental consent not approved) stays hidden; the
 * reason after a second action comes from this report's own audit entries; Restore reads again after it writes and puts
 * back what another report now keeps, and an action that found the change in place checks again once its report is
 * resolved. These run the queue's server functions against the in-memory database in moderation-restore-test-db.ts,
 * like moderation.functions.restore.test.ts.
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
  CONSENT_NOT_APPROVED,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  NO_REEL_SCREEN,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  RESTORE_PUT_BACK_FAILED,
  RESTORE_RECHECK_FAILED,
  keptAccount,
  keptSentence,
  keptWarning,
} from "@/lib/moderation-restore";
import {
  ME,
  OTHER,
  T_EARLIER,
  T_LATER,
  T_MINE,
  at,
  audits,
  author,
  banned,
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
/** A Restore that undid nothing, or keeps this report's own change for now, leaves the report as it is, and says so. */
const left = (summary: string) => `${summary} ${RESTORE_LEFT_AS_IS}`;
const WHO = RESTORE_KEEPS.account;

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe("a Restore that undoes nothing keeps this report's own undo (finding: no-op Restore)", () => {
  const reelReport = (over: Row = {}) =>
    report({
      subject_type: "reel",
      reel_id: "r-1",
      resolution_notes: "Reel hidden — abuse",
      ...over,
    });
  const reelStays = (why: string) =>
    keptSentence({ target: "reel", state: "hidden", why, screen: false });

  it("leaves the report as it is while the guardian holds its reel, and undoes its own recorded hide once the hold ends", async () => {
    h.db.user_reports = [reelReport()];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private" }];
    h.db.admin_audit_log = [hidEntry("reel", "r-1")];
    const held = await restore();
    expect(held.summary).toBe(left(`Nothing undone. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`));
    expect(reportNow()).toMatchObject({
      status: "resolved",
      reviewed_at: T_MINE,
      resolution_notes: "Reel hidden — abuse",
    });
    expect(writesTo("user_reports")).toEqual([]);
    // the guardian makes the media visible again: Restore can still undo this report's own hide
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "team" }];
    expect((await restore()).summary).toBe("Reel unhidden.");
    expect(row("highlight_reels", "r-1")?.hidden_at).toBeNull();
    expect(reportNow()?.status).toBe("dismissed");
  });

  it("keeps a reel acted on before hides were recorded hidden for good, held or not, and leaves the report as it is (owner decision 2026-11-29)", async () => {
    // owned by its notes and reviewed_at only (no audit entry): Restore never undoes it, and says no screen does
    const older = keptSentence({
      target: "reel",
      state: "hidden",
      why: RESTORE_KEEPS.reel.olderAction,
      next: NO_REEL_SCREEN,
    });
    h.db.user_reports = [reelReport()];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private" }];
    expect((await restore()).summary).toBe(left(`Nothing undone. ${older}`));
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "team" }];
    expect((await restore()).summary).toBe(left(`Nothing undone. ${older}`));
    expect(row("highlight_reels", "r-1")?.hidden_at).toBe(T_MINE);
    expect(writesTo("highlight_reels")).toEqual([]);
    expect(writesTo("user_reports")).toEqual([]);
    expect(reportNow()).toMatchObject({ status: "resolved", reviewed_at: T_MINE });
  });

  it("keeps the report as it is when it undid one change and holds another of its own", async () => {
    // its own warning (by its audit entry) is cleared; its own hide is held by the guardian
    h.db.user_reports = [reelReport()];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private" }];
    h.db.profiles = [author({ moderation_state: "warned" })];
    h.db.admin_audit_log = [
      {
        action: "user.warn",
        target_type: "reel",
        target_id: "r-1",
        before: { reportId: ME },
        after: { summary: "Warning issued", reportedUserId: "author" },
        created_at: T_EARLIER,
      },
      hidEntry("reel", "r-1"),
    ];
    const out = await restore();
    expect(out.summary).toBe(left(`Warning cleared. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`));
    expect(profileNow()?.moderation_state).toBe("active");
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Reel hidden — abuse",
    });
  });

  it("names the other report on a refusal, keeps everything as it is, and undoes once that report is dismissed", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account banned — abuse" }),
      other({ resolution_notes: "Account banned (it was already restricted) — x" }),
    ];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    await expect(restore()).rejects.toThrow("(report 22222222)");
    expect(h.writes).toEqual([]);
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    expect((await restore()).summary).toBe("Ban lifted.");
  });
});

describe("a reel whose owner's parental consent is not approved (finding: guardian hides on reels)", () => {
  const reelReport = () =>
    report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden — abuse" });
  const stays = keptSentence({
    target: "reel",
    state: "hidden",
    why: CONSENT_NOT_APPROVED,
    screen: false,
  });

  it("keeps a reel this report hid while its owner's consent is revoked, even with no child_controls row", async () => {
    // revoke_parental_consent hides reels with COALESCE(hidden_at, now()) and sets media private only on an existing row
    for (const status of ["revoked", "pending", "expired", "required"]) {
      h.db.user_reports = [reelReport()];
      h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
      h.db.parental_consents = [{ child_user_id: "kid", status }];
      h.db.admin_audit_log ??= [hidEntry("reel", "r-1")];
      h.writes = [];
      const out = await restore();
      expect(writesTo("highlight_reels")).toEqual([]);
      expect(out.summary).toBe(left(`Nothing undone. ${stays}`));
    }
    h.db.parental_consents = [{ child_user_id: "kid", status: "approved" }];
    expect((await restore()).summary).toBe("Reel unhidden.");
  });

  it("says so on the card, and that it could not check when the consent read fails", async () => {
    h.db.user_reports = [reelReport()];
    h.db.profiles = [author()];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "kid" }];
    h.db.parental_consents = [{ child_user_id: "kid", status: "revoked" }];
    h.db.admin_audit_log = [hidEntry("reel", "r-1")];
    const list = async () =>
      (await listReports({ data: { status: "all", subjectType: "all" } })).reports[0].restoreKeeps;
    expect(await list()).toEqual([stays]);
    h.failRead = (table) => table === "parental_consents";
    expect(await list()).toEqual([RESTORE_CHECK_FAILED]);
  });
});

describe("the reason Restore gives after a second action (finding: second action)", () => {
  it("says the hide changed since, not that this report did not hide it, for a report acted on before hides were recorded", async () => {
    // Remove content (recorded without its hide), then Warn: the notes are the warning's now
    h.db.user_reports = [
      report({
        subject_type: "post",
        post_id: "post-1",
        resolution_notes: "Warning issued — abuse",
        reviewed_at: T_LATER,
      }),
    ];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    h.db.admin_audit_log = [
      {
        action: "content.remove",
        target_type: "post",
        target_id: "post-1",
        before: { reportId: ME },
        after: { summary: "Post hidden", reportedUserId: "author" },
        created_at: T_MINE,
      },
    ];
    const out = await restore();
    expect(writesTo("posts")).toEqual([]);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "post", state: "hidden", why: RESTORE_KEEPS.post.changedSince })}`,
      ),
    );
  });

  it("says it was already hidden, or already restricted, when its own action found it so and a later one replaced its notes", async () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "post-1" })];
    h.db.posts = [{ id: "post-1", hidden_at: T_EARLIER }];
    h.db.profiles = [banned(T_EARLIER)];
    await act("remove_content");
    await act("ban");
    await act("warn");
    const out = await restore();
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${accountStays("banned", WHO.already)} ${keptSentence({ target: "post", state: "hidden", why: RESTORE_KEEPS.post.already })}`,
      ),
    );
  });
});

describe("another report acted on while Restore ran (finding: races between moderators)", () => {
  const postReport = (over: Row = {}) =>
    report({
      subject_type: "post",
      post_id: "post-1",
      resolution_notes: "Post hidden — abuse",
      ...over,
    });
  const once = (table: string, fn: () => void) => {
    let done = false;
    h.beforeWrite = (t) => {
      if (t === table && !done) {
        done = true;
        fn();
      }
    };
  };

  it("puts back a hide it undid when another report about the post was resolved before it read again", async () => {
    h.db.user_reports = [
      postReport(),
      other({ subject_type: "post", post_id: "post-1", status: "new", reviewed_at: null }),
    ];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    h.db.admin_audit_log = [hidEntry("post", "post-1")];
    // between Restore's first read and its unhide, another moderator resolves the other report (status only)
    once("posts", () =>
      Object.assign(reportNow(OTHER)!, { status: "resolved", reviewed_at: T_LATER }),
    );
    const out = await restore();
    expect(row("posts", "post-1")?.hidden_at).toBe(T_MINE);
    expect(writesTo("posts").map((w) => w.filters)).toEqual([
      [
        ["eq", "id", "post-1"],
        ["eq", "hidden_at", T_MINE],
      ],
      // the put-back: only while the post is still as Restore left it
      [
        ["eq", "id", "post-1"],
        ["is", "hidden_at", null],
      ],
    ]);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport, by: [OTHER] })}`,
      ),
    );
    // this report still owns its hide, so it is left as it is and can undo it once that report is dismissed
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Post hidden — abuse",
    });
    expect(restoreAudit()).toMatchObject({
      metadata: {
        restore: {
          lifted: [],
          putBack: [{ what: "post", put: "change", by: [OTHER], putBack: true, failed: false }],
          reportUpdated: false,
        },
      },
    });
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    expect((await restore()).summary).toBe("Post unhidden.");
  });

  it("puts back a ban it lifted when another report chose Ban while it ran", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    once("profiles", () =>
      h.db.user_reports.push(
        other({ resolution_notes: "Account banned (it was already restricted)" }),
      ),
    );
    const out = await restore();
    expect(profileNow()).toMatchObject({
      suspended_at: T_MINE,
      suspended_reason: "Moderation action: ban",
      moderation_state: "banned",
    });
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ ...keptAccount("banned", WHO.otherReport), by: [OTHER] })}`,
      ),
    );
    // no audit entry on the user for a lift that was put back
    expect(audits().filter((a) => a.action === "user.restore")).toHaveLength(1);
  });

  it("goes back to 'warned' when another report warned the account while it lifted the ban", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    once("profiles", () => h.db.user_reports.push(other({ resolution_notes: "Warning issued" })));
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "warned" });
    expect(out.summary).toBe(
      `Ban lifted. ${keptSentence({ ...keptWarning(RESTORE_KEEPS_WARNING.otherReport), by: [OTHER] })}`,
    );
    expect(reportNow()?.status).toBe("dismissed");
    expect(restoreAudit()).toMatchObject({
      metadata: { restore: { lifted: [{ what: "account", moderation_state_after: "warned" }] } },
    });
  });

  it("puts back a warning it cleared when another report warned too while it ran", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    once("profiles", () => h.db.user_reports.push(other({ resolution_notes: "Warning issued" })));
    const out = await restore();
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ ...keptWarning(RESTORE_KEEPS_WARNING.otherReport), by: [OTHER] })}`,
      ),
    );
  });

  it("puts back everything it undid when it cannot read again, and leaves the report as it is", async () => {
    h.db.user_reports = [postReport({ resolution_notes: "Account banned — abuse" })];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [
      {
        action: "content.remove",
        target_type: "post",
        target_id: "post-1",
        before: { reportId: ME },
        after: { summary: "Post hidden", reportedUserId: "author", hiddenAt: T_MINE },
        created_at: T_MINE,
      },
      restrictEntry("user.ban"),
    ];
    once("profiles", () => (h.failRead = (t) => t === "admin_audit_log"));
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "banned" });
    expect(row("posts", "post-1")?.hidden_at).toBe(T_MINE);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ ...keptAccount("banned", RESTORE_RECHECK_FAILED), screen: false })} ${keptSentence({ target: "post", state: "hidden", why: RESTORE_RECHECK_FAILED, screen: false })}`,
      ),
    );
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Account banned — abuse",
    });
  });

  it("says so when putting back fails, and leaves the report as it is", async () => {
    h.db.user_reports = [
      postReport(),
      other({ subject_type: "post", post_id: "post-1", status: "new", reviewed_at: null }),
    ];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    h.db.admin_audit_log = [hidEntry("post", "post-1")];
    let writes = 0;
    h.beforeWrite = (t) => {
      if (t === "posts" && ++writes === 1) Object.assign(reportNow(OTHER)!, { status: "resolved" });
    };
    h.failWrite = (t) => t === "posts" && writes === 2;
    const out = await restore();
    expect(out.summary).toBe(`Post unhidden. ${RESTORE_PUT_BACK_FAILED}`);
    expect(reportNow()?.status).toBe("resolved");
    expect(restoreAudit()).toMatchObject({
      metadata: { restore: { putBack: [{ what: "post", putBack: false, failed: true }] } },
    });
  });

  it("never overwrites a hide made after its unhide when it puts the hide back, and leaves the report as it is", async () => {
    h.db.user_reports = [
      postReport(),
      other({ subject_type: "post", post_id: "post-1", status: "new", reviewed_at: null }),
    ];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    h.db.admin_audit_log = [hidEntry("post", "post-1")];
    let writes = 0;
    h.beforeWrite = (t) => {
      if (t !== "posts") return;
      writes += 1;
      // the other report is resolved before Restore reads again; a superadmin hides the post before the put-back
      if (writes === 1) Object.assign(reportNow(OTHER)!, { status: "resolved" });
      if (writes === 2) Object.assign(row("posts", "post-1")!, { hidden_at: T_LATER });
    };
    const out = await restore();
    expect(row("posts", "post-1")?.hidden_at).toBe(T_LATER);
    // hidden again by then: Restore says it stays hidden and names the report that keeps it, not that it unhid it
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport, by: [OTHER] })}`,
      ),
    );
    expect(restoreAudit().after).toMatchObject({ undid: [] });
    // Restore tried to put a change back: the report stays as it is (fail closed)
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Post hidden — abuse",
    });
    expect(restoreAudit()).toMatchObject({
      metadata: { restore: { putBack: [{ what: "post", putBack: false, failed: false }] } },
    });
  });

  it("never overwrites a suspension made after its lift when it puts the ban back", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.db.admin_audit_log = [restrictEntry("user.ban")];
    let writes = 0;
    h.beforeWrite = (t) => {
      if (t !== "profiles") return;
      writes += 1;
      if (writes === 1) {
        h.db.user_reports.push(
          other({ resolution_notes: "Account banned (it was already restricted)" }),
        );
      }
      // a superadmin suspends the account between Restore's lift and its put-back
      if (writes === 2) {
        Object.assign(profileNow()!, { suspended_at: T_LATER, suspended_reason: "superadmin" });
      }
    };
    const out = await restore();
    expect(profileNow()).toMatchObject({
      suspended_at: T_LATER,
      suspended_reason: "superadmin",
      moderation_state: "active",
    });
    // the account changed again: Restore names the report that keeps the ban, asks to check, and does not record the
    // lift as undone, so this report keeps counting (finding: a put-back that matched nothing)
    expect(out.summary).toBe(
      left(
        "Ban lifted. The account changed again after Restore lifted it, so Restore did not put the suspension or ban back, although another report keeps it (report 22222222); please check this report.",
      ),
    );
    expect(restoreAudit().after).toMatchObject({ undid: [] });
    expect(reportNow()?.status).toBe("resolved");
  });

  it("Remove content that found the post hidden hides it after all when a Restore unhid it before it resolved", async () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "post-1" })];
    h.db.posts = [{ id: "post-1", hidden_at: T_EARLIER }];
    at(T_MINE);
    // another report's Restore unhides the post between this action's hide and its resolve
    once("user_reports", () => Object.assign(row("posts", "post-1")!, { hidden_at: null }));
    const out = await act("remove_content");
    expect(out.summary).toBe("Post hidden");
    expect(row("posts", "post-1")?.hidden_at).toBe("2026-11-27T11:00:00.123Z");
    expect(reportNow()).toMatchObject({
      resolution_notes: "Post hidden — abuse",
      reviewed_at: "2026-11-27T11:00:00.123Z",
    });
    expect(audits()[0]).toMatchObject({
      after: { summary: "Post hidden", hiddenAt: "2026-11-27T11:00:00.123Z" },
    });
    // so this report owns that hide and can undo it
    at(T_LATER);
    expect((await restore()).summary).toBe("Post unhidden.");
  });

  it("Ban that found the account banned bans it after all when a Restore lifted it before it resolved", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [banned(T_EARLIER)];
    at(T_MINE);
    once("user_reports", () =>
      Object.assign(profileNow()!, {
        suspended_at: null,
        suspended_reason: null,
        moderation_state: "active",
      }),
    );
    const out = await act("ban");
    expect(out.summary).toBe("Account banned");
    expect(profileNow()).toMatchObject({
      suspended_at: "2026-11-27T11:00:00.123Z",
      moderation_state: "banned",
    });
    // its entry records what the check wrote, with the state that write replaced, which Restore goes back to
    expect(audits()[0]).toMatchObject({
      after: {
        suspendedAt: "2026-11-27T11:00:00.123Z",
        moderationState: "banned",
        previousState: "active",
        fresh: true,
      },
    });
    expect(reportNow()?.resolution_notes).toBe("Account banned — abuse");
  });

  it("Warn warns again when a Restore cleared the warning before it resolved", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author({ moderation_state: "warned" })];
    once("user_reports", () => Object.assign(profileNow()!, { moderation_state: "active" }));
    await act("warn");
    expect(profileNow()?.moderation_state).toBe("warned");
  });

  it("an action whose check again fails still records itself, and says so in its audit entry", async () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "post-1" })];
    h.db.posts = [{ id: "post-1", hidden_at: T_EARLIER }];
    let writes = 0;
    h.failWrite = (t) => t === "posts" && ++writes === 2;
    expect((await act("remove_content")).summary).toBe("Post already hidden");
    expect(audits()[0]).toMatchObject({ metadata: { recheckFailed: true } });
  });

  it.each([
    ["warn", { summary: "Warning issued", moderationState: "warned" }, "Warning issued"],
    ["ban", { summary: "Account banned", fresh: true }, "Account banned"],
  ] as const)(
    "%s that writes after all on its check again, when rewriting the report's notes then fails, keeps the report resolved, says the check failed, and tells the moderator the notes were not updated (owner decision 2026-11-29)",
    async (action, wrote, summary) => {
      h.db.user_reports = [fresh()];
      h.db.profiles = [banned(T_EARLIER)];
      at(T_MINE);
      // another report's Restore lifts the ban between this action's write and its resolve
      once("user_reports", () =>
        Object.assign(profileNow()!, {
          suspended_at: null,
          suspended_reason: null,
          moderation_state: "active",
        }),
      );
      let reportWrites = 0;
      h.failWrite = (t) => t === "user_reports" && ++reportWrites === 2;
      // the toast says what the action did, and that the report's notes still say what it found first
      expect((await act(action)).summary).toBe(`${summary}. ${ACTION_NOTES_NOT_UPDATED}`);
      // resolved by its first write, with the notes the action wrote then
      expect(reportNow()).toMatchObject({
        status: "resolved",
        resolution_notes: `${summary} (it was already restricted) — abuse`,
      });
      // its entry records what the check wrote, and that the check failed
      expect(audits()).toHaveLength(1);
      expect(audits()[0]).toMatchObject({ after: wrote, metadata: { recheckFailed: true } });
    },
  );
});
