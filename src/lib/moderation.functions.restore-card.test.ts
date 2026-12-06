import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review findings on part B, round 6 (2026-11-28): the queue card reads only the audit entries Restore on that report
 * reads (never another user's Suspend or Ban on the same page); a reset to 'active' that clears this report's own
 * warning records that it undid the warning; a put-back writes over a warning that landed meanwhile, and says so when it
 * matches nothing; a guardian's setting that changed just before the hide (two clocks) holds the reel. These run the
 * queue's server functions against the in-memory database in moderation-restore-test-db.ts.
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
  GUARDIAN_MADE_MEDIA_PRIVATE,
  RESTORE_KEEPS,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  keptAccount,
  keptSentence,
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
  fresh,
  h,
  profileNow,
  reportNow,
  resetDb,
  restoreAudit,
  row,
  writesTo,
} from "@/lib/moderation-restore-test-db";

const restore = (reportId = ME) =>
  applyModerationAction({ data: { reportId, action: "restore", reason: "appeal upheld" } });
const act = (action: string, reportId = ME) =>
  applyModerationAction({ data: { reportId, action, reason: "abuse" } });
const left = (summary: string) => `${summary} ${RESTORE_LEFT_AS_IS}`;
const card = async (id = ME) =>
  (await listReports({ data: {} })).reports.find((r) => r.id === id)?.restoreKeeps;
const reelStays = (why: string) =>
  keptSentence({ target: "reel", state: "hidden", why, screen: false });
