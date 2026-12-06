import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review findings on part B, round 5 (2026-11-28): a guardian's hide on a reel made while Restore runs, a guardian
 * setting that predates this report's hide, the warning a Suspend or Ban replaced, and a report whose own Restore
 * already undid its warning or ban. These run the queue's server functions against the in-memory database in
 * moderation-restore-test-db.ts, like moderation.functions.restore.test.ts.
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
  CONSENT_NOT_APPROVED,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  keptSentence,
  keptState,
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
const reelStays = (why: string) =>
  keptSentence({ target: "reel", state: "hidden", why, screen: false });
const card = async (id = ME) =>
  (await listReports({ data: {} })).reports.find((r) => r.id === id)?.restoreKeeps;
/** Later than T_LATER: a second Restore, or an action after it. */
const T_LAST = "2026-11-27T14:00:00.000+00:00";
/** A superadmin's Restore account (superadminSuspendUser): suspended_at and its reason cleared, the state left. */
const superadminLift = () =>
  Object.assign(profileNow()!, { suspended_at: null, suspended_reason: null });

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

describe("a reel's guardian hold, by when the guardian's setting changed (findings: guardian race, default row)", () => {
  /** A reel report filed about the player, and the player's reel, visible. */
  const setUp = () => {
    h.db.user_reports = [fresh({ subject_type: "reel", reel_id: "r-1", reported_id: "kid" })];
    h.db.profiles = [author({ id: "kid" })];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: null, user_id: "kid" }];
  };
  /** Remove content at T_MINE, then Restore at T_LATER, with `meanwhile` run just before Restore's first write. */
  const hideThenRestore = async (meanwhile: (table: string) => void) => {
    at(T_MINE);
    expect((await act("remove_content")).summary).toBe("Reel hidden");
    at(T_LATER);
    h.beforeWrite = meanwhile;
    return restore();
  };

  it("puts the reel back hidden when the guardian makes the media private while Restore runs", async () => {
    setUp();
    h.db.child_controls = [
      { child_user_id: "kid", media_visibility: "teammates", updated_at: T_EARLIER },
    ];
    // set_child_controls(media private) commits between Restore's read and its unhide: the touch trigger sets
    // updated_at, and COALESCE(hidden_at, now()) keeps this report's hidden_at, so the guarded unhide still matches
    const out = await hideThenRestore((table) => {
      if (table !== "highlight_reels") return;
      h.beforeWrite = null;
      h.db.child_controls = [
        { child_user_id: "kid", media_visibility: "private", updated_at: T_LATER },
      ];
      for (const r of h.db.highlight_reels) r.hidden_at ??= T_LATER;
    });
    // it read again after the unhide and put this report's own hide back
    expect(row("highlight_reels", "r-1")?.hidden_at).toBe(new Date(T_MINE).toISOString());
    expect(writesTo("highlight_reels").at(-1)).toMatchObject({
      set: { hidden_at: new Date(T_MINE).toISOString() },
      filters: [
        ["eq", "id", "r-1"],
        ["is", "hidden_at", null],
      ],
    });
    expect(out.summary).toBe(left(`Nothing undone. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`));
    // held: the report keeps its status and notes, so Restore can undo its own hide once the hold ends
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Reel hidden — abuse",
    });
    expect(restoreAudit().metadata).toMatchObject({
      restore: {
        lifted: [],
        putBack: [{ what: "reel", put: "change", by: [], putBack: true, failed: false }],
        reportUpdated: false,
      },
    });
    expect(restoreAudit().after).toMatchObject({ undid: [] });
  });

  it("puts the reel back hidden when the guardian revokes consent while Restore runs, with no controls row", async () => {
    setUp();
    h.db.parental_consents = [{ child_user_id: "kid", status: "approved", updated_at: T_EARLIER }];
    const out = await hideThenRestore((table) => {
      if (table !== "highlight_reels") return;
      h.beforeWrite = null;
      h.db.parental_consents = [{ child_user_id: "kid", status: "revoked", updated_at: T_LATER }];
      for (const r of h.db.highlight_reels) r.hidden_at ??= T_LATER;
    });
    expect(row("highlight_reels", "r-1")?.hidden_at).toBe(new Date(T_MINE).toISOString());
    expect(out.summary).toBe(left(`Nothing undone. ${reelStays(CONSENT_NOT_APPROVED)}`));
    expect(reportNow()?.status).toBe("resolved");
  });

  it("unhides the reel when the guardian's private media setting predates this report's hide", async () => {
    // managed_children gives every minor cohort a controls row with media private; reel_audience shows a 16-17 year
    // old's reels to members whatever it says, so the reel was visible until this report hid it
    setUp();
    h.db.child_controls = [
      { child_user_id: "kid", media_visibility: "private", updated_at: T_EARLIER },
    ];
    h.db.parental_consents = [{ child_user_id: "kid", status: "pending", updated_at: T_EARLIER }];
    at(T_MINE);
    await act("remove_content");
    at(T_LATER);
    expect(await card()).toEqual([]);
    expect((await restore()).summary).toBe("Reel unhidden.");
    expect(row("highlight_reels", "r-1")?.hidden_at).toBeNull();
    expect(reportNow()?.status).toBe("dismissed");
    expect(restoreAudit().after).toMatchObject({ undid: ["reel"] });
  });

  it("holds the reel when the guardian's setting changed at or after this report's hide, or at a time unknown", async () => {
    for (const [controls, consents, why] of [
      // the guardian made the media private after this report hid the reel
      [{ media_visibility: "private", updated_at: T_LATER }, null, GUARDIAN_MADE_MEDIA_PRIVATE],
      // at the same moment
      [{ media_visibility: "private", updated_at: T_MINE }, null, GUARDIAN_MADE_MEDIA_PRIVATE],
      // a controls row whose change time cannot be read
      [{ media_visibility: "private", updated_at: null }, null, GUARDIAN_MADE_MEDIA_PRIVATE],
      // consent withdrawn after the hide, media setting old
      [
        { media_visibility: "private", updated_at: T_EARLIER },
        { status: "revoked", updated_at: T_LATER },
        CONSENT_NOT_APPROVED,
      ],
      [null, { status: "expired", updated_at: "not a time" }, CONSENT_NOT_APPROVED],
    ] as const) {
      resetDb();
      setUp();
      at(T_MINE);
      await act("remove_content");
      h.db.child_controls = controls ? [{ child_user_id: "kid", ...controls }] : [];
      h.db.parental_consents = consents ? [{ child_user_id: "kid", ...consents }] : [];
      at(T_LATER);
      expect(await card()).toEqual([reelStays(why)]);
      expect((await restore()).summary).toBe(left(`Nothing undone. ${reelStays(why)}`));
      expect(row("highlight_reels", "r-1")?.hidden_at).toBe(new Date(T_MINE).toISOString());
      expect(reportNow()?.status).toBe("resolved");
    }
  });

  it("reads the guardian's settings with when they changed, whether the reel is hidden or not", async () => {
    setUp();
    h.db.highlight_reels[0].hidden_at = null;
    h.db.user_reports[0].status = "resolved";
    await restore().catch(() => undefined);
    const controls = h.reads.filter((r) => r.table === "child_controls");
    expect(controls.length).toBe(1);
    expect(h.reads.filter((r) => r.table === "parental_consents").length).toBe(1);
  });
});

