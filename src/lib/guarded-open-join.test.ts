import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Task #71: a minor with a linked guardian on an open game (no host approval) used to be offered "Join Run" or
 * "Pay Host" with no request, so the database refused them and their guardian had nothing to approve. They now ask
 * their parent; the request goes to the guardian alone and stays out of the host's queue while the game is open.
 */

const settingsRows: { game_id: string; requires_approval: boolean | null }[] = [];
let settingsError: { message: string } | null = null;
const settingsQueries: string[][] = [];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table !== "game_payment_settings") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          in: (_col: string, ids: string[]) => {
            settingsQueries.push(ids);
            return Promise.resolve({
              data: settingsError ? null : settingsRows.filter((r) => ids.includes(r.game_id)),
              error: settingsError,
            });
          },
        }),
      };
    },
  },
}));

const {
  ASK_PARENT_LABEL,
  asksParent,
  guardedOpenCopy,
  guardedOpenStep,
  guardianOnlyJoin,
  guardianOnlyRequestKey,
  hostAnswersRequest,
  isGuardianOnlyRequest,
  listablePlayerRequests,
  playerRequestLine,
} = await import("./guarded-open-join");
const { joinWait, playerWaitCopy } = await import("./join-guardian-status");
const { PAYMENTS_GUARDIAN_APPROVAL_MESSAGE } = await import("./payments-policy");
const { paymentSubmissionErrorMessage } = await import("./user-error");
const { withoutGuardianOnly } = await import("./payments");

beforeEach(() => {
  settingsRows.length = 0;
  settingsQueries.length = 0;
  settingsError = null;
});

describe("who asks their parent instead of joining", () => {
  it("a guarded player on an open game", () => {
    expect(guardianOnlyJoin({ isHost: false, hasGuardian: true, requiresApproval: false })).toBe(
      true,
    );
  });

  it("not on a game that needs the host (the usual request, answered by both)", () => {
    expect(guardianOnlyJoin({ isHost: false, hasGuardian: true, requiresApproval: true })).toBe(
      false,
    );
  });

  it("not a player with no guardian, nor the host", () => {
    expect(guardianOnlyJoin({ isHost: false, hasGuardian: false, requiresApproval: false })).toBe(
      false,
    );
    expect(guardianOnlyJoin({ isHost: true, hasGuardian: true, requiresApproval: false })).toBe(
      false,
    );
  });
});

// Task #71 review.
describe("who asks their parent: age group and payments", () => {
  const open = { isHost: false, hasGuardian: true, requiresApproval: false };

  it("a guarded 16-17 asks on a paid open game", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: true, canPay: true, viewerAge: 16 })).toBe(true);
  });

  it("a guarded 13-15 who cannot pay is not sent to the parent on a paid game (no place could follow)", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: true, canPay: false, viewerAge: 14 })).toBe(false);
  });

  it("on a free game a 13-15 still asks", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: false, canPay: false, viewerAge: 14 })).toBe(true);
  });

  it("an adult whose link is still active joins a free game directly, as the database allows", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: false, viewerAge: 18 })).toBe(false);
  });

  it("but still asks on a paid game, where the payment gate checks the link itself", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: true, canPay: true, viewerAge: 18 })).toBe(true);
  });

  it("an unknown age counts as a minor", () => {
    expect(guardianOnlyJoin({ ...open, isPaid: false, viewerAge: null })).toBe(true);
    expect(guardianOnlyJoin({ ...open, isPaid: false })).toBe(true);
  });
});

describe("the main button asks the parent only while no payment is under way", () => {
  it("asks first, and again after a no", () => {
    expect(asksParent("ask_parent", undefined)).toBe(true);
    expect(asksParent("declined", null)).toBe(true);
    expect(asksParent("declined", "rejected")).toBe(true);
  });

  it("after a no with a payment pending or verified, the button follows the payment instead", () => {
    expect(asksParent("declined", "pending")).toBe(false);
    expect(asksParent("declined", "verified")).toBe(false);
    expect(asksParent("ask_parent", "pending")).toBe(false);
  });

  it("never while waiting, once cleared, or off the parent-only path", () => {
    expect(asksParent("waiting_parent", undefined)).toBe(false);
    expect(asksParent("cleared", undefined)).toBe(false);
    expect(asksParent(null, undefined)).toBe(false);
  });
});

