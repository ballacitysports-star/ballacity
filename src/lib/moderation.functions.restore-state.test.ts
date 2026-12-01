import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Restore and the reported user's moderation state, and Restore's reads past the server's row cap (review findings on
 * #487, ported to every report type, 2026-11-28). A superadmin's Restore account clears suspended_at and leaves
 * moderation_state 'banned', which the database's gates still read: Restore resets a state this report's own Suspend or
 * Ban set (its audit entry records it), and nothing else. Restore and the card read every row of each list page by page,
 * so a flood of reports never hides the one that keeps a change, and a list that cannot be read in full changes nothing.
 * These run the queue's server functions against the in-memory database in moderation-restore-test-db.ts, whose
 * `maxRows` stands in for PostgREST's max-rows.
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

import { applyModerationAction, listReports } from "@/lib/moderation.functions";
import {
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  RESTORE_READ_FAILED,
  RESTORE_REFUSED_PREFIX,
  keptAccount,
  keptOwnState,
  keptSentence,
  keptState,
  keptWarning,
  restoreRefusal,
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
  h,
  hidEntry,
  other,
  profileNow,
  report,
  reportNow,
  resetDb,
  restoreAudit,
  writesTo,
  type Row,
} from "@/lib/moderation-restore-test-db";

const restore = (reportId = ME) =>
  applyModerationAction({ data: { reportId, action: "restore", reason: "appeal upheld" } });
const act = (action: string, reportId = ME) =>
  applyModerationAction({ data: { reportId, action, reason: "abuse" } });
