import { describe, expect, it } from "vitest";
import {
  ACTION_SUMMARY,
  RESTORE_KEEPS,
  notesClaimAccountAction,
  ownActionBlocker,
  planRestore,
  restoreSummary,
  undoneLabel,
  type RestoreFacts,
  type RestoreKept,
  type RestoreStep,
} from "@/lib/moderation-restore";

/** The rule Restore and the queue card share (owner decisions 2026-11-28 a and b). */

const T_MINE = "2026-11-27T11:00:00.123+00:00";
const T_LATER = "2026-11-27T12:30:00.456+00:00";

const facts = (over: Partial<RestoreFacts> = {}): RestoreFacts => ({
  resolutionNotes: null,
  reviewedAt: T_MINE,
  account: null,
  otherAccountReports: 0,
  content: [],
  messageRemoved: false,
  ...over,
});

describe("ownActionBlocker for the account", () => {
  const own = {
    target: "account" as const,
    resolutionNotes: "Account banned — abuse",
    reviewedAt: T_MINE,
    changedAt: T_MINE,
    otherReports: 0,
  };

  it("lets Restore lift only this report's own suspension or ban", () => {
    expect(ownActionBlocker(own)).toBeNull();
    expect(ownActionBlocker({ ...own, resolutionNotes: "Account suspended" })).toBeNull();
    expect(ownActionBlocker({ ...own, otherReports: 1 })).toBe("otherReport");
    for (const notes of [null, "Warning issued", "Game hidden", "Ban lifted.", "account banned"]) {
      expect(ownActionBlocker({ ...own, resolutionNotes: notes })).toBe("notThisReport");
    }
    expect(ownActionBlocker({ ...own, changedAt: T_LATER })).toBe("changedSince");
    expect(ownActionBlocker({ ...own, reviewedAt: T_LATER })).toBe("changedSince");
    expect(ownActionBlocker({ ...own, changedAt: null })).toBe("changedSince");
    // the same instant however it is spelled
    expect(ownActionBlocker({ ...own, reviewedAt: "2026-11-27T11:00:00.123Z" })).toBeNull();
  });

  it("does not take a hide's notes for a suspension, or the other way round", () => {
    expect(ownActionBlocker({ ...own, target: "game" })).toBe("notThisReport");
    expect(ownActionBlocker({ ...own, target: "reel", resolutionNotes: "Game hidden" })).toBe(
      "notThisReport",
    );
    expect(ownActionBlocker({ ...own, target: "game", resolutionNotes: "Game hidden" })).toBeNull();
  });

  it("counts another report as a ban in force only when its notes say it suspended or banned", () => {
    expect(notesClaimAccountAction("Account banned — spam")).toBe(true);
    expect(notesClaimAccountAction("Account suspended")).toBe(true);
    expect(notesClaimAccountAction("Game hidden")).toBe(false);
    expect(notesClaimAccountAction(null)).toBe(false);
  });
});

describe("planRestore", () => {
  it("lifts this report's own ban and nothing else", () => {
    expect(
      planRestore(
        facts({
          resolutionNotes: "Account banned",
          account: { suspendedAt: T_MINE, moderationState: "banned" },
        }),
      ),
    ).toEqual({
      steps: [{ target: "account", lift: "ban", state: "banned", changedAt: T_MINE }],
      keeps: [],
    });
  });

  it("keeps a restriction it did not make, and still clears a warning", () => {
    expect(
      planRestore(facts({ account: { suspendedAt: T_LATER, moderationState: "warned" } })),
    ).toEqual({
      steps: [{ target: "warning" }],
      keeps: [{ target: "account", state: "suspended", why: RESTORE_KEEPS.account.notThisReport }],
    });
  });

  it("keeps a moderation state of banned or suspended even with no suspended_at", () => {
    for (const state of ["banned", "suspended"]) {
      const plan = planRestore(
        facts({
          resolutionNotes: "Account banned",
          account: { suspendedAt: null, moderationState: state },
        }),
      );
      expect(plan.steps).toEqual([]);
      expect(plan.keeps).toEqual([
        { target: "account", state, why: RESTORE_KEEPS.account.changedSince },
      ]);
    }
  });

  it("does nothing to an account that is neither restricted nor warned", () => {
    expect(
      planRestore(facts({ account: { suspendedAt: null, moderationState: "active" } })),
    ).toEqual({ steps: [], keeps: [] });
  });
});

describe("restoreSummary", () => {
  const steps: RestoreStep[] = [
    { target: "account", lift: "ban", state: "banned", changedAt: T_MINE },
    { target: "account", lift: "suspension", state: "suspended", changedAt: T_MINE },
    { target: "warning" },
    { target: "game", changedAt: T_MINE },
    { target: "reel", changedAt: T_MINE },
    { target: "post", changedAt: T_MINE },
  ];
  const keeps: RestoreKept[] = [
    { target: "account", state: "banned", why: RESTORE_KEEPS.account.otherReport },
    { target: "game", state: "hidden", why: RESTORE_KEEPS.game.changedSince },
  ];

  it("says what Restore undid, then what it kept", () => {
    expect(restoreSummary([undoneLabel(steps[0])], [])).toBe("Ban lifted.");
    expect(restoreSummary([undoneLabel(steps[2]), undoneLabel(steps[5])], [])).toBe(
      "Warning cleared, post unhidden.",
    );
    expect(restoreSummary([], [])).toBe("Nothing to undo.");
    expect(restoreSummary([], keeps)).toBe(
      "Nothing undone. The account stays banned: another report about this account suspended or banned it. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account. The game stays hidden: it was hidden again, or this report was updated, after this report hid it. A superadmin unhides it on /superadmin, Content, Games.",
    );
  });

  it("never starts with an action's summary, so a later Restore of the same report undoes nothing more", () => {
    const summaries = [
      ...steps.map((s) => restoreSummary([undoneLabel(s)], keeps)),
      restoreSummary([], keeps),
      restoreSummary([], []),
    ];
    for (const summary of summaries) {
      for (const action of Object.values(ACTION_SUMMARY)) {
        expect(summary.startsWith(action)).toBe(false);
      }
    }
  });
});
