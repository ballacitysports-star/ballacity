import { describe, expect, it } from "vitest";

/**
 * The Restore rule (owner decisions 2026-11-28 a and b), pure: which change a report owns (its audit entries record what
 * its own actions wrote), which other reports keep it, and the words the summary, a refusal and the queue card use. A
 * change only a report's notes and reviewed_at tie to it (an action taken before actions recorded what they wrote) is
 * kept for a superadmin, never undone (owner decision 2026-11-29, olderAction). moderation.functions.restore.test.ts and
 * moderation.functions.post-reports.test.ts run the same rule through the server functions.
 */

import {
  ACTION_NOTHING_RECORDED,
  ACTION_NOT_RECORDED,
  ACTION_NOT_RESOLVED,
  ACTION_REPORT_CHANGED,
  ACTION_RESOLVE_UNKNOWN,
  ACTION_SUMMARY,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  HOST_HIDE_STAYS,
  MESSAGE_STAYS_REMOVED,
  NO_REEL_SCREEN,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  RESTORE_READ_FAILED,
  RESTORE_REFUSED_PREFIX,
  accountRestoreBlocker,
  contentRestoreBlocker,
  OWN_STATE_NEXT,
  keptAccount,
  keptAfter,
  keptOlderAccount,
  keptOwnState,
  keptSentence,
  keptState,
  keptWarning,
  notesClaimAccountAction,
  olderAccountNext,
  otherAccountReports,
  otherContentReports,
  otherWarningReports,
  ownHides,
  ownStateWrite,
  ownSuspensions,
  ownWarnings,
  planRestore,
  reportActionFromAudit,
  restoreKeeps,
  restoreMessageShownAsIs,
  restoreRefusal,
  restoreSummary,
  restoreTouches,
  stateKeptReason,
  stateOwnership,
  stateWrittenSince,
  suspensionOwnership,
  timestampMicros,
  undoneLabel,
  warningRestoreBlocker,
  type ContentTarget,
  type ReportAction,
  type RestoreFacts,
  type RestoreKept,
  type RestoreStep,
  CONSENT_NOT_APPROVED,
  RESTORE_RECHECK_FAILED,
  accountBlockers,
  contentBlockers,
  hostHideStays,
  keptPutBack,
  stepsToPutBack,
  warningBlockers,
} from "@/lib/moderation-restore";

/** An earlier moment: a superadmin's hide or suspension, or another report's action, before this report's. */
const T_EARLIER = "2026-11-27T09:00:00.789+00:00";
/** This report's action: the value it wrote and its reviewed_at as PostgREST returns them, from one `now`. */
const T_MINE = "2026-11-27T11:00:00.123+00:00";
/** A later moment: a superadmin's or another moderator's hide, or a later change to this report. */
const T_LATER = "2026-11-27T12:30:00.456+00:00";

const MINE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

const act = (reportId: string, action: string, over: Partial<ReportAction> = {}): ReportAction => ({
  reportId,
  action,
  hiddenAt: null,
  suspendedAt: null,
  createdAt: T_MINE,
  ...over,
});

/** This report's own Remove content as an action records it now: the hide it wrote. */
const hid = (at = T_MINE, reportId = MINE_ID) =>
  act(reportId, "content.remove", { hiddenAt: at, createdAt: at });

/** This report's own Suspend or Ban as an action records it now, on an account nobody had restricted. */
const restricted = (action = "user.ban", at = T_MINE, reportId = MINE_ID) =>
  act(reportId, action, {
    suspendedAt: at,
    moderationState: action === "user.ban" ? "banned" : "suspended",
    previousState: "active",
    fresh: true,
    actedAt: at,
    createdAt: at,
  });

const facts = (over: Partial<RestoreFacts> = {}): RestoreFacts => ({
  reportId: MINE_ID,
  subjectType: "user",
  resolutionNotes: null,
  reviewedAt: T_MINE,
  account: null,
  accountReports: [],
  actions: [],
  content: [],
  messageRemoved: false,
  ...over,
});

describe("content: the hide on a game, reel or post", () => {
  describe.each(["post", "game", "reel"] as const)("a %s", (target) => {
    const summary = ACTION_SUMMARY[target];
    const WHY = RESTORE_KEEPS[target];
    const own: Parameters<typeof contentRestoreBlocker>[0] = {
      target,
      subjectType: target,
      resolutionNotes: `${summary} — abuse`,
      reviewedAt: T_MINE,
      hiddenAt: T_MINE,
      ownHides: [] as string[],
      otherReports: 0,
    };
    const block = (over: Partial<typeof own>) => contentRestoreBlocker({ ...own, ...over });

    it("lets Restore unhide this report's own hide (by its audit entry), while no other report keeps it", () => {
      expect(block({ ownHides: [T_MINE] })).toBeNull();
      expect(block({ ownHides: [T_MINE], resolutionNotes: summary })).toBeNull();
      expect(block({ ownHides: [T_MINE], otherReports: 1 })).toBe("otherReport");
      expect(block({ resolutionNotes: "Warning issued" })).toBe("notThisReport");
      expect(block({ resolutionNotes: null })).toBe("notThisReport");
      // only the summary alone or "<summary> — …" is this report's own Remove content
      expect(block({ resolutionNotes: `${summary}x` })).toBe("changedSince");
    });

    it("keeps a hide only its notes and reviewed_at tie to this report, for a superadmin, even while another report keeps it (owner decision 2026-11-29)", () => {
      // an older action: its notes are its Remove content's and the hide is exactly its reviewed_at, but no audit entry
      // records the hide, so Restore never undoes it (it used to, as main does)
      expect(block({})).toBe("olderAction");
      expect(block({ resolutionNotes: summary })).toBe("olderAction");
      // kept, not refused: dismissing the other report would not let Restore undo it
      expect(block({ otherReports: 1 })).toBe("olderAction");
      // an entry of its own Remove content from before hides were recorded does not record the hide either
      expect(block({ ownRemovals: [act(MINE_ID, "content.remove")] })).toBe("olderAction");
      // an audit entry that recorded exactly the hide is ownership, whatever the notes say
      expect(block({ ownHides: ["2026-11-27T11:00:00.123Z"] })).toBeNull();
    });

    it("owns only the content the report is about", () => {
      expect(block({ subjectType: "user" })).toBe("notThisReport");
      const elsewhere = (["post", "game", "reel"] as const).find((t) => t !== target)!;
      expect(block({ subjectType: elsewhere })).toBe("notThisReport");
      expect(block({ subjectType: "user", ownHides: [T_MINE] })).toBe("notThisReport");
    });

    it("judges ownership first: another report is the reason only for a hide this report owns", () => {
      // a weak report that hid nothing: the reason is that, not the other report (Restore leaves it as it is)
      expect(block({ resolutionNotes: null, otherReports: 2 })).toBe("notThisReport");
      expect(block({ hiddenAt: T_LATER, otherReports: 1 })).toBe("changedSince");
    });

    it("knows this report's own hide from its audit entry, after any later change to the report", () => {
      const later = { resolutionNotes: "Warning issued — x", reviewedAt: T_LATER };
      expect(block({ ...later, ownHides: ["2026-11-27T11:00:00.123Z"] })).toBeNull();
      expect(block({ ...later, ownHides: [T_EARLIER, T_MINE], otherReports: 1 })).toBe(
        "otherReport",
      );
      // its audit entry says it hid the content at another moment: hidden again since
      expect(block({ ...later, ownHides: [T_EARLIER] })).toBe("changedSince");
      expect(block({ ...later, ownHides: ["2026-11-27T11:00:00.123001+00:00"] })).toBe(
        "changedSince",
      );
    });

    it("never owns a hide that was there before this report's Remove content", () => {
      const already = { post: "Post", game: "Game", reel: "Reel" }[target];
      expect(block({ resolutionNotes: `${already} already hidden — abuse` })).toBe("already");
    });

    it("keeps content hidden whose hide is not exactly this report's reviewed_at", () => {
      expect(block({ hiddenAt: T_LATER })).toBe("changedSince");
      expect(block({ reviewedAt: T_LATER })).toBe("changedSince");
      // a microsecond apart is not the same `now`
      expect(block({ hiddenAt: "2026-11-27T11:00:00.123001+00:00" })).toBe("changedSince");
      expect(block({ reviewedAt: null })).toBe("changedSince");
      expect(block({ hiddenAt: "not a time", reviewedAt: "not a time" })).toBe("changedSince");
      // the same instant however PostgREST or toISOString spells it: tied by its notes only, kept for a superadmin
      expect(block({ reviewedAt: "2026-11-27T11:00:00.123Z" })).toBe("olderAction");
    });

    it("says nothing before Restore about content that is not hidden", () => {
      const card = (hiddenAt: string | null, resolutionNotes: string | null) =>
        restoreKeeps(
          facts({
            subjectType: target,
            resolutionNotes,
            content: [{ target, hiddenAt, reports: [] }],
          }),
        );
      expect(card(null, null)).toEqual([]);
      expect(card(T_LATER, `${summary} — abuse`)).toEqual([
        keptSentence({ target, state: "hidden", why: WHY.changedSince }),
      ]);
    });
  });

  it("does not take a hide's notes for a suspension, or one target's for another's", () => {
    const own = {
      target: "game" as const,
      subjectType: "game",
      resolutionNotes: "Account banned — abuse",
      reviewedAt: T_MINE,
      hiddenAt: T_MINE,
      ownHides: [],
      otherReports: 0,
    };
    expect(contentRestoreBlocker(own)).toBe("notThisReport");
    expect(
      contentRestoreBlocker({
        ...own,
        target: "reel",
        subjectType: "reel",
        resolutionNotes: "Game hidden",
      }),
    ).toBe("notThisReport");
    expect(contentRestoreBlocker({ ...own, resolutionNotes: "Game hidden" })).toBe("olderAction");
    expect(
      contentRestoreBlocker({ ...own, resolutionNotes: "Game hidden", ownHides: [T_MINE] }),
    ).toBeNull();
    expect(
      accountRestoreBlocker({
        resolutionNotes: "Game hidden",
        reviewedAt: T_MINE,
        suspendedAt: T_MINE,
        ownSuspensions: [],
        otherReports: 0,
      }),
    ).toBe("notThisReport");
  });

  it("counts the other reports that keep a hide: acted on, or not dismissed and chose Remove content", () => {
    const row = (id: string, status: string, notes: string | null = null) => ({
      id,
      status,
      resolution_notes: notes,
    });
    const count = (
      target: ContentTarget,
      rows: ReturnType<typeof row>[],
      actions = [] as ReportAction[],
    ) => otherContentReports(target, rows, actions, MINE_ID);
    expect(count("post", [row(OTHER_ID, "resolved", "duplicate")])).toBe(1);
    expect(count("post", [row(OTHER_ID, "actioned")])).toBe(1);
    expect(count("post", [row(OTHER_ID, "escalated", "Post hidden — x")])).toBe(1);
    expect(count("post", [row(OTHER_ID, "open", "Post already hidden")])).toBe(1);
    expect(count("game", [row(OTHER_ID, "escalated", "Game already hidden — x")])).toBe(1);
    expect(count("reel", [row(OTHER_ID, "investigating", "Reel hidden")])).toBe(1);
    expect(count("post", [row(OTHER_ID, "investigating")], [act(OTHER_ID, "content.remove")])).toBe(
      1,
    );
    // never this report, a dismissed one, an open one that chose nothing, or another target's summary
    expect(count("post", [row(MINE_ID, "resolved", "Post hidden")])).toBe(0);
    expect(
      count("post", [row(OTHER_ID, "dismissed", "Post hidden")], [act(OTHER_ID, "content.remove")]),
    ).toBe(0);
    expect(
      count(
        "post",
        [row(OTHER_ID, "new"), row(OTHER_ID, "escalated", "Warning issued")],
        [act(OTHER_ID, "user.warn"), act(MINE_ID, "content.remove")],
      ),
    ).toBe(0);
    expect(count("game", [row(OTHER_ID, "escalated", "Reel hidden — x")])).toBe(0);
  });

  it("reads a report's own hides from its audit entries", () => {
    const actions = [
      act(MINE_ID, "content.remove", { hiddenAt: T_MINE }),
      act(MINE_ID, "content.remove"),
      act(MINE_ID, "user.ban", { hiddenAt: T_LATER }),
      act(OTHER_ID, "content.remove", { hiddenAt: T_LATER }),
    ];
    expect(ownHides(actions, MINE_ID)).toEqual([T_MINE]);
  });
});