/** Later than T_LATER. */
const T_LAST = "2026-11-27T14:00:00.000+00:00";
const T_LAST2 = "2026-11-27T15:00:00.000+00:00";
/** A superadmin's Restore account: suspended_at and its reason cleared, the state left. */
const superadminLift = (id = "author") =>
  Object.assign(row("profiles", id)!, { suspended_at: null, suspended_reason: null });

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe("the card reads only this report's user and content (finding: another user's Suspend or Ban on the page)", () => {
  /** This report about "author", and another report about an unrelated user "bob", both on the queue's page. */
  const twoUsers = (mine: Record<string, unknown> = {}) => {
    h.db.user_reports = [fresh(mine), fresh({ id: THIRD, reported_id: "bob" })];
    h.db.profiles = [author(), author({ id: "bob", display_name: "Bob" })];
  };

  it("agrees with Restore when another user is suspended after this report's own Suspend", async () => {
    twoUsers();
    at(T_MINE);
    await act("suspend");
    at(T_LATER);
    await act("suspend", THIRD);
    // Restore on this report reads only author's entries, owns the state and resets it: the card says nothing stays
    expect(await card()).toEqual([]);
    expect((await restore()).summary).toBe("Suspension lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    expect(row("profiles", "bob")).toMatchObject({ moderation_state: "suspended" });
  });

  it("agrees with Restore on a ban state once a superadmin lifted the suspension, and another user is banned later", async () => {
    twoUsers();
    at(T_MINE);
    await act("ban");
    superadminLift();
    at(T_LATER);
    await act("ban", THIRD);
    expect(await card()).toEqual([]);
    expect((await restore()).summary).toBe("Ban lifted.");
    expect(profileNow()).toMatchObject({ moderation_state: "active" });
  });

  it("agrees with Restore on a game report's Ban and hide, with this report's own Suspend then Ban (stateBefore)", async () => {
    twoUsers({ subject_type: "game", game_id: "g-1" });
    h.db.hosted_games = [
      {
        id: "g-1",
        title: "Pickup",
        hidden_at: null,
        moderator_hidden_at: null,
        owner_hidden_at: null,
      },
    ];
    at(T_EARLIER);
    await act("suspend");
    // another user's Ban between this report's Suspend and its Ban
    at("2026-11-27T10:00:00.000+00:00");
    await act("ban", THIRD);
    at(T_MINE);
    await act("ban");
    await act("remove_content");
    at(T_LATER);
    const said = await card();
    const out = await restore();
    expect(said).toEqual([]);
    expect(out.summary).toBe("Ban lifted, game unhidden.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("gives each report the Remove content entries on its own game, also next to a report about the same user that names none", async () => {
    // a newer user report about author (no game), so its card is built first; this report's game report on g-1; and a
    // game report on g-1 filed under bob, whose Remove content found the game hidden and whose notes were rewritten
    // since, so only its audit entry on the game says it chose Remove content
    h.db.hosted_games = [
      {
        id: "g-1",
        title: "Pickup",
        hidden_at: null,
        moderator_hidden_at: null,
        owner_hidden_at: null,
      },
    ];
    h.db.profiles = [author(), author({ id: "bob", display_name: "Bob" })];
    h.db.user_reports = [
      fresh({ id: THIRD, created_at: "2026-11-27T10:30:00Z" }),
      fresh({ subject_type: "game", game_id: "g-1" }),
      fresh({ id: OTHER, subject_type: "game", game_id: "g-1", reported_id: "bob" }),
    ];
    at(T_MINE);
    expect((await act("remove_content")).summary).toBe("Game hidden");
    at(T_LATER);
    expect((await act("remove_content", OTHER)).summary).toBe("Game already hidden");
    await setReportStatus({
      data: { reportId: OTHER, status: "escalated", notes: "senior review" },
    });
    const kept = { target: "game" as const, state: "hidden", by: [OTHER] };
    const listed = (await listReports({ data: {} })).reports;
    expect(listed.map((r) => r.id)).toEqual([THIRD, ME, OTHER]);
    expect(listed.find((r) => r.id === ME)?.restoreKeeps).toEqual([
      "Restore changes nothing while another report about this game was acted on (report 22222222): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.",
    ]);
    expect(listed.find((r) => r.id === THIRD)?.restoreKeeps).toEqual([]);
    await expect(restore()).rejects.toThrow(
      restoreRefusal([{ ...kept, why: RESTORE_KEEPS.game.otherReport }]),
    );
    expect(row("hosted_games", "g-1")?.moderator_hidden_at).toBe(new Date(T_MINE).toISOString());
  });

  it("still keeps a state that a Suspend or Ban about this same user may have written since", async () => {
    // the same user, reported twice: the other report's later Ban (recorded before actions recorded their writes)
    h.db.user_reports = [fresh(), fresh({ id: OTHER })];
    h.db.profiles = [author()];
    at(T_MINE);
    await act("ban");
    superadminLift();
    h.db.admin_audit_log.push({
      id: "audit-900000",
      action: "user.ban",
      target_type: "user",
      target_id: "author",
      before: { reportId: OTHER },
      after: { summary: "Account banned", reportedUserId: "author" },
      created_at: new Date(T_LATER).toISOString(),
    });
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    at(T_LAST);
    const said = await card();
    const out = await restore();
    expect(out.summary).toBe(left(`Nothing undone. ${said?.[0]}`));
    expect(said?.[0]).toContain("another action may have set it");
    expect(profileNow()).toMatchObject({ moderation_state: "banned" });
  });
});

describe("a reset to 'active' that clears this report's own warning (finding: the warning undone through the account)", () => {
  /** This reel report warns, suspends and hides the reel; the guardian holds the reel, so Restore leaves the report. */
  const warnSuspendHideRestore = async () => {
    h.db.profiles = [author({ id: "kid" })];
    h.db.highlight_reels = [{ id: "r-1", title: "R", hidden_at: null, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private", updated_at: null }];
    h.db.user_reports = [
      fresh({ subject_type: "reel", reel_id: "r-1", reported_id: "kid" }),
      fresh({ id: OTHER, reported_id: "kid" }),
    ];
    at(T_EARLIER);
    await act("warn");
    at(T_MINE);
    await act("suspend");
    await act("remove_content");
    at(T_LATER);
    expect((await restore()).summary).toBe(
      left(`Suspension lifted. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`),
    );
    expect(row("profiles", "kid")).toMatchObject({
      suspended_at: null,
      moderation_state: "active",
    });
    expect(reportNow()?.status).toBe("resolved");
    // it lifted the suspension, and with it the warning its own Warn wrote
    expect(restoreAudit().after).toMatchObject({ undid: ["account", "warning"] });
  };

  it("does not bring back the warning when another report's ban is lifted later", async () => {
    await warnSuspendHideRestore();
    at(T_LAST);
    await act("ban", OTHER);
    at(T_LAST2);
    expect(await card(OTHER)).toEqual([]);
    expect((await restore(OTHER)).summary).toBe("Ban lifted.");
    expect(row("profiles", "kid")).toMatchObject({ moderation_state: "active" });
  });

  it("leaves a warning another report issued after its own Restore cleared its own", async () => {
    await warnSuspendHideRestore();
    at(T_LAST);
    await act("warn", OTHER);
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    h.db.child_controls = [
      { child_user_id: "kid", media_visibility: "teammates", updated_at: T_LAST },
    ];
    at(T_LAST2);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport));
    expect((await restore()).summary).toBe(`Reel unhidden. ${stays}`);
    expect(row("profiles", "kid")?.moderation_state).toBe("warned");
  });

  it("does not record the warning when the reset went back to 'warned' for another report's warning", async () => {
    h.db.user_reports = [fresh(), fresh({ id: OTHER })];
    h.db.profiles = [author()];
    at(T_EARLIER);
    await act("warn");
    await act("warn", OTHER);
    at(T_MINE);
    await act("suspend");
    at(T_LATER);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER]));
    expect((await restore()).summary).toBe(`Suspension lifted. ${stays}`);
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(restoreAudit().after).toMatchObject({ undid: ["account"] });
  });
});

