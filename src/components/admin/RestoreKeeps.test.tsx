// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RestoreKeeps } from "./RestoreKeeps";
import {
  MESSAGE_STAYS_REMOVED,
  RESTORE_KEEPS,
  keptSentence,
  restoreKeeps,
  type RestoreFacts,
} from "@/lib/moderation-restore";

/**
 * The moderation queue card says, before Restore runs, what Restore would keep in place, for every report type. The
 * card's sentences come from the same rule Restore runs (moderation-restore.ts), built here from the same facts.
 */

/** This report's action: the change's timestamp and its reviewed_at, as PostgREST returns them. */
const T_MINE = "2026-11-27T11:00:00.123+00:00";
const T_LATER = "2026-11-27T12:30:00.456+00:00";

const facts = (over: Partial<RestoreFacts> = {}): RestoreFacts => ({
  resolutionNotes: null,
  reviewedAt: T_MINE,
  account: { suspendedAt: null, moderationState: "active" },
  otherAccountReports: 0,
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

afterEach(cleanup);

describe("RestoreKeeps (moderation queue card)", () => {
  it("shows nothing when Restore keeps nothing", () => {
    card(facts());
    expect(screen.queryByText("Restore keeps in place")).toBeNull();
  });

  describe("an account", () => {
    const banned = (at: string | null, state = "banned") => ({
      account: { suspendedAt: at, moderationState: state },
    });
    const stays = (state: "banned" | "suspended", why: string) =>
      keptSentence({ target: "account", state, why });

    it("warns of nothing when Restore would lift this report's own ban", () => {
      card(facts({ resolutionNotes: "Account banned — abuse", ...banned(T_MINE) }));
      expect(kept()).toEqual([]);
    });

    it("warns that a later ban by another report stays, and where a superadmin lifts it", () => {
      card(
        facts({ resolutionNotes: "Account suspended", ...banned(T_LATER), otherAccountReports: 1 }),
      );
      expect(screen.getByText("Restore keeps in place")).toBeTruthy();
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.otherReport)]);
      expect(kept()[0]).toContain(
        "A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account.",
      );
    });

    it("warns that a superadmin's suspension stays", () => {
      card(facts({ resolutionNotes: "Account banned", ...banned(T_LATER, "active") }));
      expect(kept()).toEqual([stays("suspended", RESTORE_KEEPS.account.changedSince)]);
    });

    it("warns that a superadmin's later suspension of this report's suspended account stays", () => {
      card(facts({ resolutionNotes: "Account suspended", ...banned(T_LATER, "suspended") }));
      expect(kept()).toEqual([stays("suspended", RESTORE_KEEPS.account.changedSince)]);
    });

    it("warns that the ban stays once this report's reviewed_at changed after its Ban", () => {
      card(facts({ resolutionNotes: "Account banned", reviewedAt: T_LATER, ...banned(T_MINE) }));
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.changedSince)]);
    });

    it("warns that a ban this report did not make stays", () => {
      card(facts({ resolutionNotes: "Warning issued", ...banned(T_MINE) }));
      expect(kept()).toEqual([stays("banned", RESTORE_KEEPS.account.notThisReport)]);
    });

    it("warns of nothing for a warning, which Restore clears", () => {
      card(facts({ account: { suspendedAt: null, moderationState: "warned" } }));
      expect(kept()).toEqual([]);
    });
  });

  describe.each(["game", "reel", "post"] as const)("a %s", (target) => {
    const notes = { game: "Game hidden", reel: "Reel hidden", post: "Post hidden" }[target];
    const hidden = (hiddenAt: string | null, otherReports = 0) => ({
      resolutionNotes: `${notes} — abuse`,
      content: [{ target, hiddenAt, otherReports }],
    });
    const stays = (why: string) => keptSentence({ target, state: "hidden", why });
    const WHY = RESTORE_KEEPS[target];

    it("warns of nothing when Restore would undo this report's own hide", () => {
      card(facts(hidden(T_MINE)));
      expect(kept()).toEqual([]);
    });

    it("warns that a later superadmin hide stays", () => {
      card(facts(hidden(T_LATER)));
      expect(kept()).toEqual([stays(WHY.changedSince)]);
    });

    it("warns that another moderator's later hide through another report stays", () => {
      card(facts(hidden(T_LATER, 1)));
      expect(kept()).toEqual([stays(WHY.otherReport)]);
    });

    it("warns that it stays hidden while another report about it is acted on", () => {
      card(facts(hidden(T_MINE, 1)));
      expect(kept()).toEqual([stays(WHY.otherReport)]);
    });

    it("warns that a hide this report's notes do not claim stays", () => {
      card(facts({ ...hidden(T_MINE), resolutionNotes: "Warning issued — abuse" }));
      expect(kept()).toEqual([stays(WHY.notThisReport)]);
    });

    it("warns that it stays hidden once this report's reviewed_at changed after its hide", () => {
      card(facts({ ...hidden(T_MINE), reviewedAt: T_LATER }));
      expect(kept()).toEqual([stays(WHY.changedSince)]);
    });

    it("warns of nothing when it is not hidden", () => {
      card(facts(hidden(null)));
      expect(kept()).toEqual([]);
    });
  });

  it("warns that a removed message stays removed", () => {
    card(facts({ messageRemoved: true }));
    expect(kept()).toEqual([
      keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED }),
    ]);
  });

  it("lists everything Restore would keep, the account first", () => {
    card(
      facts({
        resolutionNotes: "Message removed — abuse",
        account: { suspendedAt: T_LATER, moderationState: "banned" },
        messageRemoved: true,
      }),
    );
    expect(kept()).toEqual([
      "The account stays banned: this report did not suspend or ban it. A superadmin lifts the suspension on /superadmin, Users & profiles, Restore account.",
      "The message stays removed: Restore never brings a message back.",
    ]);
  });
});
