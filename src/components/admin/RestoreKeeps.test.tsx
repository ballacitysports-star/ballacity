// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RestoreKeeps } from "./RestoreKeeps";
import {
  GUARDIAN_MADE_MEDIA_PRIVATE,
  HOST_HIDE_STAYS,
  MESSAGE_STAYS_REMOVED,
  NO_REEL_SCREEN,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  keptAccount,
  keptSentence,
  keptState,
  keptWarning,
  restoreKeeps,
  type ReportAction,
  type RestoreFacts,
} from "@/lib/moderation-restore";

/**
 * The moderation queue card says, before Restore runs, what Restore would keep in place, or that it would change
 * nothing while another report keeps this report's own action, for every report type. A change only a report's notes
 * and reviewed_at tie to it (an older action) is one Restore keeps for a superadmin, and the card says so first (owner
 * decision 2026-11-29). The card's sentences come from the same rule Restore runs (moderation-restore.ts), built here
 * from the same facts; listReports builds the facts (moderation.functions.restore.test.ts and
 * moderation.functions.post-reports.test.ts).
 */

/** This report's action: the change's timestamp and its reviewed_at, as PostgREST returns them. */
const T_MINE = "2026-11-27T11:00:00.123+00:00";
const T_LATER = "2026-11-27T12:30:00.456+00:00";
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const facts = (over: Partial<RestoreFacts> = {}): RestoreFacts => ({
  reportId: ME,
  subjectType: "user",
  resolutionNotes: null,
  reviewedAt: T_MINE,
  account: { suspendedAt: null, moderationState: "active" },
  accountReports: [],
  actions: [],
  content: [],
  messageRemoved: false,
  ...over,
});
const card = (f: RestoreFacts) =>
  render(
    <dl>
      <RestoreKeeps keeps={restoreKeeps(f)} />
    </dl>,
  );
const kept = () => screen.queryAllByRole("listitem").map((li) => li.textContent);
const removal = (reportId: string, hiddenAt: string | null): ReportAction => ({
  reportId,
  action: "content.remove",
  hiddenAt,
  suspendedAt: null,
  createdAt: T_MINE,
});
/** This report's own Ban as its audit entry records it, on an account nobody had restricted. */
const ownBan = (at = T_MINE): ReportAction => ({
  reportId: ME,
  action: "user.ban",
  hiddenAt: null,
  suspendedAt: at,
  moderationState: "banned",
  previousState: "active",
  fresh: true,
  actedAt: at,
  createdAt: at,
});

afterEach(cleanup);