describe("putting a lift back (findings: a warning landed before the put-back, a put-back that matched nothing)", () => {
  /**
   * During Restore's lift another report suspends (writing nothing); before the put-back, `beforePutBack` runs. With
   * `warnFirst`, this report warned the account before its Suspend, so its lift resets to 'active' over its own warning.
   */
  const suspendThenRace = async (beforePutBack: () => void, warnFirst = false) => {
    h.db.user_reports = [fresh(), fresh({ id: OTHER }), fresh({ id: THIRD })];
    h.db.profiles = [author()];
    if (warnFirst) {
      at(T_EARLIER);
      expect((await act("warn")).summary).toBe("Warning issued");
    }
    at(T_MINE);
    expect((await act("suspend")).summary).toBe("Account suspended");
    at(T_LATER);
    let n = 0;
    h.beforeWrite = (table) => {
      if (table !== "profiles") return;
      n += 1;
      if (n === 1) {
        Object.assign(reportNow(OTHER)!, {
          status: "resolved",
          reviewed_at: T_LATER,
          resolution_notes: "Account suspended (it was already restricted) — x",
        });
        audits().push({
          id: "audit-900000",
          action: "user.suspend",
          target_type: "user",
          target_id: "author",
          before: { reportId: OTHER },
          after: {
            summary: "Account suspended (it was already restricted)",
            reportedUserId: "author",
            fresh: false,
            actedAt: T_LATER,
          },
          metadata: null,
          created_at: T_LATER,
        });
      }
      if (n === 2) beforePutBack();
    };
    return restore();
  };

  it("puts the suspension back over a warning another report issued meanwhile", async () => {
    const out = await suspendThenRace(() => {
      profileNow()!.moderation_state = "warned";
      Object.assign(reportNow(THIRD)!, {
        status: "resolved",
        reviewed_at: T_LATER,
        resolution_notes: "Warning issued — x",
      });
    });
    expect(profileNow()).toMatchObject({
      suspended_at: new Date(T_MINE).toISOString(),
      moderation_state: "suspended",
    });
    expect(writesTo("profiles").at(-1)?.filters).toEqual([
      ["eq", "id", "author"],
      ["is", "suspended_at", null],
      ["in", "moderation_state", ["active", "warned"]],
    ]);
    expect(out.summary).toBe(
      left(
        `Nothing undone. ${keptSentence({ ...keptAccount("suspended", RESTORE_KEEPS.account.otherReport), by: [OTHER] })}`,
      ),
    );
    expect(restoreAudit().after).toMatchObject({ undid: [] });
  });

  it("says so, names the report and records nothing undone when the account changed again before the put-back", async () => {
    const out = await suspendThenRace(() => {
      // a superadmin suspends the account between Restore's lift and its put-back
      Object.assign(profileNow()!, { suspended_at: T_LATER, suspended_reason: "superadmin" });
    });
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "active" });
    expect(out.summary).toBe(
      left(
        "Suspension lifted. The account changed again after Restore lifted it, so Restore did not put the suspension or ban back, although another report keeps it (report 22222222); please check this report.",
      ),
    );
    expect(restoreAudit().after).toMatchObject({ undid: [] });
    expect(reportNow()?.status).toBe("resolved");
  });
  it("records neither the lift nor its own warning as undone when it could not put the suspension back", async () => {
    // its lift reset the account to 'active' over its own warning; another report then kept the suspension, and a
    // superadmin suspended the account before Restore could put it back
    const out = await suspendThenRace(() => {
      Object.assign(profileNow()!, { suspended_at: T_LATER, suspended_reason: "superadmin" });
    }, true);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "active" });
    expect(out.summary).toBe(
      left(
        "Suspension lifted. The account changed again after Restore lifted it, so Restore did not put the suspension or ban back, although another report keeps it (report 22222222); please check this report.",
      ),
    );
    // this report keeps counting for its suspension and for its warning (fail closed)
    expect(restoreAudit().after).toMatchObject({ undid: [] });
    expect(reportNow()?.status).toBe("resolved");
  });
});

