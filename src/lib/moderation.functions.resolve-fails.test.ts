import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An action whose write resolving the report fails (owner decision 2026-11-29, PR #491): the action fails visibly and
 * leaves the report as it was, but it still checks again, as it does once its report is resolved. Its audit entry is
 * written first, so a Restore of another report that reads again from then on counts this report as one that acted and
 * puts back what it undid; then the check repeats the action's own guarded write, and what that writes gets a second
 * entry, which Restore undoes like any. A lost answer is told from a failed write by reading the report, which also
 * tells a report left as it was from one someone changed meanwhile, and a lost entry that recorded a change is said,
 * since Restore cannot then undo that change. An action that wrote no entry at all says so even when it changed
 * nothing, since its entries are then the only record that its report chose it. These run the queue's server functions
 * against the in-memory database in moderation-restore-test-db.ts, like moderation.functions.restore.test.ts (which has
 * the failed resolve on every action and report type).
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

import { applyModerationAction, setReportStatus } from "@/lib/moderation.functions";
import {
  ACTION_NOTHING_RECORDED,
  ACTION_NOT_RECORDED,
  ACTION_NOT_RESOLVED,
  ACTION_REPORT_CHANGED,
  ACTION_RESOLVE_UNKNOWN,
  contentBlockers,
  reportActionFromAudit,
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
  reportNow,
  resetDb,
  restrictEntry,
  row,
  writesTo,
  type Row,
} from "@/lib/moderation-restore-test-db";

const restore = (reportId = ME) =>
  applyModerationAction({ data: { reportId, action: "restore", reason: "appeal upheld" } });
const act = (action: string, reportId = ME) =>
  applyModerationAction({ data: { reportId, action, reason: "abuse" } });
/** This report's action's `now` (T_MINE as toISOString writes it). */
const NOW = "2026-11-27T11:00:00.123Z";
/** This report's own audit entries, in the order it wrote them. */
const mine = () => audits().filter((a) => (a.before as Row | null)?.reportId === ME);

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

/**
 * Another report (OTHER) owns the change by its audit entry; this report (ME) is new. Just before ME's write resolving
 * it, OTHER's Restore undoes the change and OTHER is dismissed; ME's write resolving the report then fails.
 */
const raceThenFail = (undo: () => void) => {
  let first = true;
  h.beforeWrite = (table) => {
    if (table !== "user_reports" || !first) return;
    first = false;
    undo();
    Object.assign(reportNow(OTHER)!, { status: "dismissed", reviewed_at: T_LATER });
  };
  h.failWrite = (table) => table === "user_reports";
};

describe("an action whose resolve fails checks again, so another report's Restore cannot leave its choice undone (finding: no check on failure)", () => {
  const CONTENT = {
    game: { idCol: "game_id", table: "hosted_games", id: "g-1", noun: "Game" },
    reel: { idCol: "reel_id", table: "highlight_reels", id: "r-1", noun: "Reel" },
    post: { idCol: "post_id", table: "posts", id: "p-1", noun: "Post" },
  } as const;

  it.each(["game", "reel", "post"] as const)(
    "Remove content that found the %s hidden hides it again, records that in a second entry, and fails visibly",
    async (target) => {
      const c = CONTENT[target];
      h.db.user_reports = [
        fresh({ subject_type: target, [c.idCol]: c.id }),
        other({ subject_type: target, [c.idCol]: c.id, resolution_notes: `${c.noun} hidden` }),
      ];
      h.db.profiles = [author()];
      h.db.hosted_games = [
        {
          id: "g-1",
          title: "Run",
          hidden_at: T_EARLIER,
          moderator_hidden_at: T_EARLIER,
          owner_hidden_at: null,
        },
      ];
      h.db.highlight_reels = [
        { id: "r-1", title: "Clip", hidden_at: T_EARLIER, user_id: "author" },
      ];
      h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
      h.db.admin_audit_log = [hidEntry(target, c.id, { reportId: OTHER, hiddenAt: T_EARLIER })];
      at(T_MINE);
      raceThenFail(() =>
        Object.assign(row(c.table, c.id)!, {
          hidden_at: null,
          ...(target === "game" ? { moderator_hidden_at: null } : {}),
        }),
      );
      await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
      // hidden again by this report's check, and the report left as it was
      expect(row(c.table, c.id)?.hidden_at).toBe(NOW);
      expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null });
      expect(writesTo("user_reports")).toHaveLength(1);
      // the first entry says what the action found; the second records the hide its check wrote
      expect(mine().map((a) => [a.after, a.metadata])).toEqual([
        [
          { summary: `${c.noun} already hidden`, reportedUserId: "author" },
          { reportResolved: false },
        ],
        [
          { summary: `${c.noun} hidden`, reportedUserId: "author", hiddenAt: NOW },
          { reportResolved: false, checkedAgain: true },
        ],
      ]);
      // so this report owns that hide, and its Restore undoes it
      h.beforeWrite = null;
      h.failWrite = null;
      at(T_LATER);
      expect((await restore()).summary).toBe(`${c.noun} unhidden.`);
      expect(row(c.table, c.id)?.hidden_at).toBeNull();
    },
  );

  it.each([
    ["suspend", "suspended", "Account suspended", "Suspension lifted."],
    ["ban", "banned", "Account banned", "Ban lifted."],
  ] as const)(
    "%s that found the account restricted restricts it again when another report's Restore lifted it, and fails visibly",
    async (action, state, summary, undone) => {
      h.db.user_reports = [fresh(), other({ resolution_notes: "Account banned — abuse" })];
      h.db.profiles = [banned(T_EARLIER)];
      h.db.admin_audit_log = [restrictEntry("user.ban", { at: T_EARLIER, reportId: OTHER })];
      at(T_MINE);
      raceThenFail(() =>
        Object.assign(profileNow()!, {
          suspended_at: null,
          suspended_reason: null,
          moderation_state: "active",
        }),
      );
      await expect(act(action)).rejects.toThrow(ACTION_NOT_RESOLVED);
      expect(profileNow()).toMatchObject({ suspended_at: NOW, moderation_state: state });
      expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null });
      expect(mine().map((a) => [a.after, a.metadata])).toEqual([
        [
          {
            summary: `${summary} (it was already restricted)`,
            reportedUserId: "author",
            fresh: false,
            actedAt: NOW,
          },
          { reportResolved: false },
        ],
        [
          {
            summary,
            reportedUserId: "author",
            suspendedAt: NOW,
            moderationState: state,
            previousState: "active",
            fresh: true,
            actedAt: NOW,
          },
          { reportResolved: false, checkedAgain: true },
        ],
      ]);
      // this report owns that suspension and its state, and its Restore undoes both
      h.beforeWrite = null;
      h.failWrite = null;
      at(T_LATER);
      expect((await restore()).summary).toBe(undone);
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    },
  );

  it("Warn that found the account banned warns it when another report's Restore lifted the ban, and fails visibly", async () => {
    h.db.user_reports = [fresh(), other({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_EARLIER)];
    h.db.admin_audit_log = [restrictEntry("user.ban", { at: T_EARLIER, reportId: OTHER })];
    at(T_MINE);
    raceThenFail(() =>
      Object.assign(profileNow()!, {
        suspended_at: null,
        suspended_reason: null,
        moderation_state: "active",
      }),
    );
    await expect(act("warn")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [
        {
          summary: "Warning issued (it was already restricted)",
          reportedUserId: "author",
          actedAt: NOW,
        },
        { reportResolved: false },
      ],
      [
        {
          summary: "Warning issued",
          reportedUserId: "author",
          moderationState: "warned",
          actedAt: NOW,
        },
        { reportResolved: false, checkedAgain: true },
      ],
    ]);
    h.beforeWrite = null;
    h.failWrite = null;
    at(T_LATER);
    expect((await restore()).summary).toBe("Warning cleared.");
    expect(profileNow()?.moderation_state).toBe("active");
  });

  it("writes its entry before it checks again, so a Restore that reads again from then on counts this report", async () => {
    // OTHER's Restore, reading again at the moment of this action's check, must see this report as one that acted
    h.db.user_reports = [
      fresh({ subject_type: "post", post_id: "p-1" }),
      other({ subject_type: "post", post_id: "p-1", status: "dismissed" }),
    ];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    at(T_MINE);
    raceThenFail(() => Object.assign(row("posts", "p-1")!, { hidden_at: null }));
    const seen: string[][] = [];
    const before = h.beforeWrite!;
    h.beforeWrite = (table) => {
      before(table);
      if (table !== "posts") return;
      const actions = audits().map(reportActionFromAudit);
      seen.push(contentBlockers("post", [reportNow()! as never], actions, OTHER));
    };
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    // the first hide found the post hidden; at the check, this report already keeps the post for OTHER's Restore
    expect(seen).toEqual([[], [ME]]);
  });

  it("fails without a second entry when its check writes nothing", async () => {
    // nobody undid what it found: the post stays hidden by someone else, and the check writes nothing
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "p-1" })];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    at(T_MINE);
    h.failWrite = (table) => table === "user_reports";
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(row("posts", "p-1")?.hidden_at).toBe(T_EARLIER);
    expect(mine()).toHaveLength(1);
    expect(writesTo("posts")).toHaveLength(2);
  });

  it("records that its check failed in a second entry", async () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "p-1" })];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    at(T_MINE);
    // the write resolving the report fails, and so does the check's hide
    let postWrites = 0;
    h.failWrite = (table) => table === "user_reports" || (table === "posts" && ++postWrites === 2);
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(mine().map((a) => a.metadata)).toEqual([
      { reportResolved: false },
      { reportResolved: false, checkedAgain: true, recheckFailed: true },
    ]);
  });

  it("hides again over a superadmin's unhide made while its failed resolve ran, and records that in its second entry, not the notes (Known gaps)", async () => {
    // a superadmin's hide (no report's entry); the superadmin unhides it while the write resolving the report runs (a
    // gateway timeout can make that window seconds long), and that write fails
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "p-1" })];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    at(T_MINE);
    let first = true;
    h.beforeWrite = (table) => {
      if (table !== "user_reports" || !first) return;
      first = false;
      Object.assign(row("posts", "p-1")!, { hidden_at: null });
    };
    h.failWrite = (table) => table === "user_reports";
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    // the check cannot tell the superadmin's unhide from another report's Restore: it hides the post again
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    // the notes are not rewritten (the report is not resolved); the second entry records the hide
    expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null, resolution_notes: null });
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [{ summary: "Post already hidden", reportedUserId: "author" }, { reportResolved: false }],
      [
        { summary: "Post hidden", reportedUserId: "author", hiddenAt: NOW },
        { reportResolved: false, checkedAgain: true },
      ],
    ]);
  });

  it("says when a Warn ran in an entry for its failed check, so that entry owns no warning", async () => {
    // an entry of a profile action without actedAt reads as one recorded before actions recorded their writes, which
    // owns a warning (ownWarnings)
    h.db.user_reports = [fresh()];
    h.db.profiles = [banned(T_EARLIER)];
    at(T_MINE);
    let profileWrites = 0;
    h.failWrite = (table) =>
      table === "user_reports" || (table === "profiles" && ++profileWrites === 2);
    await expect(act("warn")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [
        {
          summary: "Warning issued (it was already restricted)",
          reportedUserId: "author",
          actedAt: NOW,
        },
        { reportResolved: false },
      ],
      [
        {
          summary: "Warning issued (it was already restricted)",
          reportedUserId: "author",
          actedAt: NOW,
        },
        { reportResolved: false, checkedAgain: true, recheckFailed: true },
      ],
    ]);
  });
});