describe("RestoreKeeps (moderation queue card)", () => {
  it("shows nothing when Restore keeps nothing", () => {
    card(facts());
    expect(screen.queryByText("Restore keeps in place")).toBeNull();
  });

  it("says when it could not check, as listReports gives it", () => {
    render(
      <dl>
        <RestoreKeeps keeps={[RESTORE_CHECK_FAILED]} />
      </dl>,
    );
    expect(kept()).toEqual([RESTORE_CHECK_FAILED]);
  });

  describe("an account", () => {
    const banned = (at: string | null, state = "banned") => ({
      account: { suspendedAt: at, moderationState: state },
    });
    const stays = (state: string, why: string) => keptSentence(keptAccount(state, why));

    it("warns of nothing when Restore would lift this report's own ban", () => {
      card(
        facts({
          resolutionNotes: "Account banned — abuse",
          ...banned(T_MINE),
          actions: [ownBan()],
        }),
      );
      expect(kept()).toEqual([]);
    });

    it("warns that a ban only this report's notes tie to it stays, for a superadmin, even while another report banned too (owner decision 2026-11-29)", () => {
      const older = keptSentence(keptAccount("banned", RESTORE_KEEPS.account.olderAction));
      card(facts({ resolutionNotes: "Account banned — abuse", ...banned(T_MINE) }));
      expect(kept()).toEqual([older]);
      expect(kept()[0]).toContain(
        "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account",
      );
      cleanup();
      card(
        facts({
          resolutionNotes: "Account banned — abuse",
          ...banned(T_MINE),
          accountReports: [
            { id: OTHER, status: "escalated", resolution_notes: "Account banned — x" },
          ],
        }),
      );
      expect(kept()).toEqual([older]);
    });

    it("says Restore changes nothing while another report not dismissed banned the account too", () => {
      card(
        facts({
          resolutionNotes: "Account banned — abuse",
          ...banned(T_MINE),
          actions: [ownBan()],
          accountReports: [
            { id: OTHER, status: "escalated", resolution_notes: "Account banned — x" },
          ],
        }),
      );
      expect(screen.getByText("Restore keeps in place")).toBeTruthy();
      expect(kept()).toEqual([
        "Restore changes nothing while another report about this account that is not dismissed chose Suspend or Ban (report 22222222): this report's own suspension or ban stays, and so does the report. Dismiss that report first if its action no longer applies.",
      ]);
    });

    it("warns that a later ban stays, and where a superadmin lifts it", () => {
      card(facts({ resolutionNotes: "Account suspended", ...banned(T_LATER) }));
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.changedSince)]);
      expect(kept()[0]).toContain(
        "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its moderation state as it is.",
      );
    });

    it("warns that a superadmin's suspension stays", () => {
      card(facts({ resolutionNotes: "Account banned", ...banned(T_LATER, "active") }));
      expect(kept()).toEqual([stays("suspended", RESTORE_KEEPS.account.changedSince)]);
    });

    it("warns that a suspension that was already there when this report's Ban ran stays", () => {
      card(
        facts({ resolutionNotes: "Account banned (it was already restricted)", ...banned(T_MINE) }),
      );
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.already)]);
    });

    it("warns that a ban this report did not make stays", () => {
      card(facts({ resolutionNotes: "Warning issued", ...banned(T_MINE) }));
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.notThisReport)]);
    });

    it("names no screen once a superadmin lifted the suspension but left a state Restore cannot tell this report set", () => {
      card(facts({ resolutionNotes: "Account banned", ...banned(null) }));
      expect(kept()).toEqual([keptSentence(keptState("banned", RESTORE_KEEPS_STATE.unknown))]);
      expect(kept()[0]).not.toMatch(/superadmin/);
    });

    it("warns of nothing for a warning this report issued, which Restore clears", () => {
      card(facts({ resolutionNotes: "Warning issued", ...banned(null, "warned") }));
      expect(kept()).toEqual([]);
    });

    it("warns that a warning this report did not issue stays", () => {
      card(facts(banned(null, "warned")));
      expect(kept()).toEqual([keptSentence(keptWarning(RESTORE_KEEPS_WARNING.notThisReport))]);
    });
  });

  describe.each(["game", "reel", "post"] as const)("a %s", (target) => {
    const notes = { game: "Game hidden", reel: "Reel hidden", post: "Post hidden" }[target];
    const hidden = (hiddenAt: string | null, otherStatus?: string) => ({
      subjectType: target,
      resolutionNotes: `${notes} — abuse`,
      content: [
        {
          target,
          hiddenAt,
          reports: otherStatus ? [{ id: OTHER, status: otherStatus, resolution_notes: null }] : [],
        },
      ],
    });
    const stays = (why: string) => keptSentence({ target, state: "hidden", why });
    const WHY = RESTORE_KEEPS[target];

    it("warns of nothing when Restore would undo this report's own hide", () => {
      card(facts({ ...hidden(T_MINE), actions: [removal(ME, T_MINE)] }));
      expect(kept()).toEqual([]);
    });

    it("warns that a hide only this report's notes tie to it stays, and where a superadmin undoes it (owner decision 2026-11-29)", () => {
      const where = {
        game: "A superadmin lifts the moderators' hide on /superadmin, Content, Games.",
        reel: NO_REEL_SCREEN,
        post: "A superadmin unhides it on /superadmin, Content, Network posts.",
      }[target];
      const older = `The ${target} stays hidden: ${WHY.olderAction}. ${where}`;
      card(facts(hidden(T_MINE)));
      expect(kept()).toEqual([older]);
      cleanup();
      // kept, not refused, while another report keeps it
      card(facts(hidden(T_MINE, "resolved")));
      expect(kept()).toEqual([older]);
    });

    it("warns that a later hide stays, whoever made it", () => {
      card(facts(hidden(T_LATER)));
      expect(kept()).toEqual([stays(WHY.changedSince)]);
      cleanup();
      // another report acted on: ownership is judged first, and this report does not own a later hide
      card(facts(hidden(T_LATER, "resolved")));
      expect(kept()).toEqual([stays(WHY.changedSince)]);
    });

    it("says Restore changes nothing, and keeps the report, while another report keeps this report's own hide", () => {
      card(facts({ ...hidden(T_MINE, "resolved"), actions: [removal(ME, T_MINE)] }));
      expect(kept()).toEqual([
        `Restore changes nothing while ${WHY.otherReport} (report 22222222): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.`,
      ]);
      expect(screen.queryByText(/stays hidden/)).toBeNull();
    });

    it("knows this report's own hide after a second action, from its audit entry", () => {
      card(
        facts({
          ...hidden(T_MINE),
          resolutionNotes: "Warning issued — abuse",
          reviewedAt: T_LATER,
          actions: [removal(ME, T_MINE)],
        }),
      );
      expect(kept()).toEqual([]);
    });

    it("warns that a hide that was there before this report's Remove content stays", () => {
      const already = { game: "Game", reel: "Reel", post: "Post" }[target];
      card(facts({ ...hidden(T_MINE), resolutionNotes: `${already} already hidden — abuse` }));
      expect(kept()).toEqual([stays(WHY.already)]);
    });

    it("warns that a hide this report's notes do not claim stays", () => {
      card(facts({ ...hidden(T_MINE), resolutionNotes: "Warning issued — abuse" }));
      expect(kept()).toEqual([stays(WHY.notThisReport)]);
    });

    it("warns that it stays hidden once this report's reviewed_at changed after a hide it did not record", () => {
      card(facts({ ...hidden(T_MINE), reviewedAt: T_LATER }));
      expect(kept()).toEqual([stays(WHY.changedSince)]);
    });

    it("warns of nothing when it is not hidden", () => {
      card(facts(hidden(null)));
      expect(kept()).toEqual([]);
    });
  });

  it("says the host's own hide on a game stays, and a guardian's private media keeps a reel hidden", () => {
    card(
      facts({
        subjectType: "game",
        resolutionNotes: "Game hidden",
        actions: [removal(ME, T_MINE)],
        content: [{ target: "game", hiddenAt: T_MINE, reports: [], hostHidden: true }],
      }),
    );
    expect(kept()).toEqual([
      keptSentence({ target: "game", state: "hidden", why: HOST_HIDE_STAYS, screen: false }),
    ]);
    cleanup();
    card(
      facts({
        subjectType: "reel",
        resolutionNotes: "Reel hidden",
        actions: [removal(ME, T_MINE)],
        content: [
          {
            target: "reel",
            hiddenAt: T_MINE,
            reports: [],
            guardianHolds: [{ why: GUARDIAN_MADE_MEDIA_PRIVATE, changedAt: null }],
          },
        ],
      }),
    );
    expect(kept()).toEqual([
      keptSentence({
        target: "reel",
        state: "hidden",
        why: GUARDIAN_MADE_MEDIA_PRIVATE,
        screen: false,
      }),
    ]);
  });

  it("warns that a removed message stays removed", () => {
    card(facts({ messageRemoved: true }));
    expect(kept()).toEqual([
      keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED }),
    ]);
  });

  it("lists everything Restore would keep, the account first, and never promises a lift", () => {
    card(
      facts({
        resolutionNotes: "Message removed — abuse",
        account: { suspendedAt: T_LATER, moderationState: "banned" },
        messageRemoved: true,
      }),
    );
    expect(kept()).toEqual([
      "The account stays banned: this report's latest action did not suspend or ban it. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account, which leaves its moderation state as it is.",
      "The message stays removed: Restore never brings a message back.",
    ]);
    expect(screen.queryByText(/lifts the author's suspension or ban/)).toBeNull();
  });
});