describe("the account", () => {
  const ownBan = {
    resolutionNotes: "Account banned — abuse",
    reviewedAt: T_MINE,
    suspendedAt: T_MINE,
    ownSuspensions: [] as string[],
    otherReports: 0,
  };

  it("lifts this report's own, unchanged ban or suspension (by its audit entry)", () => {
    const audited = { ...ownBan, ownSuspensions: [T_MINE] };
    expect(suspensionOwnership(audited)).toBe("audit");
    expect(accountRestoreBlocker(audited)).toBeNull();
    expect(accountRestoreBlocker({ ...audited, resolutionNotes: "Account suspended" })).toBeNull();
    expect(
      accountRestoreBlocker({ ...audited, suspendedAt: "2026-11-27T11:00:00.123Z" }),
    ).toBeNull();
    expect(accountRestoreBlocker({ ...audited, otherReports: 1 })).toBe("otherReport");
  });

  it("keeps a ban or suspension only its notes and reviewed_at tie to this report, for a superadmin (owner decision 2026-11-29)", () => {
    // an older action: no audit entry records the suspended_at, so Restore never lifts it (it used to, as main does)
    expect(suspensionOwnership(ownBan)).toBe("notes");
    expect(accountRestoreBlocker(ownBan)).toBe("olderAction");
    expect(accountRestoreBlocker({ ...ownBan, resolutionNotes: "Account suspended" })).toBe(
      "olderAction",
    );
    expect(accountRestoreBlocker({ ...ownBan, suspendedAt: "2026-11-27T11:00:00.123Z" })).toBe(
      "olderAction",
    );
    // kept, not refused: dismissing the other report would not let Restore lift it
    expect(accountRestoreBlocker({ ...ownBan, otherReports: 1 })).toBe("olderAction");
    // only the summary alone or "<summary> — …" says this report's own Suspend or Ban made it
    expect(suspensionOwnership({ ...ownBan, resolutionNotes: "Account bannedx" })).toBeNull();
    for (const notes of [
      null,
      "Post hidden — abuse",
      "Warning issued",
      "Ban lifted.",
      "account banned",
    ]) {
      expect(accountRestoreBlocker({ ...ownBan, resolutionNotes: notes })).toBe("notThisReport");
    }
    expect(accountRestoreBlocker({ ...ownBan, suspendedAt: T_LATER })).toBe("changedSince");
    expect(accountRestoreBlocker({ ...ownBan, reviewedAt: T_LATER })).toBe("changedSince");
    expect(accountRestoreBlocker({ ...ownBan, suspendedAt: null })).toBe("changedSince");
  });

  it("gives the reason from its own Suspend and Ban entries before its notes, which a later action rewrote", () => {
    const notOwned = { ...ownBan, resolutionNotes: "Post hidden — abuse", suspendedAt: T_EARLIER };
    const recorded = act(MINE_ID, "user.ban", {
      fresh: false,
      actedAt: T_MINE,
      summary: "Account banned (it was already restricted)",
    });
    const wroteSuspension: ReportAction = { ...recorded, suspendedAt: T_MINE };
    // it found the account suspended already
    expect(accountRestoreBlocker({ ...notOwned, ownAccountActions: [recorded] })).toBe("already");
    // recorded entries that wrote no suspended_at, whatever the notes say now
    expect(
      accountRestoreBlocker({
        ...notOwned,
        resolutionNotes: "Account suspended — x",
        ownAccountActions: [recorded, { ...recorded, summary: "Account suspended" }],
      }),
    ).toBe("already");
    // it wrote a suspended_at that is not there any more, even under notes that say it found it restricted
    for (const notes of ["Post hidden — abuse", "Account banned (it was already restricted) — x"]) {
      expect(
        accountRestoreBlocker({
          ...notOwned,
          resolutionNotes: notes,
          ownSuspensions: [T_MINE],
          ownAccountActions: [wroteSuspension],
        }),
      ).toBe("changedSince");
    }
    // an entry recorded before actions recorded their writes cannot say
    expect(
      accountRestoreBlocker({ ...notOwned, ownAccountActions: [act(MINE_ID, "user.ban")] }),
    ).toBe("changedSince");
    expect(accountRestoreBlocker({ ...notOwned, ownAccountActions: [] })).toBe("notThisReport");
  });

  it("judges ownership first: another report is the reason only for a suspension this report owns", () => {
    expect(accountRestoreBlocker({ ...ownBan, resolutionNotes: null, otherReports: 2 })).toBe(
      "notThisReport",
    );
    expect(accountRestoreBlocker({ ...ownBan, suspendedAt: T_LATER, otherReports: 1 })).toBe(
      "changedSince",
    );
  });

  it("never owns a suspension that was there before this report's Suspend or Ban, even at its timestamp", () => {
    for (const notes of [
      "Account banned (it was already restricted) — abuse",
      "Account suspended (it was already restricted)",
    ]) {
      expect(suspensionOwnership({ ...ownBan, resolutionNotes: notes })).toBeNull();
      expect(accountRestoreBlocker({ ...ownBan, resolutionNotes: notes })).toBe("already");
    }
  });

  it("knows this report's own suspension from its audit entry, after any later change to the report", () => {
    const later = { ...ownBan, resolutionNotes: "Post hidden", reviewedAt: T_LATER };
    expect(suspensionOwnership({ ...later, ownSuspensions: ["2026-11-27T11:00:00.123Z"] })).toBe(
      "audit",
    );
    expect(accountRestoreBlocker({ ...later, ownSuspensions: [T_MINE] })).toBeNull();
    expect(accountRestoreBlocker({ ...later, ownSuspensions: [T_EARLIER] })).toBe("changedSince");
    expect(
      suspensionOwnership({ ...later, ownSuspensions: [T_MINE], suspendedAt: null }),
    ).toBeNull();
  });

  it("counts another report's claim whether or not it says it was already restricted", () => {
    expect(notesClaimAccountAction("Account banned — spam")).toBe(true);
    expect(notesClaimAccountAction("Account suspended")).toBe(true);
    expect(notesClaimAccountAction("Account banned (it was already restricted)")).toBe(true);
    expect(notesClaimAccountAction("Game hidden")).toBe(false);
    expect(notesClaimAccountAction(null)).toBe(false);
  });

  it("counts the other reports, not dismissed, that suspended or banned the account or chose to", () => {
    const row = (
      id: string,
      status: string,
      notes: string | null,
      reviewed_at: string | null = T_LATER,
    ) => ({
      id,
      status,
      resolution_notes: notes,
      reviewed_at,
    });
    const count = (rows: ReturnType<typeof row>[], actions: ReportAction[] = []) =>
      otherAccountReports(rows, actions, MINE_ID, null);
    expect(count([row(OTHER_ID, "resolved", "Account suspended — spam")])).toBe(1);
    expect(count([row(OTHER_ID, "escalated", "Account banned (it was already restricted)")])).toBe(
      1,
    );
    expect(count([row(OTHER_ID, "open", "Warning issued")], [act(OTHER_ID, "user.ban")])).toBe(1);
    expect(
      count([row(OTHER_ID, "resolved", "Accountability note")], [act(OTHER_ID, "user.warn")]),
    ).toBe(0);
    expect(count([row(OTHER_ID, "dismissed", "Account banned")], [act(OTHER_ID, "user.ban")])).toBe(
      0,
    );
    expect(count([row(MINE_ID, "resolved", "Account banned")])).toBe(0);
  });

  it("leaves out another report whose last change was before this report's own new suspension", () => {
    const row = (reviewed_at: string | null) => ({
      id: OTHER_ID,
      status: "resolved",
      resolution_notes: "Account banned — old",
      reviewed_at,
    });
    expect(otherAccountReports([row(T_EARLIER)], [], MINE_ID, T_MINE)).toBe(0);
    // without `since` (owned by notes only) it counts, however old
    expect(otherAccountReports([row(T_EARLIER)], [], MINE_ID, null)).toBe(1);
    expect(otherAccountReports([row(T_LATER)], [], MINE_ID, T_MINE)).toBe(1);
    expect(otherAccountReports([row(T_MINE)], [], MINE_ID, T_MINE)).toBe(1);
    expect(otherAccountReports([row(null)], [], MINE_ID, T_MINE)).toBe(1);
    expect(otherAccountReports([row("not a time")], [], MINE_ID, T_MINE)).toBe(1);
    // a later audit entry of its own Suspend or Ban counts, whatever its reviewed_at
    expect(
      otherAccountReports(
        [row(T_EARLIER)],
        [act(OTHER_ID, "user.ban", { createdAt: T_LATER })],
        MINE_ID,
        T_MINE,
      ),
    ).toBe(1);
    expect(
      otherAccountReports(
        [row(T_EARLIER)],
        [act(OTHER_ID, "user.warn", { createdAt: T_LATER })],
        MINE_ID,
        T_MINE,
      ),
    ).toBe(0);
  });

  it("reads a report's own suspensions from its audit entries", () => {
    const actions = [
      act(MINE_ID, "user.ban", { suspendedAt: T_MINE }),
      act(MINE_ID, "user.suspend", { suspendedAt: T_LATER }),
      act(MINE_ID, "user.suspend"),
      act(MINE_ID, "content.remove", { suspendedAt: T_EARLIER }),
      act(OTHER_ID, "user.ban", { suspendedAt: T_EARLIER }),
    ];
    expect(ownSuspensions(actions, MINE_ID)).toEqual([T_MINE, T_LATER]);
  });
});