describe("telling a failed resolve from a lost answer (finding: a resolve that throws after the database wrote it)", () => {
  const seedPost = () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "p-1" })];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: null }];
    at(T_MINE);
  };

  it("succeeds as usual when the write resolving the report reached the database but its answer was lost", async () => {
    seedPost();
    // the database applies the write; the answer that comes back is an error
    h.failWrite = (table) => {
      if (table !== "user_reports") return false;
      Object.assign(reportNow()!, writesTo("user_reports").at(-1)!.set);
      return true;
    };
    const out = await act("remove_content");
    expect(out).toEqual({ ok: true, summary: "Post hidden" });
    expect(reportNow()).toMatchObject({
      status: "resolved",
      reviewed_at: NOW,
      resolution_notes: "Post hidden — abuse",
    });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ after: { hiddenAt: NOW }, metadata: null });
  });

  it.each([
    [
      "another moderator resolved it",
      { status: "resolved", reviewed_at: T_LATER, reviewed_by: "mod-2" },
    ],
    [
      "another moderator dismissed it",
      { status: "dismissed", reviewed_at: T_LATER, reviewed_by: "mod-2" },
    ],
    ["its status changed with reviewed_at as it was", { status: "escalated" }],
    ["it is gone", null],
  ] as const)(
    "says the report changed while it ran, not that it was left as it was, when %s (finding: not left as it was)",
    async (_, change) => {
      seedPost();
      h.failWrite = (table) => {
        if (table !== "user_reports") return false;
        if (change) Object.assign(reportNow()!, change);
        else h.db.user_reports = h.db.user_reports.filter((r) => r.id !== ME);
        return true;
      };
      await expect(act("remove_content")).rejects.toThrow(ACTION_REPORT_CHANGED);
      // what the action wrote stays, recorded as its own; the report is as the other change left it
      expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
      expect(audits()).toEqual([
        expect.objectContaining({
          after: expect.objectContaining({ hiddenAt: NOW }),
          metadata: { reportResolved: false },
        }),
      ]);
      if (change) expect(reportNow()).toMatchObject(change);
    },
  );

  it("compares the report with what the action read at its start, not with a new report", async () => {
    // a report a moderator resolved by hand before, resolved again by another moderator while this action ran
    const resolvedBefore = {
      status: "resolved",
      reviewed_at: T_EARLIER,
      resolution_notes: "Resolved by hand",
    };
    seedPost();
    Object.assign(reportNow()!, resolvedBefore);
    h.failWrite = (table) => {
      if (table !== "user_reports") return false;
      Object.assign(reportNow()!, { reviewed_at: T_LATER, resolution_notes: "Resolved again" });
      return true;
    };
    await expect(act("remove_content")).rejects.toThrow(ACTION_REPORT_CHANGED);
    // left as the action found it: the report was left as it was
    resetDb();
    seedPost();
    Object.assign(reportNow()!, { ...resolvedBefore, status: "investigating" });
    h.failWrite = (table) => table === "user_reports";
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(reportNow()).toMatchObject({ status: "investigating", reviewed_at: T_EARLIER });
    expect(audits()[0]).toMatchObject({ metadata: { reportResolved: false } });
  });

  it("says it cannot confirm the report was resolved, and does not say it was left as it was, when the read of it fails too", async () => {
    seedPost();
    h.beforeWrite = (table) => {
      if (table === "user_reports") throw new Error("fetch failed");
    };
    let reads = 0;
    h.failRead = (table) => table === "user_reports" && ++reads === 2;
    await expect(act("remove_content")).rejects.toThrow(ACTION_RESOLVE_UNKNOWN);
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(audits()).toEqual([
      expect.objectContaining({
        after: expect.objectContaining({ hiddenAt: NOW }),
        metadata: { reportResolved: "unknown" },
      }),
    ]);
  });

  it("says it cannot confirm the report was resolved when the read of it throws (finding: a thrown read)", async () => {
    seedPost();
    h.failWrite = (table) => table === "user_reports";
    // the action's own read of the report at its start works; the read after the failed write throws
    let reads = 0;
    h.beforeRead = (table) => {
      if (table === "user_reports" && ++reads === 2) throw new Error("fetch failed");
    };
    await expect(act("remove_content")).rejects.toThrow(ACTION_RESOLVE_UNKNOWN);
    expect(reads).toBe(2);
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null });
    expect(audits()).toEqual([
      expect.objectContaining({
        after: expect.objectContaining({ hiddenAt: NOW }),
        metadata: { reportResolved: "unknown" },
      }),
    ]);
  });
});