/** A Restore that undid nothing leaves the report as it is, and says so. */
const left = (summary: string) => `${summary} ${RESTORE_LEFT_AS_IS}`;
const stateStays = (state: string, why: string) => keptSentence(keptState(state, why));
/** T_MINE as an action writes it (toISOString). */
const MINE_AT = new Date(T_MINE).toISOString();
/** A superadmin's Restore account (superadminSuspendUser): suspended_at and its reason cleared, the state left. */
const superadminLift = () =>
  Object.assign(profileNow()!, { suspended_at: null, suspended_reason: null });

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe.each(["user", "post", "game", "reel", "message"] as const)(
  "a %s report and the reported user's state",
  (subject) => {
    /** A report filed before anyone acted on it, about the account or about its author's post, game, reel or message. */
    const filed = (over: Row = {}) =>
      report({
        subject_type: subject,
        post_id: subject === "post" ? "post-1" : null,
        game_id: subject === "game" ? "g-1" : null,
        reel_id: subject === "reel" ? "r-1" : null,
        message_id: subject === "message" ? "m-1" : null,
        status: "new",
        reviewed_at: null,
        ...over,
      });
    const setUp = (profile: Row = author(), reports: Row[] = [filed()]) => {
      h.db.user_reports = reports;
      h.db.profiles = [profile];
      h.db.posts = [{ id: "post-1", hidden_at: null }];
      h.db.hosted_games = [
        {
          id: "g-1",
          title: "Pickup",
          hidden_at: null,
          moderator_hidden_at: null,
          owner_hidden_at: null,
        },
      ];
      h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: null, user_id: "author" }];
      h.db.messages = [{ id: "m-1", body: "hi", deleted_at: null, conversation_id: "c-1" }];
    };
    /** The later action that rewrites this report's notes: Remove content on a post, game or reel (Restore unhides it). */
    const hides = subject === "post" || subject === "game" || subject === "reel";
    const later = hides ? "remove_content" : "warn";
    const unhidden = hides
      ? `${subject.charAt(0).toUpperCase()}${subject.slice(1)} unhidden.`
      : "Nothing undone.";
    /** This report's Ban at T_MINE, then a superadmin's lift at T_LATER. */
    const banThenLift = async () => {
      at(T_MINE);
      await act("ban");
      at(T_LATER);
      superadminLift();
    };

    it("resets the ban state this report's own Ban set after a superadmin's Restore account, and dismisses the report", async () => {
      setUp();
      await banThenLift();
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "banned" });
      const out = await restore();
      expect(out.summary).toBe("Ban lifted.");
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
      // only while suspended_at is still empty and the state is still the one read
      expect(writesTo("profiles").at(-1)).toMatchObject({
        set: { moderation_state: "active" },
        filters: [
          ["eq", "id", "author"],
          ["is", "suspended_at", null],
          ["eq", "moderation_state", "banned"],
        ],
      });
      expect(reportNow()).toMatchObject({ status: "dismissed" });
      expect(restoreAudit()).toMatchObject({
        metadata: {
          restore: {
            lifted: [
              {
                what: "account",
                suspended_at: null,
                moderation_state: "banned",
                moderation_state_after: "active",
              },
            ],
            reportUpdated: true,
          },
        },
      });
    });

    it("resets it back to 'warned' while another report's warning stands", async () => {
      setUp(author(), [filed(), other({ resolution_notes: "Warning issued — x" })]);
      await banThenLift();
      const out = await restore();
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "warned" });
      expect(out.summary).toBe(
        `Ban lifted. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER]))}`,
      );
    });

    it("resets a ban this report raised over an image-upload suspension, once that suspension is lifted", async () => {
      setUp(author({ suspended_at: T_EARLIER, suspended_reason: "Abusive image upload" }));
      at(T_MINE);
      expect((await act("ban")).summary).toBe("Account banned (it was already restricted)");
      // while the image-upload suspension stands, everything stays (it is not this report's), and so does the report;
      // the summary says the ban state is this report's own and what to do once that suspension is lifted
      at(T_LATER);
      const before = await restore();
      expect(before.summary).toBe(left(`Nothing undone. ${keptSentence(keptOwnState("banned"))}`));
      expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
      expect(reportNow()).toMatchObject({ status: "resolved" });
      // once the superadmin lifted it, the ban state this report set is reset
      superadminLift();
      expect((await restore()).summary).toBe("Ban lifted.");
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    });

    it("says its own Ban set the ban state on someone else's suspension, after a later action rewrote its notes, and leaves the report as it is (finding: false reason and dead end)", async () => {
      // a superadmin suspended the account (state 'active'); this report's Ban kept that suspension and raised the state
      // to 'banned'; its Warn then rewrote its notes (on a post report, Remove content hid the post too)
      setUp(author({ suspended_at: T_EARLIER, suspended_reason: "superadmin" }));
      at(T_MINE);
      expect((await act("ban")).summary).toBe("Account banned (it was already restricted)");
      at(T_LATER);
      await act(later);
      expect(reportNow()?.resolution_notes).not.toMatch(/^Account banned/);
      const out = await restore();
      expect(out.summary).toBe(left(`${unhidden} ${keptSentence(keptOwnState("banned"))}`));
      expect(out.summary).not.toContain(RESTORE_KEEPS.account.notThisReport);
      // the account is not written; the report keeps its status, notes and reviewed_at
      expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
      expect(reportNow()).toMatchObject({
        status: "resolved",
        reviewed_at: new Date(T_LATER).toISOString(),
      });
      // the card says the same
      const card = (await listReports({ data: {} })).reports.find((r) => r.id === ME)?.restoreKeeps;
      expect(card).toEqual([keptSentence(keptOwnState("banned"))]);

      // once the superadmin lifted the suspension, Restore on this report resets the ban state it set
      superadminLift();
      expect((await restore()).summary).toBe("Ban lifted.");
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    });

    it("gives the reason from its own audit entries, not its rewritten notes, when another action may have set the state since", async () => {
      setUp(author({ suspended_at: T_EARLIER, suspended_reason: "superadmin" }), [
        filed(),
        other({ status: "resolved", resolution_notes: "Account banned — x" }),
      ]);
      at(T_MINE);
      await act("ban");
      at(T_LATER);
      await act(later);
      // another report's Ban recorded before actions recorded what they wrote, after this report's
      h.db.admin_audit_log.push({
        id: "audit-900000",
        action: "user.ban",
        target_type: "user",
        target_id: "author",
        before: { reportId: OTHER },
        after: { summary: "Account banned", reportedUserId: "author" },
        created_at: new Date(T_LATER).toISOString(),
      });
      h.db.user_reports[1].status = "dismissed";
      const out = await restore();
      expect(out.summary).toContain(
        keptSentence(keptAccount("banned", RESTORE_KEEPS.account.already)),
      );
      expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
    });

    it("keeps an older report's own suspension, known only by its notes, and its state, for a superadmin, and the card says so first (owner decision 2026-11-29)", async () => {
      // this report's Suspend at T_MINE left no audit entry (it ran before actions recorded what they wrote, or its
      // insert failed); another report's Ban raised the state at T_LATER
      setUp(
        author({ suspended_at: T_MINE, suspended_reason: "abuse", moderation_state: "banned" }),
        [
          filed({
            status: "resolved",
            resolution_notes: "Account suspended — abuse",
            reviewed_at: T_MINE,
          }),
          other({
            status: "dismissed",
            resolution_notes: "Account banned (it was already restricted)",
          }),
        ],
      );
      h.db.admin_audit_log = [
        {
          id: "audit-000001",
          action: "user.ban",
          target_type: "user",
          target_id: "author",
          before: { reportId: OTHER },
          after: {
            reportedUserId: "author",
            moderationState: "banned",
            previousState: "suspended",
            fresh: false,
            actedAt: T_LATER,
          },
          created_at: T_LATER,
        },
      ];
      const older = (state: string) =>
        keptSentence(keptAccount(state, RESTORE_KEEPS.account.olderAction));
      const card = async () =>
        (await listReports({ data: { status: "all", subjectType: "all" } })).reports.find(
          (r) => r.id === ME,
        )?.restoreKeeps;
      expect(await card()).toEqual([older("banned")]);
      const out = await restore();
      // nothing lifted or reset, and the report is left as it is
      expect(writesTo("profiles")).toEqual([]);
      expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "banned" });
      expect(out.summary).toBe(left(`Nothing undone. ${older("banned")}`));
      expect(writesTo("user_reports")).toEqual([]);
      expect(reportNow()).toMatchObject({
        status: "resolved",
        reviewed_at: T_MINE,
        resolution_notes: "Account suspended — abuse",
      });
      // without that entry too: only an audit entry lets Restore lift a suspension (main lifted it by its notes)
      resetDb();
      setUp(
        author({ suspended_at: T_MINE, suspended_reason: "abuse", moderation_state: "suspended" }),
        [
          filed({
            status: "resolved",
            resolution_notes: "Account suspended — abuse",
            reviewed_at: T_MINE,
          }),
        ],
      );
      expect(await card()).toEqual([older("suspended")]);
      expect((await restore()).summary).toBe(left(`Nothing undone. ${older("suspended")}`));
      expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "suspended" });
      expect(reportNow()).toMatchObject({ status: "resolved", reviewed_at: T_MINE });
    });

    it("is refused while another report not dismissed chose Suspend or Ban, however old, when this report's raise found the account restricted", async () => {
      const old = other({
        resolution_notes: "Account suspended — months ago",
        reviewed_at: T_EARLIER,
      });
      setUp(author({ suspended_at: T_EARLIER }), [filed(), old]);
      at(T_MINE);
      await act("ban");
      at(T_LATER);
      superadminLift();
      await expect(restore()).rejects.toThrow(
        restoreRefusal([
          { ...keptAccount("banned", RESTORE_KEEPS.account.otherReport), by: [OTHER] },
        ]),
      );
      expect(profileNow()).toMatchObject({ moderation_state: "banned" });
    });

    it("leaves out a report whose last change came before this report's own fresh Ban", async () => {
      setUp(author(), [
        filed(),
        other({ resolution_notes: "Account banned — months ago", reviewed_at: T_EARLIER }),
      ]);
      await banThenLift();
      expect((await restore()).summary).toBe("Ban lifted.");
    });

    it("keeps the state when another Suspend or Ban may have set it since, or this report's own set another", async () => {
      // a Ban recorded before actions recorded what they wrote, after this report's own
      setUp();
      await banThenLift();
      audits().push({
        id: "audit-999999",
        action: "user.ban",
        before: { reportId: OTHER },
        after: { summary: "Account banned", reportedUserId: "author" },
        created_at: T_LATER,
      });
      const kept = await restore();
      expect(kept.summary).toBe(
        left(`Nothing undone. ${stateStays("banned", RESTORE_KEEPS_STATE.changedSince)}`),
      );
      expect(profileNow()).toMatchObject({ moderation_state: "banned" });

      // this report's own Suspend set 'suspended'; another action set 'banned' since
      resetDb();
      setUp();
      at(T_MINE);
      await act("suspend");
      at(T_LATER);
      superadminLift();
      profileNow()!.moderation_state = "banned";
      expect((await restore()).summary).toBe(
        left(`Nothing undone. ${stateStays("banned", RESTORE_KEEPS_STATE.changedSince)}`),
      );
    });

    it("is not stopped by another report's later Ban that recorded it wrote no state", async () => {
      // OTHER's Ban found the account banned (it writes nothing); OTHER is then dismissed
      setUp(author(), [filed(), filed({ id: OTHER })]);
      at(T_MINE);
      await act("ban");
      at(T_LATER);
      expect((await act("ban", OTHER)).summary).toBe("Account banned (it was already restricted)");
      h.db.user_reports.find((r) => r.id === OTHER)!.status = "dismissed";
      superadminLift();
      expect((await restore()).summary).toBe("Ban lifted.");
      expect(profileNow()).toMatchObject({ moderation_state: "active" });
    });

    it("lifts a suspended_at this report filled in on an account still banned, and leaves the ban state it did not set", async () => {
      // a superadmin's lift had left 'banned' with suspended_at cleared; this report's Suspend filled it in
      setUp(author({ moderation_state: "banned" }));
      at(T_MINE);
      expect((await act("suspend")).summary).toBe("Account suspended (it was already restricted)");
      expect(profileNow()).toMatchObject({ suspended_at: MINE_AT, moderation_state: "banned" });
      at(T_LATER);
      const out = await restore();
      expect(out.summary).toBe(
        `Suspension lifted. ${stateStays("banned", RESTORE_KEEPS_STATE.already)}`,
      );
      expect(profileNow()).toMatchObject({
        suspended_at: null,
        suspended_reason: null,
        moderation_state: "banned",
      });
      expect(writesTo("profiles").at(-1)?.set).toEqual({
        suspended_at: null,
        suspended_reason: null,
      });
    });

    it("keeps the state, naming no suspension screen, when it changed between the read and the reset, or the reset failed", async () => {
      setUp();
      await banThenLift();
      // a Ban by another kind of action lands between Restore's read and its write
      h.beforeWrite = (t) => {
        if (t === "profiles") profileNow()!.moderation_state = "suspended";
      };
      const raced = await restore();
      expect(raced.summary).toBe(
        left(`Nothing undone. ${stateStays("banned", RESTORE_KEEPS_STATE.changedSince)}`),
      );
      expect(raced.summary).not.toMatch(/superadmin/);

      h.beforeWrite = null;
      profileNow()!.moderation_state = "banned";
      h.failWrite = (t) => t === "profiles";
      const failed = await restore();
      expect(failed.summary).toContain(stateStays("banned", "resetting it failed"));
      expect(failed.summary).not.toMatch(/superadmin/);
      expect(profileNow()).toMatchObject({ moderation_state: "banned" });
    });

    it("clears its own warning too when it lifts only a suspended_at it filled in", async () => {
      // its own Warn, then (with the state lowered back to 'warned' elsewhere) a suspended_at it filled in
      setUp(author({ suspended_at: T_MINE, moderation_state: "warned" }), [
        filed({ status: "resolved", reviewed_at: T_MINE, resolution_notes: "Warning issued — x" }),
      ]);
      (h.db.admin_audit_log ??= []).push(
        {
          id: "audit-000001",
          action: "user.warn",
          before: { reportId: ME },
          after: { summary: "Warning issued", reportedUserId: "author" },
          created_at: T_EARLIER,
        },
        {
          id: "audit-000002",
          action: "user.suspend",
          before: { reportId: ME },
          after: {
            summary: "Account suspended (it was already restricted)",
            reportedUserId: "author",
            suspendedAt: T_MINE,
            fresh: false,
            actedAt: T_MINE,
          },
          created_at: T_MINE,
        },
      );
      const out = await restore();
      expect(out.summary).toBe("Suspension lifted, warning cleared.");
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    });

    it("raises the state again on its second run when a Restore reset it while this Ban filled in suspended_at", async () => {
      // another report's Restore, which read before this report was resolved, resets the ban state in between
      setUp(author({ moderation_state: "banned" }));
      h.beforeWrite = (t) => {
        if (t === "user_reports") profileNow()!.moderation_state = "active";
      };
      at(T_MINE);
      await act("ban");
      expect(profileNow()).toMatchObject({ suspended_at: MINE_AT, moderation_state: "banned" });
      // both writes are this report's own, and recorded
      expect(audits().at(-1)?.after).toMatchObject({
        suspendedAt: MINE_AT,
        moderationState: "banned",
        fresh: false,
      });
    });

    it("counts every other report for a filled-in suspension, however old (the account was restricted)", async () => {
      setUp(author({ moderation_state: "banned" }), [
        filed(),
        other({ resolution_notes: "Account banned — months ago", reviewed_at: T_EARLIER }),
      ]);
      at(T_MINE);
      await act("suspend");
      at(T_LATER);
      await expect(restore()).rejects.toThrow(RESTORE_REFUSED_PREFIX);
      expect(profileNow()).toMatchObject({ suspended_at: MINE_AT, moderation_state: "banned" });
    });

    it("says before Restore runs what it would reset, and what stays", async () => {
      setUp();
      await banThenLift();
      // nothing to warn of: Restore resets this report's own ban state
      expect(
        (await listReports({ data: {} })).reports.find((r) => r.id === ME)?.restoreKeeps,
      ).toEqual([]);
      profileNow()!.moderation_state = "suspended";
      expect(
        (await listReports({ data: {} })).reports.find((r) => r.id === ME)?.restoreKeeps,
      ).toEqual([stateStays("suspended", RESTORE_KEEPS_STATE.changedSince)]);
    });
  },
);