describe("the warning", () => {
  it("clears a warning only this report issued", () => {
    const block = (resolutionNotes: string, ownWarnings: number, otherReports: number) =>
      warningRestoreBlocker({ resolutionNotes, ownWarnings, otherReports });
    expect(block("Warning issued — x", 0, 0)).toBeNull();
    expect(block("Post hidden", 1, 0)).toBeNull();
    expect(block("Post hidden", 0, 0)).toBe("notThisReport");
    expect(block("Warning issued", 1, 1)).toBe("otherReport");
  });

  it("never owns a warning its own Warn did not write (finding: a Warn on a banned author)", () => {
    // its notes say the account was already restricted, and its audit entry records no state written
    expect(
      warningRestoreBlocker({
        resolutionNotes: "Warning issued (it was already restricted) — x",
        ownWarnings: 0,
        otherReports: 0,
      }),
    ).toBe("notThisReport");
    expect(
      warningRestoreBlocker({
        resolutionNotes: "Warning issuedx",
        ownWarnings: 0,
        otherReports: 0,
      }),
    ).toBe("notThisReport");
    expect(
      warningRestoreBlocker({ resolutionNotes: "Warning issued", ownWarnings: 0, otherReports: 0 }),
    ).toBeNull();
    expect(
      ownWarnings(
        [
          act(MINE_ID, "user.warn", { actedAt: T_MINE }),
          act(MINE_ID, "user.warn", { actedAt: T_MINE, moderationState: "suspended" }),
        ],
        MINE_ID,
      ),
    ).toBe(0);
    // one that wrote it, or one recorded before Warn recorded its writes, counts
    expect(
      ownWarnings(
        [
          act(MINE_ID, "user.warn", { actedAt: T_LATER, moderationState: "warned" }),
          act(MINE_ID, "user.warn"),
        ],
        MINE_ID,
      ),
    ).toBe(2);
    // a report that chose Warn still counts as another report's warning (it keeps 'warned' for Restore to put back)
    expect(
      otherWarningReports(
        [
          {
            id: OTHER_ID,
            status: "resolved",
            resolution_notes: "Warning issued (it was already restricted)",
          },
        ],
        [act(OTHER_ID, "user.warn", { actedAt: T_MINE })],
        MINE_ID,
      ),
    ).toBe(1);
    // and planRestore keeps a warning this report's no-op Warn did not write
    const p = planRestore(
      facts({
        resolutionNotes: "Warning issued (it was already restricted) — x",
        account: { suspendedAt: null, moderationState: "warned" },
        actions: [act(MINE_ID, "user.warn", { actedAt: T_MINE })],
      }),
    );
    expect(p.steps).toEqual([]);
    expect(p.keeps).toEqual([keptWarning(RESTORE_KEEPS_WARNING.notThisReport)]);
  });

  it("counts the other reports, not dismissed, that warned the account", () => {
    const row = (id: string, status: string, notes: string | null) => ({
      id,
      status,
      resolution_notes: notes,
    });
    expect(
      otherWarningReports([row(OTHER_ID, "resolved", "Warning issued — x")], [], MINE_ID),
    ).toBe(1);
    expect(
      otherWarningReports(
        [row(OTHER_ID, "escalated", "Post hidden")],
        [act(OTHER_ID, "user.warn")],
        MINE_ID,
      ),
    ).toBe(1);
    expect(
      otherWarningReports(
        [row(OTHER_ID, "dismissed", "Warning issued")],
        [act(OTHER_ID, "user.warn")],
        MINE_ID,
      ),
    ).toBe(0);
    expect(otherWarningReports([row(MINE_ID, "resolved", "Warning issued")], [], MINE_ID)).toBe(0);
    expect(
      otherWarningReports(
        [row(OTHER_ID, "resolved", "Account banned")],
        [act(OTHER_ID, "user.ban")],
        MINE_ID,
      ),
    ).toBe(0);
    expect(
      ownWarnings(
        [act(MINE_ID, "user.warn"), act(MINE_ID, "user.ban"), act(OTHER_ID, "user.warn")],
        MINE_ID,
      ),
    ).toBe(1);
  });
});

