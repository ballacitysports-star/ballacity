import { expect, it } from "vitest";

/**
 * The Restore rule, pure (moderation-restore.test.ts holds the rest): a report's notes alone do not make a warning its
 * own against an audit entry of another report's Warn that records writing it (recordedWarners, warningRestoreBlocker
 * "recordedByOther"), since a moderator can type any notes with Resolve.
 */

import {
  RESTORE_KEEPS_WARNING,
  keptSentence,
  keptWarning,
  planRestore,
  recordedWarners,
  warningRestoreBlocker,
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

/** This report's own Suspend as an action records it now, on an account nobody had restricted. */
const restricted = (action: string) =>
  act(MINE_ID, action, {
    suspendedAt: T_MINE,
    moderationState: action === "user.ban" ? "banned" : "suspended",
    previousState: "active",
    fresh: true,
    actedAt: T_MINE,
    createdAt: T_MINE,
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

it("does not own a warning by its notes alone when another report's Warn recorded writing it (finding: typed notes)", () => {
  // OTHER's Warn wrote the warning and was then dismissed; this report never warned, but its notes, typed with Resolve,
  // say "Warning issued"
  const otherWarned = act(OTHER_ID, "user.warn", {
    actedAt: T_EARLIER,
    moderationState: "warned",
  });
  expect(recordedWarners([otherWarned], MINE_ID)).toEqual([OTHER_ID]);
  const p = planRestore(
    facts({
      resolutionNotes: "Warning issued",
      account: { suspendedAt: null, moderationState: "warned" },
      actions: [otherWarned],
    }),
  );
  expect(p.steps).toEqual([]);
  expect(p.keeps).toEqual([keptWarning(RESTORE_KEEPS_WARNING.recordedByOther, [OTHER_ID])]);
  expect(keptSentence(p.keeps[0])).toBe(
    "The warning stays: only this report's notes say its Warn issued it, and the audit log records another report's Warn issuing it (report 22222222).",
  );
  // its own recorded Warn, or one recorded before Warn recorded its writes, still owns it
  for (const own of [
    act(MINE_ID, "user.warn", { actedAt: T_MINE, moderationState: "warned" }),
    act(MINE_ID, "user.warn"),
  ]) {
    expect(
      planRestore(
        facts({
          resolutionNotes: "Warning issued",
          account: { suspendedAt: null, moderationState: "warned" },
          actions: [otherWarned, own],
        }),
      ).steps,
    ).toEqual([{ target: "warning" }]);
  }
  // what does not count against the notes: a Warn that wrote nothing, an older entry, this report's own, and one whose
  // own Restore cleared it since
  expect(
    recordedWarners(
      [
        act(OTHER_ID, "user.warn", { actedAt: T_EARLIER }),
        act("33333333-3333-4333-8333-333333333333", "user.warn"),
        act(MINE_ID, "user.warn", { actedAt: T_MINE, moderationState: "warned" }),
        otherWarned,
        act(OTHER_ID, "user.restore", { undid: ["warning"], createdAt: T_LATER }),
      ],
      MINE_ID,
    ),
  ).toEqual([]);
  expect(
    warningRestoreBlocker({
      resolutionNotes: "Warning issued",
      ownWarnings: 0,
      otherReports: 1,
      recordedByOthers: [OTHER_ID],
    }),
  ).toBe("otherReport");
  // a lift of this report's own Suspend that replaced that warning goes back to it, not to 'active'
  const lift = planRestore(
    facts({
      resolutionNotes: "Warning issued",
      account: { suspendedAt: T_MINE, moderationState: "suspended" },
      actions: [otherWarned, { ...restricted("user.suspend"), previousState: "warned" }],
    }),
  ).steps[0];
  expect(lift).toMatchObject({ target: "account", to: "warned", warnedBy: "already" });
});