describe("where the player stands", () => {
  it("no request yet: ask", () => {
    expect(guardedOpenStep(null)).toBe("ask_parent");
    expect(ASK_PARENT_LABEL).toBe("Ask your parent");
  });

  it("asked, no answer: waiting; the host's own status does not matter", () => {
    expect(guardedOpenStep({ status: "pending", guardian_approved_at: null })).toBe(
      "waiting_parent",
    );
    expect(guardedOpenStep({ status: "approved" })).toBe("waiting_parent");
  });

  it("the parent said yes: cleared to join or pay, with the request still pending for the host", () => {
    expect(
      guardedOpenStep({ status: "pending", guardian_approved_at: "2026-11-11T10:00:00Z" }),
    ).toBe("cleared");
  });

  it("declined: may ask again", () => {
    expect(guardedOpenStep({ status: "rejected", guardian_approved_at: null })).toBe("declined");
  });

  it("tells the player the host does not need to answer, and what to do next", () => {
    expect(guardedOpenCopy("ask_parent", { isPaid: false }).body).toMatch(/doesn't need the host/);
    expect(guardedOpenCopy("waiting_parent", { isPaid: false }).body).toMatch(
      /host doesn't need to answer/,
    );
    expect(guardedOpenCopy("cleared", { isPaid: false }).body).toMatch(/Join Game/);
    expect(guardedOpenCopy("cleared", { isPaid: true }).body).toMatch(/Pay the host/);
    expect(guardedOpenCopy("declined", { isPaid: false, declinedByGuardian: true }).title).toMatch(
      /parent said no/,
    );
    expect(guardedOpenCopy("declined", { isPaid: false }).title).toMatch(/declined/);
  });
});

describe("the waiting banner on an open game", () => {
  it("waits on the parent only, never the host", () => {
    const w = joinWait({
      hostStatus: "pending",
      needsGuardian: true,
      guardianApproved: false,
      hostAnswers: false,
    })!;
    expect(w).toEqual({ onParent: true, onHost: false, guardianOnly: true });
    const copy = playerWaitCopy(w);
    expect(copy.title).toBe("Waiting for your parent");
    expect(copy.title).not.toMatch(/host/i);
    expect(copy.body).not.toMatch(/host said yes/i);
  });

  it("nothing to wait for once the parent approved", () => {
    expect(
      joinWait({
        hostStatus: "pending",
        needsGuardian: true,
        guardianApproved: true,
        hostAnswers: false,
      }),
    ).toBeNull();
  });

  it("a game that needs the host is unchanged", () => {
    expect(
      joinWait({ hostStatus: "pending", needsGuardian: true, guardianApproved: false }),
    ).toEqual({ onParent: true, onHost: true });
  });
});

// Owner decision 2026-11-29: the wait copy no longer says the parent was told. The guardian's notice is best effort
// and the ask limits can skip it, so the words end at where the parent approves.
describe("the wait copy does not claim the parent was told", () => {
  const waits = [
    { onParent: true, onHost: true },
    { onParent: true, onHost: false },
    { onParent: true, onHost: false, guardianOnly: true },
  ] as const;

  it("each waiting banner ends at the Parent Center", () => {
    const bodies = [
      guardedOpenCopy("waiting_parent", { isPaid: false }).body,
      ...waits.map((w) => playerWaitCopy(w).body),
    ];
    for (const body of bodies) {
      expect(body).toMatch(/in their Parent Center\./);
      expect(body).not.toMatch(/let them know|we've told|has been told/i);
    }
    expect(guardedOpenCopy("waiting_parent", { isPaid: false }).body).toBe(
      "You're not in yet. Your parent can approve this game in their Parent Center. The host doesn't need to answer.",
    );
    expect(playerWaitCopy(waits[0]).body).toBe(
      "Both have to say yes before you're in. Your parent can approve this in their Parent Center.",
    );
    expect(playerWaitCopy(waits[1]).body).toBe(
      "You're not on the roster until your parent approves. They can do it in their Parent Center.",
    );
  });

  it("no copy in either module says it", () => {
    for (const file of ["./guarded-open-join.ts", "./join-guardian-status.ts"]) {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(src, file).not.toMatch(/let them know/i);
    }
  });
});

describe("what the host is asked to answer", () => {
  const mine = { game_id: "open", idempotency_key: guardianOnlyRequestKey("open") };

  it("marks a request sent to the guardian alone", () => {
    expect(isGuardianOnlyRequest(mine)).toBe(true);
    expect(isGuardianOnlyRequest({ idempotency_key: "join:open" })).toBe(false);
    expect(isGuardianOnlyRequest({ idempotency_key: null })).toBe(false);
    expect(isGuardianOnlyRequest(null)).toBe(false);
  });

  it("the host does not answer it while the game is open, and does once approval is on", () => {
    expect(hostAnswersRequest(mine, false)).toBe(false);
    expect(hostAnswersRequest(mine, true)).toBe(true);
    // No settings row: request-to-join, so the host answers.
    expect(hostAnswersRequest(mine, undefined)).toBe(true);
    expect(hostAnswersRequest(mine, null)).toBe(true);
  });

  it("every other request stays with the host", () => {
    expect(hostAnswersRequest({ idempotency_key: "join:open" }, false)).toBe(true);
  });

  it("drops only guardian-only requests on open games from the host's list", async () => {
    settingsRows.push(
      { game_id: "open", requires_approval: false },
      { game_id: "queue", requires_approval: true },
    );
    const rows = [
      mine,
      { game_id: "open", idempotency_key: "join:open" },
      { game_id: "queue", idempotency_key: guardianOnlyRequestKey("queue") },
      { game_id: "nosettings", idempotency_key: guardianOnlyRequestKey("nosettings") },
    ];
    const kept = await withoutGuardianOnly(rows);
    expect(kept).toEqual(rows.slice(1));
    expect(settingsQueries).toEqual([["open", "queue", "nosettings"]]);
  });

  it("reads nothing when no request is guardian-only", async () => {
    const rows = [{ game_id: "g", idempotency_key: "join:g" }];
    expect(await withoutGuardianOnly(rows)).toEqual(rows);
    expect(settingsQueries).toHaveLength(0);
  });

  it("keeps everything if the settings cannot be read", async () => {
    settingsError = { message: "boom" };
    expect(await withoutGuardianOnly([mine])).toEqual([mine]);
  });
});

describe("a refused payment before the parent approved", () => {
  it("is a next step, not the database's code", () => {
    const msg = paymentSubmissionErrorMessage(
      "GUARDIAN_APPROVAL_REQUIRED: a parent or guardian has to approve this game before a payment can be sent.",
    );
    expect(msg).toBe(PAYMENTS_GUARDIAN_APPROVAL_MESSAGE);
    expect(msg).not.toMatch(/GUARDIAN_APPROVAL_REQUIRED/);
    expect(msg).toMatch(/parent/);
  });
});

// Task #71 review: the child's own request card on the Me tab.
describe("the child's request card", () => {
  const key = "guardian-only:g1";
  it("a request to the parent waits on the parent, never the host", () => {
    expect(playerRequestLine({ status: "pending", idempotency_key: key })).toBe(
      "Waiting for your parent",
    );
    expect(
      playerRequestLine({
        status: "pending",
        idempotency_key: key,
        guardian_approved_at: "2026-11-11T00:00:00Z",
      }),
    ).toBe("Your parent said yes. Open the game to join.");
  });

  it("a child the host removed waits on the host too (20261202100000), so the parent's yes is not the end", () => {
    const opts = { removedByHost: true };
    expect(playerRequestLine({ status: "pending", idempotency_key: key }, opts)).toBe(
      "Waiting for your parent and the host",
    );
    expect(
      playerRequestLine(
        { status: "pending", idempotency_key: key, guardian_approved_at: "2026-11-11T00:00:00Z" },
        opts,
      ),
    ).toBe("Your parent said yes. Waiting for the host to let you back in.");
    // An ordinary request already reads as waiting on the host.
    expect(playerRequestLine({ status: "pending", idempotency_key: "k" }, opts)).toBe(
      "Waiting for host approval",
    );
  });

  it("a guardian's no is the parent's, not the host's", () => {
    expect(
      playerRequestLine({
        status: "rejected",
        idempotency_key: key,
        reviewer_notes: "Declined by guardian",
      }),
    ).toBe("Declined by your parent.");
    expect(playerRequestLine({ status: "rejected", reviewer_notes: "Declined by guardian" })).toBe(
      "Declined by your parent.",
    );
  });

  it("an ordinary request reads as before", () => {
    expect(playerRequestLine({ status: "pending", idempotency_key: "k" })).toBe(
      "Waiting for host approval",
    );
    expect(playerRequestLine({ status: "rejected", reviewer_notes: null })).toBe(
      "Declined by host.",
    );
  });

  it("an approved request says the host approved it, never that the player is on the roster", () => {
    // The host's approval places no one: on a paid game only a verified payment does, and the server can verify one
    // and still not place the player (game full, ended or closed). The request does not say which game it is.
    const approvedRequests = [
      { status: "approved" as const },
      { status: "approved" as const, idempotency_key: "k" },
      { status: "approved" as const, idempotency_key: key },
      { status: "approved" as const, idempotency_key: key, guardian_approved_at: "2026-11-11" },
      { status: "approved" as const, reviewer_notes: "Invited by the host" },
    ];
    for (const r of approvedRequests) {
      for (const opts of [undefined, { removedByHost: false }, { removedByHost: true }]) {
        const line = playerRequestLine(r, opts);
        expect(line).toBe("Approved by the host.");
        expect(line).not.toMatch(/roster|you're in|all set|spot/i);
      }
    }
  });

  it("a request to the parent drops out of the list once the child is on the roster", () => {
    const rows = [
      { id: "a", game_id: "g1", status: "pending", idempotency_key: key },
      { id: "b", game_id: "g2", status: "pending", idempotency_key: "guardian-only:g2" },
      { id: "c", game_id: "g3", status: "pending", idempotency_key: "k3" },
      { id: "d", game_id: "g1", status: "rejected", idempotency_key: key },
    ];
    expect(listablePlayerRequests(rows, ["g1", "g3"]).map((r) => r.id)).toEqual(["b", "c", "d"]);
    expect(listablePlayerRequests(rows, []).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });
});
