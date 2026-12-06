import { describe, expect, it } from "vitest";

/**
 * The Restore rule, pure (review findings on part B, round 5, 2026-11-28): a guardian's setting holds a reel only when it
 * changed at or after the hide it would keep; Restore goes back to the state a Suspend or Ban replaced, following this
 * report's own Suspend then Ban, and stops at another action's write; a report whose own Restore undid its warning or ban
 * keeps nothing until it changes again. moderation.functions.restore-holds.test.ts runs the same through the server
 * functions.
 */

import {
  CONSENT_NOT_APPROVED,
  GUARDIAN_HOLD_MARGIN_MS,
  GUARDIAN_MADE_MEDIA_PRIVATE,
  RESTORE_KEEPS_STATE,
  guardianHold,
  keptState,
  moreRestrictiveState,
  planRestore,
  stateBefore,
  stepsToPutBack,
  undoneByOwnRestore,
  type GuardianHold,
  type ReportAction,
  type RestoreFacts,
} from "@/lib/moderation-restore";

const T_EARLIER = "2026-11-27T09:00:00.789+00:00";
const T_MINE = "2026-11-27T11:00:00.123+00:00";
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

describe("guardianHold", () => {
  const media = (changedAt: string | null): GuardianHold => ({
    why: GUARDIAN_MADE_MEDIA_PRIVATE,
    changedAt,
  });
  const consent = (changedAt: string | null): GuardianHold => ({
    why: CONSENT_NOT_APPROVED,
    changedAt,
  });

  it("holds for a setting that changed at or after the hide, or at a time it cannot read", () => {
    expect(guardianHold([media(T_LATER)], T_MINE)).toBe(GUARDIAN_MADE_MEDIA_PRIVATE);
    // the same instant, spelled another way
    expect(guardianHold([media("2026-11-27T11:00:00.123Z")], T_MINE)).toBe(
      GUARDIAN_MADE_MEDIA_PRIVATE,
    );
    expect(guardianHold([media(null)], T_MINE)).toBe(GUARDIAN_MADE_MEDIA_PRIVATE);
    expect(guardianHold([consent("yesterday")], T_MINE)).toBe(CONSENT_NOT_APPROVED);
    // a hide it cannot read: any setting holds
    expect(guardianHold([media(T_EARLIER)], null)).toBe(GUARDIAN_MADE_MEDIA_PRIVATE);
  });

  it("does not hold for settings that changed well before the hide, and names the first that holds", () => {
    expect(guardianHold([media(T_EARLIER), consent(T_EARLIER)], T_MINE)).toBeNull();
    // a microsecond more than the margin before
    expect(guardianHold([media("2026-11-27T10:59:50.122999+00:00")], T_MINE)).toBeNull();
    expect(guardianHold([], T_MINE)).toBeNull();
    expect(guardianHold(undefined, T_MINE)).toBeNull();
    expect(guardianHold([media(T_EARLIER), consent(T_LATER)], T_MINE)).toBe(CONSENT_NOT_APPROVED);
  });

  it("holds for a setting that changed less than the margin before the hide: the hide is the Worker's clock, the setting's updated_at the database's (finding: two clocks)", () => {
    expect(GUARDIAN_HOLD_MARGIN_MS).toBe(10_000);
    // the database's clock a second behind the Worker's, or a guardian's transaction that began just before the hide
    for (const changedAt of [
      "2026-11-27T11:00:00.122999+00:00",
      "2026-11-27T10:59:59.123+00:00",
      "2026-11-27T10:59:50.123+00:00",
    ]) {
      expect(guardianHold([media(changedAt)], T_MINE)).toBe(GUARDIAN_MADE_MEDIA_PRIVATE);
      expect(guardianHold([consent(changedAt)], T_MINE)).toBe(CONSENT_NOT_APPROVED);
    }
    // a setting from well before did not hide the reel (a controls row starts with media private)
    expect(guardianHold([media("2026-11-27T10:59:50.122999+00:00")], T_MINE)).toBeNull();
  });

  it("plans the unhide only without a hold, and puts the reel back when one appears after it wrote", () => {
    const reel = (changedAt: string) =>
      facts({
        subjectType: "reel",
        resolutionNotes: "Reel hidden",
        // this report's own Remove content, as its audit entry records it (owner decision 2026-11-29)
        actions: [act(MINE_ID, "content.remove", { hiddenAt: T_MINE })],
        content: [
          { target: "reel", hiddenAt: T_MINE, reports: [], guardianHolds: [media(changedAt)] },
        ],
      });
    expect(planRestore(reel(T_EARLIER)).steps).toEqual([
      { target: "reel", changedAt: T_MINE, hostHidden: false },
    ]);
    expect(planRestore(reel(T_LATER)).keeps).toEqual([
      {
        target: "reel",
        state: "hidden",
        why: GUARDIAN_MADE_MEDIA_PRIVATE,
        screen: false,
        held: true,
      },
    ]);
    // after the unhide the reel reads as not hidden: the hold is judged against the hide Restore undid
    const step = { target: "reel" as const, changedAt: T_MINE, hostHidden: false };
    const after = (changedAt: string) =>
      facts({
        content: [
          { target: "reel", hiddenAt: null, reports: [], guardianHolds: [media(changedAt)] },
        ],
      });
    expect(stepsToPutBack([step], after(T_LATER))).toEqual([
      { step, put: "change", by: [], why: GUARDIAN_MADE_MEDIA_PRIVATE },
    ]);
    expect(stepsToPutBack([step], after(T_EARLIER))).toEqual([]);
    // only a reel has guardian holds
    const post = { target: "post" as const, changedAt: T_MINE, hostHidden: false };
    expect(
      stepsToPutBack(
        [post],
        facts({
          content: [
            { target: "post", hiddenAt: null, reports: [], guardianHolds: [media(T_LATER)] },
          ],
        }),
      ),
    ).toEqual([]);
  });
});