describe("the moderation state, once suspended_at is cleared (a superadmin's lift leaves it)", () => {
  /** A Suspend or Ban that records what it wrote. */
  const wrote = (
    reportId: string,
    at: string,
    over: Partial<ReportAction> = {},
    action = "user.ban",
  ) =>
    act(reportId, action, {
      moderationState: action === "user.ban" ? "banned" : "suspended",
      fresh: true,
      actedAt: at,
      createdAt: at,
      ...over,
    });

  it("owns the state its own latest Suspend or Ban wrote, while nothing else may have written it since", () => {
    const ban = wrote(MINE_ID, T_MINE);
    expect(stateOwnership([ban], MINE_ID, "banned")).toBe(ban);
    // not a state it did not write, nor one that is not restricted
    expect(stateOwnership([ban], MINE_ID, "suspended")).toBeNull();
    expect(stateOwnership([ban], MINE_ID, "warned")).toBeNull();
    expect(stateOwnership([ban], MINE_ID, "active")).toBeNull();
    expect(stateOwnership([ban], OTHER_ID, "banned")).toBeNull();
    // its latest one counts: a Suspend after its Ban (once the ban was lowered) owns 'suspended'
    const later = wrote(MINE_ID, T_LATER, {}, "user.suspend");
    expect(stateOwnership([ban, later], MINE_ID, "suspended")).toBe(later);
    expect(stateOwnership([later, ban], MINE_ID, "banned")).toBeNull();
    // a Warn never writes a restricted state
    expect(
      stateOwnership([ban, act(OTHER_ID, "user.warn", { createdAt: T_LATER })], MINE_ID, "banned"),
    ).toBe(ban);
  });

  it("never owns it when another Suspend or Ban may have written it since", () => {
    const ban = wrote(MINE_ID, T_MINE);
    // one that does not record what it wrote (recorded before this was)
    expect(
      stateOwnership([ban, act(OTHER_ID, "user.ban", { createdAt: T_LATER })], MINE_ID, "banned"),
    ).toBeNull();
    // one that recorded a state it wrote
    expect(
      stateOwnership([ban, wrote(OTHER_ID, T_LATER, { fresh: false })], MINE_ID, "banned"),
    ).toBeNull();
    // at the same moment, or with no time, counts too
    expect(
      stateOwnership(
        [ban, act(OTHER_ID, "user.suspend", { createdAt: T_MINE })],
        MINE_ID,
        "banned",
      ),
    ).toBeNull();
    expect(
      stateOwnership([ban, act(OTHER_ID, "user.suspend", { createdAt: null })], MINE_ID, "banned"),
    ).toBeNull();
    // its own unrecorded entry after it counts as well
    expect(
      stateOwnership([ban, act(MINE_ID, "user.ban", { createdAt: T_LATER })], MINE_ID, "banned"),
    ).toBeNull();
    // one before it does not; nor one that recorded its writes and wrote no state
    expect(
      stateOwnership(
        [
          ban,
          act(OTHER_ID, "user.ban", { createdAt: T_EARLIER }),
          act(OTHER_ID, "user.ban", { actedAt: T_LATER, createdAt: T_LATER }),
        ],
        MINE_ID,
        "banned",
      ),
    ).toBe(ban);
    expect(stateWrittenSince([ban], ban, T_MINE)).toBe(false);
    expect(stateWrittenSince([ban, act(OTHER_ID, "user.ban")], ban, null)).toBe(true);
  });

  it("cannot tell its latest state write when one of them has no time", () => {
    const ban = wrote(MINE_ID, T_MINE);
    expect(
      ownStateWrite([ban, wrote(MINE_ID, T_LATER, { actedAt: null, createdAt: null })], MINE_ID),
    ).toBeNull();
    expect(ownStateWrite([act(MINE_ID, "user.ban")], MINE_ID)).toBeNull();
    expect(ownStateWrite([ban, act(MINE_ID, "user.ban", { createdAt: T_LATER })], MINE_ID)).toBe(
      ban,
    );
  });

  it("says why it keeps the state, in words true for what it knows", () => {
    const reason = (actions: ReportAction[], notes: string | null = null) =>
      stateKeptReason({ resolutionNotes: notes, actions, reportId: MINE_ID });
    expect(reason([wrote(MINE_ID, T_MINE)])).toBe(RESTORE_KEEPS_STATE.changedSince);
    expect(reason([act(MINE_ID, "user.ban", { actedAt: T_MINE })])).toBe(
      RESTORE_KEEPS_STATE.already,
    );
    expect(reason([act(MINE_ID, "user.ban")])).toBe(RESTORE_KEEPS_STATE.unknown);
    expect(reason([], "Account banned — x")).toBe(RESTORE_KEEPS_STATE.unknown);
    expect(reason([act(OTHER_ID, "user.ban", { actedAt: T_MINE })], "Post hidden")).toBe(
      RESTORE_KEEPS_STATE.notThisReport,
    );
  });

  describe("what planRestore does with the account", () => {
    const plan = (account: { suspendedAt: string | null; moderationState: string }, over = {}) =>
      planRestore(
        facts({
          resolutionNotes: "Account banned — abuse",
          account: { ...account, suspendedReason: account.suspendedAt ? "abuse" : null },
          actions: [wrote(MINE_ID, T_MINE, { suspendedAt: T_MINE })],
          ...over,
        }),
      );
    const old = (reviewed_at: string) => ({
      id: OTHER_ID,
      status: "resolved",
      resolution_notes: "Account banned — old",
      reviewed_at,
    });
    const lifted = { suspendedAt: null, moderationState: "banned" };

    it("resets the state its own fresh Ban set, and leaves out reports from before it", () => {
      expect(plan(lifted)).toEqual({
        steps: [
          {
            target: "account",
            state: "banned",
            changedAt: null,
            reason: null,
            resetState: true,
            to: "active",
            since: T_MINE,
            stateStays: null,
          },
        ],
        keeps: [],
        refusals: [],
      });
      expect(plan(lifted, { accountReports: [old(T_EARLIER)] }).steps).toHaveLength(1);
      expect(plan(lifted, { accountReports: [old(T_LATER)] }).refusals).toEqual([
        { ...keptAccount("banned", RESTORE_KEEPS.account.otherReport), by: [OTHER_ID] },
      ]);
      expect(undoneLabel(plan(lifted).steps[0])).toBe("ban lifted");
    });

    it("counts every other report when an action it owns by found the account restricted", () => {
      const raised = [wrote(MINE_ID, T_MINE, { fresh: false })];
      expect(plan(lifted, { actions: raised, accountReports: [old(T_EARLIER)] }).refusals).toEqual([
        { ...keptAccount("banned", RESTORE_KEEPS.account.otherReport), by: [OTHER_ID] },
      ]);
      // its fill on top of its own earlier fresh Ban: one of the two found it restricted
      const both = [
        wrote(MINE_ID, T_EARLIER),
        act(MINE_ID, "user.ban", {
          suspendedAt: T_MINE,
          fresh: false,
          actedAt: T_MINE,
          createdAt: T_MINE,
        }),
      ];
      const filled = { suspendedAt: T_MINE, moderationState: "banned" };
      expect(
        plan(filled, { actions: both, accountReports: [old("2026-11-26T09:00:00Z")] }).refusals,
      ).toHaveLength(1);
      expect(plan(filled, { actions: both }).steps).toMatchObject([
        { target: "account", changedAt: T_MINE, resetState: true, since: null },
      ]);
    });

    it("clears a suspended_at it owns, and keeps a state it did not set (saying why, after the lift)", () => {
      const fill = [
        act(MINE_ID, "user.suspend", {
          suspendedAt: T_MINE,
          fresh: false,
          actedAt: T_MINE,
          createdAt: T_MINE,
        }),
      ];
      const p = plan({ suspendedAt: T_MINE, moderationState: "banned" }, { actions: fill });
      expect(p.steps).toEqual([
        {
          target: "account",
          state: "banned",
          changedAt: T_MINE,
          reason: "abuse",
          resetState: false,
          to: "banned",
          since: null,
          stateStays: RESTORE_KEEPS_STATE.already,
        },
      ]);
      expect(undoneLabel(p.steps[0])).toBe("suspension lifted");
      expect(keptAfter(p.steps[0])).toEqual([keptState("banned", RESTORE_KEEPS_STATE.already)]);
      // nothing more to say once the state is not restricted, and no warning put back for a state it never set
      const warned = plan({ suspendedAt: T_MINE, moderationState: "warned" }, { actions: fill });
      expect(warned.steps[0]).toMatchObject({ resetState: false, stateStays: null });
      expect(keptAfter(warned.steps[0])).toEqual([]);
      expect(
        stepsToPutBack(
          [{ ...warned.steps[0], to: "active" } as RestoreStep],
          facts({
            accountReports: [{ id: OTHER_ID, status: "new", resolution_notes: "Warning issued" }],
          }),
        ),
      ).toEqual([]);
    });

    it("keeps a suspension that is not its own, and the state with it", () => {
      // the ban state may be another's: its later Ban that does not say what it wrote
      const since = [
        wrote(MINE_ID, T_MINE, { suspendedAt: T_MINE }),
        act(OTHER_ID, "user.ban", { createdAt: T_LATER }),
      ];
      expect(plan({ suspendedAt: T_LATER, moderationState: "banned" }, { actions: since })).toEqual(
        {
          steps: [],
          keeps: [keptAccount("banned", RESTORE_KEEPS.account.changedSince)],
          refusals: [],
        },
      );
    });

    it("says so when the state it keeps on someone else's suspension is its own, and holds the report (finding: false reason and dead end)", () => {
      // its own Ban raised the state on a superadmin's suspension (fresh false, no suspended_at written)
      const raise = [wrote(MINE_ID, T_MINE, { fresh: false, previousState: "active" })];
      for (const notes of ["Account banned (it was already restricted) — abuse", "Post hidden"]) {
        expect(
          plan(
            { suspendedAt: T_EARLIER, moderationState: "banned" },
            { actions: raise, resolutionNotes: notes },
          ),
        ).toEqual({ steps: [], keeps: [keptOwnState("banned")], refusals: [] });
      }
      expect(keptOwnState("banned")).toMatchObject({ held: true, screen: false });
      expect(keptSentence(keptOwnState("banned"))).toBe(
        `The account stays banned: its suspension is not this report's, but its moderation state is (this report's own Ban set it to banned). ${OWN_STATE_NEXT}`,
      );
      expect(OWN_STATE_NEXT).toBe(
        "Once a superadmin lifts that suspension on /superadmin, Users & profiles, Restore account, Restore this report again to reset the moderation state.",
      );
      // its own fresh Ban, whose suspension was lifted and made again by a superadmin since
      expect(plan({ suspendedAt: T_LATER, moderationState: "banned" }).keeps).toEqual([
        keptOwnState("banned"),
      ]);
      // a Suspend's raise to 'suspended' the same way
      const suspend = [wrote(MINE_ID, T_MINE, { fresh: false }, "user.suspend")];
      expect(
        plan({ suspendedAt: T_EARLIER, moderationState: "suspended" }, { actions: suspend }).keeps,
      ).toEqual([keptOwnState("suspended")]);
      expect(keptSentence(keptOwnState("suspended"))).toContain(
        "this report's own Suspend set it to suspended",
      );
      // not when another action may have set the state since: the reason then comes from its own audit entry
      const other = [...raise, act(OTHER_ID, "user.ban", { createdAt: T_LATER })];
      expect(
        plan(
          { suspendedAt: T_EARLIER, moderationState: "banned" },
          { actions: other, resolutionNotes: "Post hidden" },
        ).keeps,
      ).toEqual([keptAccount("banned", RESTORE_KEEPS.account.already)]);
      // nor when Restore would not reset it after the lift: it raised another report's 'suspended'
      const overSuspended = [wrote(MINE_ID, T_MINE, { fresh: false, previousState: "suspended" })];
      expect(
        plan(
          { suspendedAt: T_EARLIER, moderationState: "banned" },
          { actions: overSuspended, resolutionNotes: "Post hidden" },
        ).keeps,
      ).toEqual([keptAccount("banned", RESTORE_KEEPS.account.already)]);
    });

    it("keeps an older report's own suspension, known only by its notes, and its state, for a superadmin, and says the state stays after a superadmin's lift (owner decision 2026-11-29)", () => {
      // its own Suspend left no audit entry (it ran before actions recorded what they wrote, or its insert failed):
      // Restore lifts nothing and resets nothing, whatever else may have written the state, and holds the report
      const notes = { resolutionNotes: "Account suspended — abuse" };
      const olderAction = keptOlderAccount("banned");
      expect(olderAction).toEqual({
        ...keptAccount("banned", RESTORE_KEEPS.account.olderAction),
        held: true,
        next: olderAccountNext("banned"),
      });
      for (const account of [
        { suspendedAt: T_MINE, moderationState: "banned" },
        { suspendedAt: "2026-11-27T11:00:00.123Z", moderationState: "banned" },
      ]) {
        for (const actions of [
          [],
          [wrote(OTHER_ID, T_LATER, { fresh: false })],
          [act(OTHER_ID, "user.ban", { createdAt: T_LATER })],
          [act(OTHER_ID, "user.ban", { createdAt: T_EARLIER })],
          [act(MINE_ID, "user.suspend", { createdAt: T_MINE })],
        ]) {
          expect(plan(account, { ...notes, actions })).toEqual({
            steps: [],
            keeps: [olderAction],
            refusals: [],
          });
        }
      }
      // kept, not refused, while another report chose Suspend or Ban: dismissing it would not let Restore lift it
      expect(
        plan(
          { suspendedAt: T_MINE, moderationState: "suspended" },
          { ...notes, actions: [], accountReports: [old(T_LATER)] },
        ),
      ).toEqual({
        steps: [],
        keeps: [keptOlderAccount("suspended")],
        refusals: [],
      });
      // a superadmin's Restore account clears suspended_at only: the sentence says the state stays after it (finding: no
      // screen resets it), and names the few database checks that still read it, since most gates read suspended_at
      // alone and the lift frees the account there (finding: not "keeps the account restricted")
      expect(keptSentence(olderAction)).toBe(
        "The account stays banned: only this report's notes say its Suspend or Ban made it (no audit entry records that), and Restore undoes only what the audit log records. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, but that leaves its moderation state banned, which some database checks still treat as restricted (game series copies, availability posts, regular invites, invites back after a removal, invite pushes), and nothing in the app resets that state.",
      );
      expect(keptSentence(keptOlderAccount("suspended"))).toContain(
        "but that leaves its moderation state suspended, which some database checks still treat as restricted (",
      );
      // once a superadmin has lifted it, the state it leaves is one Restore cannot tell this report set
      expect(plan(lifted, { ...notes, actions: [] }).keeps).toEqual([
        keptState("banned", RESTORE_KEEPS_STATE.unknown),
      ]);
      // its warning, when the state says warned, is judged as before: a Warn of its own is its own
      expect(
        plan(
          { suspendedAt: T_MINE, moderationState: "warned" },
          {
            resolutionNotes: "Account banned",
            actions: [act(MINE_ID, "user.warn", { actedAt: T_EARLIER, moderationState: "warned" })],
          },
        ),
      ).toEqual({
        steps: [{ target: "warning" }],
        // a state that is not restricted stays nothing after the lift: the usual superadmin sentence
        keeps: [{ ...keptAccount("warned", RESTORE_KEEPS.account.olderAction), held: true }],
        refusals: [],
      });
      expect(olderAccountNext("warned")).toBeUndefined();
      expect(keptSentence(keptOlderAccount("active"))).toContain(
        "Restore account, which leaves its moderation state as it is.",
      );
    });

    it("keeps a state it cannot tell it set, and does nothing to an account nobody restricted", () => {
      expect(plan(lifted, { actions: [] }).keeps).toEqual([
        keptState("banned", RESTORE_KEEPS_STATE.unknown),
      ]);
      expect(plan({ suspendedAt: null, moderationState: "active" }, { actions: [] })).toEqual({
        steps: [],
        keeps: [],
        refusals: [],
      });
    });

    it("puts a reset state back, and names no superadmin screen for it", () => {
      const step = plan(lifted).steps[0];
      const back = keptPutBack({ step, put: "change", by: [OTHER_ID] });
      expect(back).toMatchObject({ target: "account", state: "banned", held: true, screen: false });
      expect(keptSentence(back)).not.toMatch(/superadmin/);
    });
  });
});