describe("an action that could not resolve its report or record itself (finding: a lost audit entry)", () => {
  it("says Restore cannot undo it when its audit entry could not be written either", async () => {
    h.db.user_reports = [fresh({ subject_type: "post", post_id: "p-1" })];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: null }];
    at(T_MINE);
    h.failWrite = (table) => table === "user_reports";
    h.auditFails = true;
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOTHING_RECORDED);
    // the hide stays, with nothing recording it
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(audits()).toEqual([]);
  });

  /**
   * OTHER suspended the account (its entry records that); ME's Suspend finds it suspended and changes nothing, and the
   * write resolving ME fails. ME's entry, which records no change, is then the only record that ME chose Suspend (the
   * notes are not written on this path): it keeps OTHER's Restore from lifting the suspension. Resolve writes no entry of
   * the action and no notes of it, so it does not bring that back.
   */
  const suspendedByOther = () => {
    h.db.user_reports = [fresh(), other({ resolution_notes: "Account suspended — abuse" })];
    h.db.profiles = [
      author({
        suspended_at: T_EARLIER,
        suspended_reason: "Moderation action: suspend",
        moderation_state: "suspended",
      }),
    ];
    h.db.admin_audit_log = [restrictEntry("user.suspend", { at: T_EARLIER, reportId: OTHER })];
    at(T_MINE);
    h.failWrite = (table) => table === "user_reports";
  };
  /** The moderator closes ME with Resolve, then OTHER is restored. */
  const resolveThenRestoreOther = async () => {
    h.failWrite = null;
    h.auditFails = false;
    at(T_LATER);
    await setReportStatus({ data: { reportId: ME, status: "resolved" } });
    expect(reportNow()).toMatchObject({ status: "resolved", resolution_notes: null });
    at("2026-11-27T13:00:00.000Z");
    return restore(OTHER);
  };

  it("says nothing records it when the entry of a Suspend that changed nothing is lost, since that entry is how another report's Restore counts this report (finding: a lost entry that records no change)", async () => {
    suspendedByOther();
    h.auditFails = true;
    await expect(act("suspend")).rejects.toThrow(ACTION_NOTHING_RECORDED);
    expect(mine()).toEqual([]);
    // what the sentence warns of: after Resolve, OTHER's Restore does not count this report and lifts the suspension
    expect((await resolveThenRestoreOther()).summary).toBe("Suspension lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("keeps the sentence for how the report was left when the entry of a Suspend that changed nothing is written, and that entry counts it", async () => {
    suspendedByOther();
    await expect(act("suspend")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [
        {
          summary: "Account suspended (it was already restricted)",
          reportedUserId: "author",
          fresh: false,
          actedAt: NOW,
        },
        { reportResolved: false },
      ],
    ]);
    await expect(resolveThenRestoreOther()).rejects.toThrow(
      "another report about this account that is not dismissed chose Suspend or Ban (report 11111111)",
    );
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "suspended" });
  });

  it("says nothing records it when both its entries are lost, the second for a check that failed", async () => {
    suspendedByOther();
    let resolveFailed = false;
    h.failWrite = (table) => {
      if (table === "user_reports") return (resolveFailed = true);
      // the check again's first write fails, after the action's own writes went through
      return table === "profiles" && resolveFailed;
    };
    h.auditFails = true;
    await expect(act("suspend")).rejects.toThrow(ACTION_NOTHING_RECORDED);
    expect(resolveFailed).toBe(true);
    expect(mine()).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "suspended" });
  });

  it("says nothing records a message's removal when its entry could not be written either (finding: a message's removal is not in what the action wrote)", async () => {
    h.db.user_reports = [fresh({ subject_type: "message", message_id: "m-1" })];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: null }];
    at(T_MINE);
    h.failWrite = (table) => table === "user_reports";
    h.auditFails = true;
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOTHING_RECORDED);
    // the message stays removed, with no notes and no entry recording it
    expect(row("messages", "m-1")?.deleted_at).toBe(NOW);
    expect(reportNow()).toMatchObject({ status: "new", reviewed_at: null, resolution_notes: null });
    expect(audits()).toEqual([]);
  });

  it("says so when only the entry for what its check wrote could not be written", async () => {
    h.db.user_reports = [fresh(), other({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_EARLIER)];
    h.db.admin_audit_log = [restrictEntry("user.ban", { at: T_EARLIER, reportId: OTHER })];
    at(T_MINE);
    raceThenFail(() =>
      Object.assign(profileNow()!, {
        suspended_at: null,
        suspended_reason: null,
        moderation_state: "active",
      }),
    );
    // the first entry is written; the one for the check's ban is not
    const before = h.beforeWrite!;
    h.beforeWrite = (table) => {
      before(table);
      if (table === "profiles" && mine().length === 1) h.auditFails = true;
    };
    await expect(act("ban")).rejects.toThrow(ACTION_NOT_RECORDED);
    expect(profileNow()).toMatchObject({ suspended_at: NOW, moderation_state: "banned" });
    expect(mine()).toHaveLength(1);
  });

  it("says the report was left as it was when only the entry for its failed check is lost, which records no change (PROBE A)", async () => {
    // Warn on an active account writes the warning (its first entry records it); the write resolving the report fails,
    // the check's warn fails, and that check's entry, which records only the failure, is lost
    h.db.user_reports = [fresh()];
    h.db.profiles = [author()];
    at(T_MINE);
    let profileWrites = 0;
    h.failWrite = (table) =>
      table === "user_reports" || (table === "profiles" && ++profileWrites === 2);
    h.beforeWrite = (table) => {
      if (table === "profiles" && mine().length === 1) h.auditFails = true;
    };
    await expect(act("warn")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(profileWrites).toBe(2);
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [
        {
          summary: "Warning issued",
          reportedUserId: "author",
          moderationState: "warned",
          actedAt: NOW,
        },
        { reportResolved: false },
      ],
    ]);
    // the first entry records the warning, so Restore on this report clears it
    h.beforeWrite = null;
    h.failWrite = null;
    h.auditFails = false;
    at(T_LATER);
    expect((await restore()).summary).toBe("Warning cleared.");
    expect(profileNow()?.moderation_state).toBe("active");
  });

  it("says the report was left as it was when only the entry that records no change is lost and its check's hide is recorded (PROBE B)", async () => {
    // Remove content finds the post hidden by OTHER (its first entry records nothing); OTHER's Restore unhides it before
    // the write resolving the report, which fails; that first entry is lost, and the entry for the check's hide is not
    h.db.user_reports = [
      fresh({ subject_type: "post", post_id: "p-1" }),
      other({ subject_type: "post", post_id: "p-1", resolution_notes: "Post hidden" }),
    ];
    h.db.profiles = [author()];
    h.db.posts = [{ id: "p-1", body: "x", hidden_at: T_EARLIER }];
    h.db.admin_audit_log = [hidEntry("post", "p-1", { reportId: OTHER, hiddenAt: T_EARLIER })];
    at(T_MINE);
    raceThenFail(() => Object.assign(row("posts", "p-1")!, { hidden_at: null }));
    const before = h.beforeWrite!;
    h.beforeWrite = (table) => {
      before(table);
      if (table === "user_reports") h.auditFails = true;
      else if (table === "posts" && h.auditFails) h.auditFails = false;
    };
    await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
    expect(row("posts", "p-1")?.hidden_at).toBe(NOW);
    expect(mine().map((a) => [a.after, a.metadata])).toEqual([
      [
        { summary: "Post hidden", reportedUserId: "author", hiddenAt: NOW },
        { reportResolved: false, checkedAgain: true },
      ],
    ]);
    // the second entry records the hide, so Restore on this report undoes it
    h.beforeWrite = null;
    h.failWrite = null;
    at(T_LATER);
    expect((await restore()).summary).toBe("Post unhidden.");
    expect(row("posts", "p-1")?.hidden_at).toBeNull();
  });
});