describe("a reel hidden again before Restore could put its own hide back (finding: a guardian's hide after the unhide)", () => {
  it("says the reel stays hidden by its guardian, and records nothing undone", async () => {
    h.db.user_reports = [fresh({ subject_type: "reel", reel_id: "r-1", reported_id: "kid" })];
    h.db.profiles = [author({ id: "kid" })];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: null, user_id: "kid" }];
    h.db.child_controls = [
      { child_user_id: "kid", media_visibility: "teammates", updated_at: T_EARLIER },
    ];
    at(T_MINE);
    await act("remove_content");
    at(T_LATER);
    // the guardian's set_child_controls (media private) commits after Restore's unhide and before its second read: the
    // reel gets the guardian's own hidden_at, so the put-back (guarded on hidden_at null) matches nothing
    let unhid = false;
    let done = false;
    h.beforeWrite = (table) => {
      if (table === "highlight_reels") unhid = true;
    };
    h.failRead = () => {
      if (unhid && !done) {
        done = true;
        h.db.child_controls = [
          { child_user_id: "kid", media_visibility: "private", updated_at: T_LATER },
        ];
        row("highlight_reels", "r-1")!.hidden_at = T_LATER;
      }
      return false;
    };
    const out = await restore();
    expect(row("highlight_reels", "r-1")?.hidden_at).toBe(T_LATER);
    expect(out.summary).toBe(left(`Nothing undone. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`));
    expect(restoreAudit().after).toMatchObject({ undid: [] });
    expect(restoreAudit().metadata).toMatchObject({
      restore: { putBack: [{ what: "reel", put: "change", putBack: false, failed: false }] },
    });
    expect(reportNow()?.status).toBe("resolved");
  });
});