describe("the card reads every column the rule needs (finding: the test database ignored select lists)", () => {
  it("leaves out, on the card as in Restore, another report whose last change came before this report's fresh Ban", async () => {
    // the card's read of the account's reports must name reviewed_at, or the stale report counts (fail closed)
    h.db.user_reports = [
      fresh(),
      fresh({
        id: OTHER,
        status: "resolved",
        resolution_notes: "Account banned — months ago",
        reviewed_at: T_EARLIER,
      }),
    ];
    h.db.profiles = [author()];
    at(T_MINE);
    await act("ban");
    at(T_LATER);
    expect(await card()).toEqual([]);
    expect((await restore()).summary).toBe("Ban lifted.");
  });
});

describe("the state a Suspend or Ban replaced (finding: Restore clears a warning this report never issued)", () => {
  it("goes back to 'warned' when the account was warned before this report's Ban, by a report since dismissed", async () => {
    h.db.user_reports = [fresh(), fresh({ id: OTHER })];
    h.db.profiles = [author()];
    at(T_EARLIER);
    await act("warn", OTHER);
    // Dismiss leaves the warning in place
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    expect(profileNow()?.moderation_state).toBe("warned");
    at(T_MINE);
    expect((await act("ban")).summary).toBe("Account banned");
    expect(audits().at(-1)?.after).toMatchObject({
      moderationState: "banned",
      previousState: "warned",
      fresh: true,
    });
    at(T_LATER);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.already));
    expect(await card()).toEqual([stays]);
    expect((await restore()).summary).toBe(`Ban lifted. ${stays}`);
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "warned" });
  });

  it("clears this report's own warning with its own Ban, and a Suspend then a Ban on one report", async () => {
    for (const first of ["warn", "suspend"]) {
      resetDb();
      h.db.user_reports = [fresh()];
      h.db.profiles = [author()];
      at(T_EARLIER);
      await act(first);
      at(T_MINE);
      await act("ban");
      at(T_LATER);
      expect((await restore()).summary).toBe("Ban lifted.");
      expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
    }
  });

  it("keeps a ban state this report's Ban raised over another report's suspension state", async () => {
    // another report's Suspend set 'suspended'; this report's Ban raised it; a superadmin lifted suspended_at
    h.db.user_reports = [fresh(), fresh({ id: OTHER })];
    h.db.profiles = [author()];
    at(T_EARLIER);
    await act("suspend", OTHER);
    at(T_MINE);
    expect((await act("ban")).summary).toBe("Account banned (it was already restricted)");
    expect(audits().at(-1)?.after).toMatchObject({
      moderationState: "banned",
      previousState: "suspended",
    });
    superadminLift();
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    at(T_LATER);
    const out = await restore();
    expect(out.summary).toBe(
      left(`Nothing undone. ${keptSentence(keptState("banned", RESTORE_KEEPS_STATE.already))}`),
    );
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "banned" });
  });

  it("records the state each run replaced, the more restrictive when both wrote one", async () => {
    // an image-upload suspension on a warned account: this Ban raises 'warned'
    h.db.user_reports = [fresh()];
    h.db.profiles = [
      author({
        suspended_at: T_EARLIER,
        suspended_reason: "Abusive image upload",
        moderation_state: "warned",
      }),
    ];
    at(T_MINE);
    await act("ban");
    expect(audits().at(-1)?.after).toMatchObject({
      moderationState: "banned",
      previousState: "warned",
    });
    // once the image suspension is lifted, Restore goes back to 'warned', not 'active'
    superadminLift();
    at(T_LATER);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.already));
    expect((await restore()).summary).toBe(`Ban lifted. ${stays}`);
    expect(profileNow()?.moderation_state).toBe("warned");

    // the second run raises again over a state a Restore reset meanwhile ('active'): 'warned' is kept
    resetDb();
    h.db.user_reports = [fresh()];
    h.db.profiles = [author({ suspended_at: T_EARLIER, suspended_reason: "Abusive image upload" })];
    h.db.profiles[0].moderation_state = "suspended";
    let n = 0;
    h.beforeWrite = (table) => {
      // after the first run's raise (from 'suspended'), the state is reset under it
      if (table === "user_reports" && n++ === 0) profileNow()!.moderation_state = "active";
    };
    at(T_MINE);
    await act("ban");
    expect(audits().at(-1)?.after).toMatchObject({
      moderationState: "banned",
      previousState: "suspended",
    });
  });
});