describe("stateBefore and moreRestrictiveState", () => {
  const ban = (over: Partial<ReportAction> = {}) =>
    act(MINE_ID, "user.ban", {
      moderationState: "banned",
      previousState: "suspended",
      actedAt: T_LATER,
      createdAt: T_LATER,
      ...over,
    });
  const suspend = (over: Partial<ReportAction> = {}) =>
    act(MINE_ID, "user.suspend", {
      moderationState: "suspended",
      previousState: "warned",
      actedAt: T_EARLIER,
      createdAt: T_EARLIER,
      ...over,
    });

  it("follows this report's own Suspend back from its own Ban", () => {
    const b = ban();
    expect(stateBefore([suspend(), b], MINE_ID, b)).toBe("warned");
    expect(stateBefore([b], MINE_ID, b)).toBe("suspended");
    expect(stateBefore([b], MINE_ID, ban({ previousState: "active" }))).toBe("active");
    expect(stateBefore([b], MINE_ID, ban({ previousState: null }))).toBeNull();
  });

  it("stops at a state another action may have written after this report's own Suspend", () => {
    const b = ban();
    // another report's Ban, recorded before actions recorded what they wrote, between the two
    const legacy = act(OTHER_ID, "user.ban", { createdAt: T_MINE });
    expect(stateBefore([suspend(), legacy, b], MINE_ID, b)).toBe("suspended");
    // one that recorded it wrote no state does not stop it
    const none = act(OTHER_ID, "user.ban", { actedAt: T_MINE, createdAt: T_MINE });
    expect(stateBefore([suspend(), none, b], MINE_ID, b)).toBe("warned");
    // another report's Suspend that set 'suspended' is not this report's own
    const theirs = act(OTHER_ID, "user.suspend", {
      moderationState: "suspended",
      previousState: "active",
      actedAt: T_EARLIER,
      createdAt: T_EARLIER,
    });
    expect(stateBefore([theirs, b], MINE_ID, b)).toBe("suspended");
    // an own Suspend after the Ban, or with no time, is not followed
    expect(stateBefore([suspend({ actedAt: "2026-11-28T00:00:00Z" }), b], MINE_ID, b)).toBe(
      "suspended",
    );
    expect(stateBefore([suspend({ actedAt: null, createdAt: null }), b], MINE_ID, b)).toBe(
      "suspended",
    );
  });

  it("keeps the ban state when it replaced a suspension state this report did not set", () => {
    const b = ban();
    const plan = planRestore(
      facts({
        account: { suspendedAt: null, moderationState: "banned" },
        actions: [b],
      }),
    );
    expect(plan.steps).toEqual([]);
    expect(plan.keeps).toEqual([keptState("banned", RESTORE_KEEPS_STATE.already)]);
  });

  it("orders states from active to banned, an unknown one the most restrictive", () => {
    expect(moreRestrictiveState("active", "warned")).toBe("warned");
    expect(moreRestrictiveState("suspended", "warned")).toBe("suspended");
    expect(moreRestrictiveState("warned", "banned")).toBe("banned");
    expect(moreRestrictiveState("active", "active")).toBe("active");
    expect(moreRestrictiveState("odd", "banned")).toBe("odd");
    expect(moreRestrictiveState(null, "warned")).toBe("warned");
    expect(moreRestrictiveState("warned", undefined)).toBe("warned");
    expect(moreRestrictiveState(null, null)).toBeNull();
  });
});