describe("a guardian's setting just before the hide, on another clock (findings: two clocks, a transaction begun before the hide)", () => {
  it("holds the reel when the setting's updated_at is a second before the hide", async () => {
    h.db.user_reports = [fresh({ subject_type: "reel", reel_id: "r-1", reported_id: "kid" })];
    h.db.profiles = [author({ id: "kid" })];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: null, user_id: "kid" }];
    at(T_MINE);
    await act("remove_content");
    // the guardian's transaction began (now()) a second before the moderator's hide, or the database's clock is a
    // second behind the Worker's: either way the guardian's hide kept this report's hidden_at
    h.db.child_controls = [
      {
        child_user_id: "kid",
        media_visibility: "private",
        updated_at: "2026-11-27T10:59:59.123+00:00",
      },
    ];
    at(T_LATER);
    expect(await card()).toEqual([reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)]);
    expect((await restore()).summary).toBe(
      left(`Nothing undone. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`),
    );
    expect(row("highlight_reels", "r-1")?.hidden_at).toBe(new Date(T_MINE).toISOString());
    // a setting from well before the hide did not hide the reel
    h.db.child_controls[0].updated_at = T_EARLIER;
    expect((await restore()).summary).toBe("Reel unhidden.");
  });
});

describe("Warn records whether it wrote the warning, on every report type (ported from #487)", () => {
  it("writes nothing on a suspended or banned account, says so, and owns no warning", async () => {
    for (const subject of ["user", "game", "reel", "message", "post"]) {
      resetDb();
      h.db.user_reports = [fresh({ subject_type: subject })];
      h.db.profiles = [author({ suspended_at: T_EARLIER, moderation_state: "banned" })];
      at(T_MINE);
      expect((await act("warn")).summary).toBe("Warning issued (it was already restricted)");
      expect(profileNow()?.moderation_state).toBe("banned");
      const after = audits().at(-1)?.after as Record<string, unknown>;
      expect(after).toMatchObject({ actedAt: new Date(T_MINE).toISOString() });
      expect(after).not.toHaveProperty("moderationState");
      expect(reportNow()).toMatchObject({
        status: "resolved",
        resolution_notes: "Warning issued (it was already restricted) — abuse",
      });
      // a warning another report writes later is not this report's to clear
      superadminLift();
      profileNow()!.moderation_state = "warned";
      at(T_LATER);
      expect((await restore()).summary).toBe(
        left(`Nothing undone. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport))}`),
      );
    }
  });

  it("records the warning it wrote, and clears it on Restore", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author()];
    at(T_MINE);
    expect((await act("warn")).summary).toBe("Warning issued");
    expect(audits().at(-1)?.after).toMatchObject({
      moderationState: "warned",
      actedAt: new Date(T_MINE).toISOString(),
    });
    // a status change rewrote its notes since: its audit entry still says its Warn wrote the warning
    at(T_LATER);
    await setReportStatus({ data: { reportId: ME, status: "escalated", notes: "senior review" } });
    expect(await card()).toEqual([]);
    expect((await restore()).summary).toBe("Warning cleared.");
    expect(profileNow()?.moderation_state).toBe("active");
  });

  it("owns the warning after all when its re-check writes it (a Restore lowered the account meanwhile)", async () => {
    h.db.user_reports = [fresh()];
    h.db.profiles = [author({ suspended_at: T_EARLIER, moderation_state: "suspended" })];
    // another report's Restore lifts the suspension between this Warn's write and its re-check
    h.beforeWrite = (table) => {
      if (table === "user_reports") {
        h.beforeWrite = null;
        Object.assign(profileNow()!, { suspended_at: null, moderation_state: "active" });
      }
    };
    at(T_MINE);
    expect((await act("warn")).summary).toBe("Warning issued");
    expect(profileNow()?.moderation_state).toBe("warned");
    expect(audits().at(-1)?.after).toMatchObject({ moderationState: "warned" });
    expect(reportNow()?.resolution_notes).toBe("Warning issued — abuse");
  });
});