describe("planRestore", () => {
  const banned = (suspendedAt: string | null, moderationState = "banned") => ({
    account: { suspendedAt, suspendedReason: "abuse", moderationState },
  });

  it("lifts this report's own ban and nothing else", () => {
    expect(
      planRestore(
        facts({ resolutionNotes: "Account banned", ...banned(T_MINE), actions: [restricted()] }),
      ),
    ).toEqual({
      steps: [
        {
          target: "account",
          state: "banned",
          changedAt: T_MINE,
          reason: "abuse",
          resetState: true,
          to: "active",
          since: T_MINE,
          stateStays: null,
        },
      ],
      keeps: [],
      refusals: [],
    });
  });

  describe.each(["post", "game", "reel"] as const)(
    "an older action's hide on a %s (owner decision 2026-11-29)",
    (target) => {
      const older = (over: Partial<RestoreFacts> = {}) =>
        planRestore(
          facts({
            subjectType: target,
            resolutionNotes: `${ACTION_SUMMARY[target]} — abuse`,
            content: [{ target, hiddenAt: T_MINE, reports: [] }],
            ...over,
          }),
        );
      const kept: RestoreKept = {
        target,
        state: "hidden",
        why: RESTORE_KEEPS[target].olderAction,
        held: true,
        ...(target === "reel" ? { next: NO_REEL_SCREEN } : {}),
      };

      it("keeps it, writes nothing, holds the report, and says where a superadmin undoes it", () => {
        expect(older()).toEqual({ steps: [], keeps: [kept], refusals: [] });
        // kept, not refused, while another report keeps it
        const acted = [{ id: OTHER_ID, status: "resolved", resolution_notes: "duplicate" }];
        expect(older({ content: [{ target, hiddenAt: T_MINE, reports: acted }] })).toEqual({
          steps: [],
          keeps: [kept],
          refusals: [],
        });
        const where = {
          post: " A superadmin unhides it on /superadmin, Content, Network posts.",
          game: " A superadmin lifts the moderators' hide on /superadmin, Content, Games.",
          reel: " No superadmin screen unhides a reel.",
        }[target];
        const noun = { post: "post", game: "game", reel: "reel" }[target];
        expect(keptSentence(kept)).toBe(
          `The ${noun} stays hidden: only this report's notes say its Remove content hid it (no audit entry records that), and Restore undoes only what the audit log records.${where}`,
        );
        // the card says the same before Restore runs
        expect(
          restoreKeeps(
            facts({
              subjectType: target,
              resolutionNotes: ACTION_SUMMARY[target],
              content: [{ target, hiddenAt: T_MINE, reports: [] }],
            }),
          ),
        ).toEqual([keptSentence(kept)]);
      });

      it("undoes the same hide once an audit entry of this report's own Remove content records it", () => {
        expect(older({ actions: [hid()] }).steps).toEqual([
          { target, changedAt: T_MINE, hostHidden: false },
        ]);
      });
    },
  );

  it("says the host's own hide stays too when it keeps an older action's hide on a game its host also hid", () => {
    // the moderators' hide stays for a superadmin, and the host's own hide stays whatever a superadmin does with it
    const plan = planRestore(
      facts({
        subjectType: "game",
        resolutionNotes: "Game hidden",
        content: [{ target: "game", hiddenAt: T_MINE, reports: [], hostHidden: true }],
      }),
    );
    expect(plan).toEqual({
      steps: [],
      keeps: [
        { target: "game", state: "hidden", why: RESTORE_KEEPS.game.olderAction, held: true },
        hostHideStays(),
      ],
      refusals: [],
    });
  });

  it("lifts back to 'warned' while another report's warning stands", () => {
    const plan = planRestore(
      facts({
        resolutionNotes: "Account suspended",
        ...banned(T_MINE, "suspended"),
        actions: [restricted("user.suspend")],
        accountReports: [{ id: OTHER_ID, status: "resolved", resolution_notes: "Warning issued" }],
      }),
    );
    expect(plan.steps).toEqual([
      {
        target: "account",
        state: "suspended",
        changedAt: T_MINE,
        reason: "abuse",
        resetState: true,
        to: "warned",
        warnedBy: "otherReport",
        warnedByReports: [OTHER_ID],
        since: T_MINE,
        stateStays: null,
      },
    ]);
    // the warning that stays names the report that issued it (finding: no `by` on the warning after a lift)
    expect(keptAfter(plan.steps[0])).toEqual([
      keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER_ID]),
    ]);
    expect(keptSentence(keptAfter(plan.steps[0])[0])).toBe(
      "The warning stays: another report about this account that is not dismissed issued a warning (report 22222222).",
    );
    // and so does the warning a Restore keeps without lifting anything
    expect(
      planRestore(
        facts({
          resolutionNotes: "Warning issued",
          account: { suspendedAt: null, moderationState: "warned" },
          accountReports: [
            { id: OTHER_ID, status: "resolved", resolution_notes: "Warning issued" },
          ],
        }),
      ).keeps,
    ).toEqual([keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER_ID])]);
  });

  it("marks a reset to 'active' that also clears this report's own warning (finding: the warning undone through the account)", () => {
    // this report warned, then suspended: the Suspend replaced its own warning
    const warnThenSuspend = [
      act(MINE_ID, "user.warn", {
        actedAt: T_EARLIER,
        moderationState: "warned",
        createdAt: T_EARLIER,
      }),
      act(MINE_ID, "user.suspend", {
        suspendedAt: T_MINE,
        moderationState: "suspended",
        previousState: "warned",
        fresh: true,
        actedAt: T_MINE,
      }),
    ];
    const own = planRestore(
      facts({
        resolutionNotes: "Account suspended — x",
        ...banned(T_MINE, "suspended"),
        actions: warnThenSuspend,
      }),
    );
    expect(own.steps).toMatchObject([{ target: "account", to: "active", clearsOwnWarning: true }]);
    // not when it goes back to 'warned' for another report's warning, nor without a warning of its own
    const others = planRestore(
      facts({
        resolutionNotes: "Account suspended — x",
        ...banned(T_MINE, "suspended"),
        actions: warnThenSuspend,
        accountReports: [{ id: OTHER_ID, status: "resolved", resolution_notes: "Warning issued" }],
      }),
    );
    expect(others.steps[0]).toMatchObject({ to: "warned" });
    expect(others.steps[0]).not.toHaveProperty("clearsOwnWarning");
    const noWarn = planRestore(
      facts({
        resolutionNotes: "Account suspended — x",
        ...banned(T_MINE, "suspended"),
        actions: warnThenSuspend.slice(1).map((a) => ({ ...a, previousState: "active" })),
      }),
    );
    expect(noWarn.steps[0]).toMatchObject({ to: "active" });
    expect(noWarn.steps[0]).not.toHaveProperty("clearsOwnWarning");
  });

  it("keeps a restriction it did not make, and a warning it did not issue", () => {
    expect(planRestore(facts(banned(T_LATER, "warned")))).toEqual({
      steps: [],
      keeps: [
        keptAccount("warned", RESTORE_KEEPS.account.notThisReport),
        keptWarning(RESTORE_KEEPS_WARNING.notThisReport),
      ],
      refusals: [],
    });
    expect(
      planRestore(facts({ resolutionNotes: "Warning issued — x", ...banned(null, "warned") }))
        .steps,
    ).toEqual([{ target: "warning" }]);
  });

  it("keeps a moderation state of banned or suspended with no suspended_at it cannot tell it set, and names no screen", () => {
    for (const state of ["banned", "suspended"]) {
      const plan = planRestore(
        facts({ resolutionNotes: "Account banned", ...banned(null, state) }),
      );
      expect(plan.steps).toEqual([]);
      expect(plan.keeps).toEqual([keptState(state, RESTORE_KEEPS_STATE.unknown)]);
      expect(keptSentence(plan.keeps[0])).toBe(
        `The account stays ${state}: its suspension is lifted, but its moderation state is still ${state}, and Restore cannot tell that this report's own Suspend or Ban set it.`,
      );
    }
  });

  it("does nothing to an account that is neither restricted nor warned", () => {
    expect(planRestore(facts(banned(null, "active")))).toEqual({
      steps: [],
      keeps: [],
      refusals: [],
    });
  });

  it("refuses, rather than keeps, what this report owns while another report keeps it", () => {
    const f = facts({
      subjectType: "post",
      resolutionNotes: "Post hidden",
      ...banned(T_EARLIER),
      actions: [hid()],
      content: [
        {
          target: "post",
          hiddenAt: T_MINE,
          reports: [{ id: OTHER_ID, status: "resolved", resolution_notes: "duplicate" }],
        },
      ],
    });
    const plan = planRestore(f);
    expect(plan.steps).toEqual([]);
    // the refusal names the other report, so the moderator knows which to dismiss
    expect(plan.refusals).toEqual([
      { target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport, by: [OTHER_ID] },
    ]);
    expect(plan.keeps).toEqual([keptAccount("banned", RESTORE_KEEPS.account.notThisReport)]);
    // the card says Restore changes nothing, not what it would keep
    expect(restoreKeeps(f)).toEqual([expect.stringMatching(/^Restore changes nothing while /)]);
  });

  it("keeps a reel this report hid while its owner's guardian has made their media private", () => {
    const reel = (guardianPrivate: boolean) =>
      planRestore(
        facts({
          subjectType: "reel",
          resolutionNotes: "Reel hidden",
          actions: [hid()],
          content: [
            {
              target: "reel",
              hiddenAt: T_MINE,
              reports: [],
              guardianHolds: guardianPrivate
                ? [{ why: GUARDIAN_MADE_MEDIA_PRIVATE, changedAt: null }]
                : [],
            },
          ],
        }),
      );
    expect(reel(false).steps).toEqual([{ target: "reel", changedAt: T_MINE, hostHidden: false }]);
    expect(reel(true)).toEqual({
      steps: [],
      // held: this report's own hide, kept for now, so Restore leaves the report as it is
      keeps: [
        {
          target: "reel",
          state: "hidden",
          why: GUARDIAN_MADE_MEDIA_PRIVATE,
          screen: false,
          held: true,
        },
      ],
      refusals: [],
    });
    expect(keptSentence(reel(true).keeps[0])).toBe(
      "The reel stays hidden: the player's guardian has made their media private.",
    );
  });

  it("unhides a game's moderators' hide and says the host's own hide stays", () => {
    const plan = planRestore(
      facts({
        subjectType: "game",
        resolutionNotes: "Game hidden",
        actions: [hid()],
        content: [{ target: "game", hiddenAt: T_MINE, reports: [], hostHidden: true }],
      }),
    );
    expect(plan.steps).toEqual([{ target: "game", changedAt: T_MINE, hostHidden: true }]);
    expect(keptAfter(plan.steps[0])).toEqual([
      { target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false },
    ]);
    expect(keptSentence(keptAfter(plan.steps[0])[0])).toBe(
      "The game stays hidden: its host hid it as well, and only the host can show it again.",
    );
  });

  it("keeps a removed message removed", () => {
    expect(planRestore(facts({ messageRemoved: true })).keeps).toEqual([
      { target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED },
    ]);
  });
});