describe("undoneByOwnRestore", () => {
  const restore = (createdAt: string | null, undid: string[] = ["warning"]) =>
    act(MINE_ID, "user.restore", { undid, createdAt });
  const warn = act(MINE_ID, "user.warn", { createdAt: T_EARLIER });
  const self = { id: MINE_ID, reviewed_at: T_MINE };

  it("is true only for a Restore of this report that undid it after everything this report did", () => {
    expect(undoneByOwnRestore([warn, restore(T_LATER)], self, "warning", [warn])).toBe(true);
    // what it undid was something else
    expect(undoneByOwnRestore([restore(T_LATER, ["reel"])], self, "warning", [warn])).toBe(false);
    expect(undoneByOwnRestore([restore(T_LATER)], self, "account", [])).toBe(false);
    // another report's Restore
    const theirs = act(OTHER_ID, "user.restore", { undid: ["warning"], createdAt: T_LATER });
    expect(undoneByOwnRestore([theirs], self, "warning", [warn])).toBe(false);
    // no Restore at all, or one with no time
    expect(undoneByOwnRestore([], self, "warning", [warn])).toBe(false);
    expect(undoneByOwnRestore([restore(null)], self, "warning", [warn])).toBe(false);
  });

  it("is false once the report changed, or acted, at or after that Restore", () => {
    // reviewed_at at the same moment, or later
    expect(undoneByOwnRestore([restore(T_MINE)], self, "warning", [warn])).toBe(false);
    expect(
      undoneByOwnRestore([restore(T_MINE)], { id: MINE_ID, reviewed_at: T_LATER }, "warning", []),
    ).toBe(false);
    // an action of its own after it (its reviewed_at older)
    const again = act(MINE_ID, "user.warn", { createdAt: "2026-11-28T00:00:00Z" });
    expect(undoneByOwnRestore([restore(T_LATER)], self, "warning", [warn, again])).toBe(false);
    // a time it cannot read counts as later
    expect(
      undoneByOwnRestore([restore(T_LATER)], { id: MINE_ID, reviewed_at: "soon" }, "warning", [
        warn,
      ]),
    ).toBe(false);
    expect(
      undoneByOwnRestore([restore(T_LATER)], self, "warning", [{ ...warn, createdAt: null }]),
    ).toBe(false);
    // a report never reviewed has only its actions to go by
    expect(
      undoneByOwnRestore([restore(T_LATER)], { id: MINE_ID, reviewed_at: null }, "warning", [warn]),
    ).toBe(true);
  });

  it("leaves this report's own warning out of what it may clear once its own Restore cleared it", () => {
    const f = facts({
      resolutionNotes: "Warning issued — abuse",
      account: { suspendedAt: null, moderationState: "warned" },
      actions: [warn, restore(T_LATER)],
    });
    expect(planRestore(f).steps).toEqual([]);
    expect(planRestore({ ...f, actions: [warn] }).steps).toEqual([{ target: "warning" }]);
  });
});