describe("a report whose own Restore undid its change keeps nothing (finding: a report left as it is still counts)", () => {
  /** This reel report warns, then hides the reel; the guardian holds the reel, so its Restore leaves it as it is. */
  const warnHideRestore = async () => {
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
    await act("remove_content");
    at(T_LATER);
    expect((await restore()).summary).toBe(
      left(`Warning cleared. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`),
    );
    expect(reportNow()).toMatchObject({
      status: "resolved",
      resolution_notes: "Reel hidden — abuse",
    });
    expect(restoreAudit().after).toMatchObject({ undid: ["warning"] });
  };
  const kid = () => row("profiles", "kid");

  it("does not bring back the warning its own Restore cleared when another report's ban is lifted", async () => {
    await warnHideRestore();
    at(T_LAST);
    await act("ban", OTHER);
    expect(await card(OTHER)).toEqual([]);
    expect((await restore(OTHER)).summary).toBe("Ban lifted.");
    expect(kid()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("counts again once the report changes after its Restore (a new Warn)", async () => {
    await warnHideRestore();
    at(T_LAST);
    await act("warn");
    await act("ban", OTHER);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [ME]));
    expect((await restore(OTHER)).summary).toBe(`Ban lifted. ${stays}`);
    expect(kid()?.moderation_state).toBe("warned");
  });

  it("no longer refuses another report's Restore once its own Restore lifted its ban", async () => {
    // this reel report banned the player and hid the reel; its Restore lifts the ban, the guardian holds the reel
    h.db.profiles = [author({ id: "kid" })];
    h.db.highlight_reels = [{ id: "r-1", title: "R", hidden_at: null, user_id: "kid" }];
    h.db.child_controls = [{ child_user_id: "kid", media_visibility: "private", updated_at: null }];
    h.db.user_reports = [
      fresh({ subject_type: "reel", reel_id: "r-1", reported_id: "kid" }),
      fresh({ id: OTHER, reported_id: "kid" }),
    ];
    at(T_EARLIER);
    await act("ban");
    at(T_MINE);
    await act("remove_content");
    at(T_LATER);
    expect((await restore()).summary).toBe(
      left(`Ban lifted. ${reelStays(GUARDIAN_MADE_MEDIA_PRIVATE)}`),
    );
    expect(restoreAudit().after).toMatchObject({ undid: ["account"] });
    // a superadmin suspends the player, and another report's Ban raises the state over that suspension: it found the
    // account restricted, so every other report counts, however old; the superadmin then lifts the suspension
    Object.assign(kid()!, { suspended_at: T_LAST, suspended_reason: "Abusive image upload" });
    at(T_LAST);
    expect((await act("ban", OTHER)).summary).toBe("Account banned (it was already restricted)");
    Object.assign(kid()!, { suspended_at: null, suspended_reason: null });
    // this report's Ban entry no longer keeps the state, since its own Restore lifted that ban
    expect((await restore(OTHER)).summary).toBe("Ban lifted.");
    expect(kid()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("leaves a warning another report issued after its own Restore cleared its own", async () => {
    await warnHideRestore();
    // another report warns, and is dismissed (Dismiss leaves the warning in place)
    at(T_LAST);
    await act("warn", OTHER);
    await setReportStatus({ data: { reportId: OTHER, status: "dismissed" } });
    // the guardian's hold ends: this report's Restore unhides its reel, and the warning is not its own any more
    h.db.child_controls = [
      { child_user_id: "kid", media_visibility: "teammates", updated_at: T_LAST },
    ];
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport));
    expect((await restore()).summary).toBe(`Reel unhidden. ${stays}`);
    expect(kid()?.moderation_state).toBe("warned");
    expect(row("highlight_reels", "r-1")?.hidden_at).toBeNull();
  });

  it("still counts when its Restore's time is not after its last change", async () => {
    await warnHideRestore();
    // the report was updated after its Restore (a status change with notes)
    at(T_LAST);
    await setReportStatus({
      data: { reportId: ME, status: "resolved", notes: "Warning issued — again" },
    });
    await act("ban", OTHER);
    const stays = keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [ME]));
    expect((await restore(OTHER)).summary).toBe(`Ban lifted. ${stays}`);
  });
});