describe("what the card says (restoreKeeps)", () => {
  it("stays fast over a flood of reports about one user: each card looks up a report's entries, never scans them all (finding: the card's cost)", () => {
    // up to 300 cards, each reading 5,000 reports about one user (status new, no notes) and 2,000 audit entries: before,
    // every report scanned every entry (about 16 s); indexed by report, well under a second
    const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: id(i),
      status: "new",
      resolution_notes: null,
      reviewed_at: null,
    }));
    const actions = Array.from({ length: 2000 }, (_, i) =>
      act(id(5000 + i), "user.warn", { createdAt: T_MINE }),
    );
    const started = performance.now();
    for (let c = 0; c < 300; c++) {
      restoreKeeps(
        facts({
          reportId: id(c),
          account: { suspendedAt: null, moderationState: "warned" },
          accountReports: rows,
          actions,
        }),
      );
    }
    expect(performance.now() - started).toBeLessThan(5000);
  }, 15_000);

  it("says Restore changes nothing while another report keeps this report's own action", () => {
    const owned = facts({
      subjectType: "post",
      resolutionNotes: "Post hidden — abuse",
      actions: [hid()],
      content: [
        {
          target: "post",
          hiddenAt: T_MINE,
          reports: [{ id: OTHER_ID, status: "resolved", resolution_notes: "duplicate" }],
        },
      ],
    });
    expect(restoreKeeps(owned)).toEqual([
      "Restore changes nothing while another report about this post was acted on (report 22222222): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.",
    ]);
    const ban = facts({
      resolutionNotes: "Account banned",
      account: { suspendedAt: T_MINE, moderationState: "banned" },
      actions: [restricted()],
      accountReports: [{ id: OTHER_ID, status: "escalated", resolution_notes: "Account banned" }],
    });
    expect(restoreKeeps(ban)).toEqual([
      "Restore changes nothing while another report about this account that is not dismissed chose Suspend or Ban (report 22222222): this report's own suspension or ban stays, and so does the report. Dismiss that report first if its action no longer applies.",
    ]);
  });

  it("lists what Restore would keep, and the host's hide on a game it would unhide", () => {
    expect(
      restoreKeeps(
        facts({
          subjectType: "game",
          resolutionNotes: "Game hidden",
          account: { suspendedAt: T_LATER, moderationState: "banned" },
          actions: [hid()],
          content: [{ target: "game", hiddenAt: T_MINE, reports: [], hostHidden: true }],
        }),
      ),
    ).toEqual([
      "The account stays banned: this report's latest action did not suspend or ban it. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its moderation state as it is.",
      "The game stays hidden: its host hid it as well, and only the host can show it again.",
    ]);
  });

  it("knows whether Restore would touch anything", () => {
    expect(restoreTouches(facts())).toBe(false);
    expect(
      restoreTouches(facts({ account: { suspendedAt: null, moderationState: "active" } })),
    ).toBe(false);
    expect(
      restoreTouches(facts({ account: { suspendedAt: null, moderationState: "warned" } })),
    ).toBe(true);
    expect(restoreTouches(facts({ messageRemoved: true }))).toBe(true);
    expect(
      restoreTouches(facts({ content: [{ target: "post", hiddenAt: null, reports: [] }] })),
    ).toBe(false);
  });
});