describe("every row of each list (finding: a flood of reports past the row cap)", () => {
  /** Open reports that chose nothing, filed about the same post: ids that sort before this report's and OTHER's. */
  const flood = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      report({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        subject_type: "post",
        post_id: "post-1",
        status: "new",
        reviewed_at: null,
        resolution_notes: null,
      }),
    );
  /** This report's own hide on the post, and OTHER, resolved, which keeps it. */
  const setUp = (n: number) => {
    h.db.user_reports = [
      ...flood(n),
      // the latest report, so the queue's own list (read under the same row cap) shows it first
      report({
        subject_type: "post",
        post_id: "post-1",
        resolution_notes: "Post hidden — abuse",
        created_at: "2026-11-27T10:30:00Z",
      }),
      other({ subject_type: "post", post_id: "post-1", resolution_notes: "duplicate" }),
    ];
    h.db.profiles = [author()];
    h.db.posts = [{ id: "post-1", hidden_at: T_MINE }];
    // this report's own Remove content, as its audit entry records the hide
    h.db.admin_audit_log = [hidEntry("post", "post-1")];
  };
  const refusal = restoreRefusal([
    { target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport, by: [OTHER] },
  ]);

  it("sees the report that keeps the hide past the server's row cap, page by page, and changes nothing", async () => {
    setUp(3);
    h.maxRows = 2;
    await expect(restore()).rejects.toThrow(refusal);
    expect(writesTo("posts")).toEqual([]);
    // the post's reports, read on after the last id of each page
    const pages = h.reads.filter(
      (r) => r.table === "user_reports" && r.filters.some((f) => (f as unknown[])[1] === "post_id"),
    );
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[1].filters).toContainEqual(["gt", "id", flood(3)[1].id]);
    // and so does the card
    const card = (await listReports({ data: {} })).reports.find((r) => r.id === ME);
    expect(card?.restoreKeeps).toEqual([
      `Restore changes nothing while ${RESTORE_KEEPS.post.otherReport} (report 22222222): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.`,
    ]);
  });

  it("pages the audit entries too, so another report's later Ban past the cap is seen", async () => {
    h.db.user_reports = [report({ status: "new", reviewed_at: null })];
    h.db.profiles = [author()];
    at(T_MINE);
    await act("ban");
    at(T_LATER);
    superadminLift();
    audits().push({
      id: "audit-999999",
      action: "user.ban",
      before: { reportId: OTHER },
      after: { summary: "Account banned", reportedUserId: "author" },
      created_at: T_LATER,
    });
    h.maxRows = 1;
    expect((await restore()).summary).toBe(
      left(`Nothing undone. ${stateStays("banned", RESTORE_KEEPS_STATE.changedSince)}`),
    );
    expect(profileNow()).toMatchObject({ moderation_state: "banned" });
  });

  it("changes nothing when a page fails, or the list needs more than 25 pages", async () => {
    setUp(3);
    h.maxRows = 2;
    let n = 0;
    // the second page of the reports fails
    h.failRead = (table) => table === "user_reports" && ++n === 3;
    await expect(restore()).rejects.toThrow(RESTORE_READ_FAILED);
    expect(h.writes).toEqual([]);

    resetDb();
    setUp(30);
    h.maxRows = 1;
    await expect(restore()).rejects.toThrow(RESTORE_READ_FAILED);
    expect(h.writes).toEqual([]);
    // the card says it could not check
    const card = (await listReports({ data: {} })).reports.find((r) => r.id === ME);
    expect(card?.restoreKeeps).toEqual([RESTORE_CHECK_FAILED]);
  });
});
