import { describe, expect, it } from "vitest";

/**
 * The Restore rule, pure (moderation-restore.test.ts holds the rest): the other reports that keep a change, named once
 * each, and what Restore puts back when another report acted while it wrote (stepsToPutBack, keptPutBack).
 */

import {
  ACTION_NOT_RESOLVED,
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
  keptOwnState,
  keptSentence,
  keptState,
  keptWarning,
  notesClaimAccountAction,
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

describe("blockers by report, and what Restore puts back after it wrote", () => {
  const f = (over: Partial<RestoreFacts> = {}): RestoreFacts => facts(over);
  const acct: RestoreStep = {
    target: "account",
    state: "banned",
    changedAt: T_MINE,
    reason: "abuse",
    resetState: true,
    to: "active",
    since: T_MINE,
    stateStays: null,
  };
  const post: RestoreStep = { target: "post", changedAt: T_MINE, hostHidden: false };

  it("names each other report that keeps a change, once", () => {
    const rows = [
      {
        id: OTHER_ID,
        status: "resolved",
        resolution_notes: "Account banned — x",
        reviewed_at: T_LATER,
      },
      {
        id: OTHER_ID,
        status: "resolved",
        resolution_notes: "Account banned — x",
        reviewed_at: T_LATER,
      },
      { id: MINE_ID, status: "resolved", resolution_notes: "Account banned", reviewed_at: T_MINE },
    ];
    expect(accountBlockers(rows, [], MINE_ID, null)).toEqual([OTHER_ID]);
    expect(contentBlockers("post", rows, [], MINE_ID)).toEqual([OTHER_ID]);
    expect(warningBlockers(rows, [act(OTHER_ID, "user.warn")], MINE_ID)).toEqual([OTHER_ID]);
  });

  it("puts back only what another report now keeps", () => {
    expect(stepsToPutBack([acct, post], f())).toEqual([]);
    const banning = f({
      accountReports: [
        {
          id: OTHER_ID,
          status: "new",
          resolution_notes: "Account banned (it was already restricted)",
          reviewed_at: T_LATER,
        },
      ],
    });
    expect(stepsToPutBack([acct, post], banning)).toEqual([
      { step: acct, put: "change", by: [OTHER_ID] },
    ]);
    // a report whose last change was before this report's own new suspension is not one (accountBlockers' since)
    const stale = f({
      accountReports: [
        {
          id: OTHER_ID,
          status: "resolved",
          resolution_notes: "Account banned",
          reviewed_at: T_EARLIER,
        },
      ],
    });
    expect(stepsToPutBack([acct], stale)).toEqual([]);
    const resolved = f({
      content: [
        {
          target: "post",
          hiddenAt: null,
          reports: [{ id: OTHER_ID, status: "resolved", resolution_notes: null }],
        },
      ],
    });
    expect(stepsToPutBack([acct, post], resolved)).toEqual([
      { step: post, put: "change", by: [OTHER_ID] },
    ]);
    // content that is gone has nothing to put back
    expect(stepsToPutBack([post], f())).toEqual([]);
  });

  it("puts a lifted account back to 'warned' for another report's new warning, and a cleared warning back", () => {
    const warned = f({
      accountReports: [{ id: OTHER_ID, status: "new", resolution_notes: "Warning issued" }],
    });
    expect(stepsToPutBack([acct], warned)).toEqual([
      { step: acct, put: "warning", by: [OTHER_ID] },
    ]);
    // a lift that already went back to 'warned' needs nothing more
    expect(stepsToPutBack([{ ...acct, to: "warned" }], warned)).toEqual([]);
    expect(stepsToPutBack([{ target: "warning" }], warned)).toEqual([
      { step: { target: "warning" }, put: "change", by: [OTHER_ID] },
    ]);
  });

  it("keeps what it put back as this report's own, held, naming the other report", () => {
    expect(keptPutBack({ step: post, put: "change", by: [OTHER_ID] })).toEqual({
      target: "post",
      state: "hidden",
      why: RESTORE_KEEPS.post.otherReport,
      by: [OTHER_ID],
      held: true,
    });
    expect(keptPutBack({ step: acct, put: "change", by: [] }, RESTORE_RECHECK_FAILED)).toEqual({
      ...keptAccount("banned", RESTORE_RECHECK_FAILED),
      screen: false,
      held: true,
    });
    // the warning a lift went back to is the other report's, not held
    expect(keptPutBack({ step: acct, put: "warning", by: [OTHER_ID] })).toEqual({
      ...keptWarning(RESTORE_KEEPS_WARNING.otherReport),
      by: [OTHER_ID],
    });
    // and every kept sentence names those reports by the reference on their cards
    expect(keptSentence(keptPutBack({ step: acct, put: "warning", by: [OTHER_ID] }))).toBe(
      "The warning stays: another report about this account that is not dismissed issued a warning (report 22222222).",
    );
    expect(keptSentence(keptPutBack({ step: post, put: "change", by: [OTHER_ID, MINE_ID] }))).toBe(
      "The post stays hidden: another report about this post was acted on (reports 22222222, 11111111). A superadmin unhides it on /superadmin, Content, Network posts.",
    );
  });

  it("holds a reel this report hid while its owner's parental consent is not approved", () => {
    const plan = planRestore(
      f({
        subjectType: "reel",
        resolutionNotes: "Reel hidden",
        actions: [hid()],
        content: [
          {
            target: "reel",
            hiddenAt: T_MINE,
            reports: [],
            guardianHolds: [{ why: CONSENT_NOT_APPROVED, changedAt: T_MINE }],
          },
        ],
      }),
    );
    expect(plan.steps).toEqual([]);
    expect(plan.keeps).toEqual([
      { target: "reel", state: "hidden", why: CONSENT_NOT_APPROVED, screen: false, held: true },
    ]);
  });

  it("says a game its host hid too stays hidden when Restore keeps the moderators' hide", () => {
    const plan = planRestore(
      f({
        subjectType: "game",
        resolutionNotes: "Game hidden",
        content: [{ target: "game", hiddenAt: T_LATER, reports: [], hostHidden: true }],
      }),
    );
    expect(plan.keeps).toEqual([
      { target: "game", state: "hidden", why: RESTORE_KEEPS.game.changedSince },
      { target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false },
    ]);
  });

  it("gives the reason its own audit entries support when it does not own the change", () => {
    const own = (summary: string, action = "content.remove") => [act(MINE_ID, action, { summary })];
    const content = (actions: ReportAction[]) =>
      planRestore(
        f({
          subjectType: "post",
          resolutionNotes: "Warning issued",
          actions,
          content: [{ target: "post", hiddenAt: T_MINE, reports: [] }],
        }),
      ).keeps[0].why;
    expect(content([])).toBe(RESTORE_KEEPS.post.notThisReport);
    expect(content(own("Post hidden"))).toBe(RESTORE_KEEPS.post.changedSince);
    expect(content(own("Post already hidden"))).toBe(RESTORE_KEEPS.post.already);
    const account = (actions: ReportAction[]) =>
      planRestore(
        f({
          resolutionNotes: "Warning issued",
          actions,
          account: { suspendedAt: T_MINE, moderationState: "banned" },
        }),
      ).keeps[0].why;
    expect(account([])).toBe(RESTORE_KEEPS.account.notThisReport);
    expect(account(own("Account banned", "user.ban"))).toBe(RESTORE_KEEPS.account.changedSince);
    expect(account(own("Account suspended (it was already restricted)", "user.suspend"))).toBe(
      RESTORE_KEEPS.account.already,
    );
  });
});