it("reads an audit row as a report's action", () => {
  expect(
    reportActionFromAudit({
      action: "content.remove",
      before: { reportId: MINE_ID, reportReason: "harassment" },
      after: { summary: "x", reportedUserId: "author", hiddenAt: T_MINE },
      created_at: T_MINE,
    }),
  ).toEqual({
    reportId: MINE_ID,
    action: "content.remove",
    hiddenAt: T_MINE,
    suspendedAt: null,
    moderationState: null,
    previousState: null,
    fresh: false,
    actedAt: null,
    undid: [],
    summary: "x",
    createdAt: T_MINE,
  });
  expect(
    reportActionFromAudit({
      action: "user.ban",
      before: { reportId: MINE_ID },
      after: {
        suspendedAt: T_MINE,
        moderationState: "banned",
        previousState: "warned",
        fresh: true,
        actedAt: T_MINE,
      },
      created_at: T_MINE,
    }),
  ).toMatchObject({
    suspendedAt: T_MINE,
    moderationState: "banned",
    previousState: "warned",
    fresh: true,
    actedAt: T_MINE,
  });
  // a Restore's entry: what it undid (only strings)
  expect(
    reportActionFromAudit({
      action: "user.restore",
      before: { reportId: MINE_ID },
      after: { summary: "Warning cleared.", undid: ["warning", 7, "reel"] },
      created_at: T_LATER,
    }),
  ).toMatchObject({ action: "user.restore", undid: ["warning", "reel"] });
  expect(
    reportActionFromAudit({ action: "user.restore", after: { undid: "account" } }).undid,
  ).toEqual([]);
  // only a literal true is fresh
  expect(reportActionFromAudit({ action: "user.ban", after: { fresh: "true" } }).fresh).toBe(false);
  // a superadmin's entry names no report
  expect(
    reportActionFromAudit({ action: "user.suspend", before: { suspended_at: null }, after: null }),
  ).toEqual({
    reportId: null,
    action: "user.suspend",
    hiddenAt: null,
    suspendedAt: null,
    moderationState: null,
    previousState: null,
    fresh: false,
    actedAt: null,
    undid: [],
    summary: null,
    createdAt: null,
  });
  expect(
    reportActionFromAudit({ action: 3, before: { reportId: 7 }, after: { suspendedAt: 1 } }),
  ).toMatchObject({ reportId: null, action: "", suspendedAt: null });
});

it("says notThisReport only in words that are true for a report acted on before its actions were recorded", () => {
  for (const t of ["post", "game", "reel"] as const) {
    expect(RESTORE_KEEPS[t].notThisReport).toBe("this report's latest action did not hide it");
  }
  expect(RESTORE_KEEPS.account.notThisReport).toBe(
    "this report's latest action did not suspend or ban it",
  );
  expect(RESTORE_KEEPS_WARNING.notThisReport).toBe("this report's latest action did not issue it");
});

describe("restoreSummary, refusals and sentences", () => {
  const steps: RestoreStep[] = [
    {
      target: "account",
      state: "banned",
      changedAt: T_MINE,
      reason: null,
      resetState: true,
      to: "active",
      since: null,
      stateStays: null,
    },
    {
      target: "account",
      state: "suspended",
      changedAt: T_MINE,
      reason: null,
      resetState: true,
      to: "active",
      since: null,
      stateStays: null,
    },
    { target: "warning" },
    { target: "game", changedAt: T_MINE, hostHidden: false },
    { target: "reel", changedAt: T_MINE, hostHidden: false },
    { target: "post", changedAt: T_MINE, hostHidden: false },
  ];
  const keeps: RestoreKept[] = [
    keptAccount("banned", RESTORE_KEEPS.account.changedSince),
    { target: "game", state: "hidden", why: RESTORE_KEEPS.game.changedSince },
  ];

  it("says what Restore undid, then what it kept", () => {
    expect(steps.map(undoneLabel)).toEqual([
      "ban lifted",
      "suspension lifted",
      "warning cleared",
      "game unhidden",
      "reel unhidden",
      "post unhidden",
    ]);
    // a game its host hid too stays hidden: only the moderators' hide is lifted
    expect(undoneLabel({ target: "game", changedAt: T_MINE, hostHidden: true })).toBe(
      "moderators' hide on the game lifted",
    );
    expect(restoreSummary(["ban lifted", "post unhidden"], [])).toBe("Ban lifted, post unhidden.");
    expect(restoreSummary([], [])).toBe("Nothing to undo.");
    expect(restoreSummary([], keeps)).toBe(
      "Nothing undone. The account stays banned: the suspension was changed, or this report was updated, after this report's action. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its moderation state as it is. The game stays hidden: it was hidden again, or this report was updated, after this report hid it. A superadmin lifts the moderators' hide on /superadmin, Content, Games.",
    );
  });

  it("names where a superadmin undoes it only where a screen does", () => {
    expect(
      keptSentence({ target: "post", state: "hidden", why: RESTORE_KEEPS.post.changedSince }),
    ).toBe(
      "The post stays hidden: it was hidden again, or this report was updated, after this report hid it. A superadmin unhides it on /superadmin, Content, Network posts.",
    );
    expect(keptAccount("suspended", "x")).toEqual({
      target: "account",
      state: "suspended",
      why: "x",
    });
    expect(keptSentence(keptAccount("warned", "x"))).toMatch(/^The account stays suspended: x\./);
    expect(keptSentence(keptAccount("banned", "x"))).toMatch(/^The account stays banned: x\./);
    expect(keptSentence({ target: "reel", state: "hidden", why: "x" })).toBe(
      "The reel stays hidden: x.",
    );
    expect(keptSentence(keptState("suspended", "x"))).not.toMatch(/superadmin|Restore account/);
    expect(keptSentence(keptWarning("x"))).toBe("The warning stays: x.");
  });

  it("refuses in words that name no screen and say how to go on", () => {
    expect(
      restoreRefusal([{ target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport }]),
    ).toBe(
      `${RESTORE_REFUSED_PREFIX} The post stays hidden: another report about this post was acted on. Dismiss that report first if its action no longer applies, then Restore this one again.`,
    );
    expect(restoreRefusal([keptAccount("banned", RESTORE_KEEPS.account.otherReport)])).toBe(
      `${RESTORE_REFUSED_PREFIX} The account stays banned: another report about this account that is not dismissed chose Suspend or Ban. Dismiss that report first if its action no longer applies, then Restore this one again.`,
    );
    // with the reports that keep it, by the reference every card shows
    expect(
      restoreRefusal([
        {
          ...keptAccount("banned", RESTORE_KEEPS.account.otherReport),
          by: [OTHER_ID, MINE_ID],
        },
      ]),
    ).toBe(
      `${RESTORE_REFUSED_PREFIX} The account stays banned: another report about this account that is not dismissed chose Suspend or Ban (reports 22222222, 11111111). Dismiss that report first if its action no longer applies, then Restore this one again.`,
    );
  });

  it("never starts with an action's summary, so Restore's notes never claim an action", () => {
    const summaries = [
      ...steps.map((s) => restoreSummary([undoneLabel(s)], keeps)),
      restoreSummary([], keeps),
      restoreSummary([], []),
      restoreRefusal(keeps),
    ];
    for (const summary of summaries) {
      for (const action of Object.values(ACTION_SUMMARY)) {
        expect(summary.startsWith(action)).toBe(false);
      }
      expect(summary).not.toMatch(/^(Post|Game|Reel) already hidden/);
    }
  });
});

it("reads a timestamptz to the microsecond, whatever its spelling", () => {
  const at = Date.parse("2026-11-27T11:00:00Z") * 1000;
  expect(timestampMicros("2026-11-27T11:00:00Z")).toBe(at);
  expect(timestampMicros("2026-11-27T11:00:00.123Z")).toBe(at + 123000);
  expect(timestampMicros("2026-11-27T11:00:00.123+00:00")).toBe(at + 123000);
  expect(timestampMicros("2026-11-27 11:00:00.123+00")).toBe(at + 123000);
  expect(timestampMicros("2026-11-27T11:00:00.123456+00:00")).toBe(at + 123456);
  expect(timestampMicros("2026-11-27T12:30:00.123+01:30")).toBe(at + 123000);
  expect(timestampMicros("2026-11-27T11:00:00")).toBeNull();
  expect(timestampMicros("yesterday")).toBeNull();
  expect(timestampMicros(null)).toBeNull();
});

it("lets the queue show Restore's own error sentences as they are, and nothing else", () => {
  expect(restoreMessageShownAsIs(RESTORE_READ_FAILED)).toBe(true);
  // an action that could not resolve its report says so in its own words (owner list, PR #491)
  for (const own of [
    ACTION_NOT_RESOLVED,
    ACTION_REPORT_CHANGED,
    ACTION_RESOLVE_UNKNOWN,
    ACTION_NOT_RECORDED,
    ACTION_NOTHING_RECORDED,
  ]) {
    expect(restoreMessageShownAsIs(own)).toBe(true);
    expect(restoreMessageShownAsIs(`${own} (code 42501)`)).toBe(false);
  }
  expect(
    restoreMessageShownAsIs(
      restoreRefusal([{ target: "post", state: "hidden", why: RESTORE_KEEPS.post.otherReport }]),
    ),
  ).toBe(true);
  expect(restoreMessageShownAsIs('duplicate key value violates unique constraint "x"')).toBe(false);
  expect(restoreMessageShownAsIs(`${RESTORE_READ_FAILED} extra`)).toBe(false);
  expect(restoreMessageShownAsIs(RESTORE_CHECK_FAILED)).toBe(false);
});
