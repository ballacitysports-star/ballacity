import { describe, expect, it } from "vitest";
import {
  checkStateOf,
  payEntryView,
  payManualMethodsStep,
  rosterCountState,
  ROSTER_COUNT_DEADLINE_MS,
  ROSTER_FULL_MESSAGE,
} from "./pay-entry-gate";
import { resolveJoinGate, type JoinState } from "./live-status";
import { PAYMENTS_GUARDIAN_APPROVAL_MESSAGE } from "./payments-policy";
import type { Game } from "./sample-data";

/**
 * The pay page's bounded waits (docs/paid-path-gates.md section 5a, "Bounded waits"): a guardian check that did not
 * answer within GUARDIAN_CHECK_DEADLINE_MS (src/hooks/use-game-payment-guardian-ready.ts) comes in as 'error', and a
 * roster count still unknown after ROSTER_COUNT_DEADLINE_MS is 'error' (rosterCountState). Either is the "We couldn't
 * check…" card with Retry, never an answer: never clear, never "not full", never the handles.
 */

const open = { locked: false, reason: "", joinState: "open" as const };
const allowed = { allowed: true, level: "allowed" as const, reason: null };
const fresh = { holdsPlace: false, paymentIn: false, approved: false };
const inFlowCases = [
  { name: "holds a place", holdsPlace: true, paymentIn: false, approved: false },
  { name: "has a payment in", holdsPlace: false, paymentIn: true, approved: false },
  { name: "is approved", holdsPlace: false, paymentIn: false, approved: true },
];

/** The real join gate for a game in each lock state (as in pay-entry-gate.test.ts). */
function gateFor(state: JoinState) {
  const now = Date.parse("2026-11-14T18:00:00Z");
  const base = {
    id: "g",
    date: new Date(now + 24 * 3600_000).toISOString(),
    duration: "90 min",
    status: "scheduled",
  } as unknown as Game;
  const game: Game = {
    ...base,
    ...(state === "cancelled" ? { status: "cancelled" } : {}),
    ...(state === "completed" ? { date: new Date(now - 5 * 3600_000).toISOString() } : {}),
    ...(state === "in_progress" ? { date: new Date(now - 30 * 60_000).toISOString() } : {}),
    ...(state === "closed_by_host" ? { joinsClosed: true } : {}),
    ...(state === "closed_cutoff"
      ? { date: new Date(now + 30 * 60_000).toISOString(), signupCutoffMin: 60 }
      : {}),
  } as Game;
  const gate = resolveJoinGate(game, now);
  expect(gate.joinState).toBe(state);
  return gate;
}

describe("a check past its deadline (the guardian checks and the roster count): 'check_failed', never an answer", () => {
  const readyChild = {
    state: "ready" as const,
    value: { participation: allowed, payments: allowed, ageUnknown: false },
  };
  const roomy = { state: "ready" as const, value: { count: 3, maxPlayers: 10 } };
  const base = {
    ...fresh,
    flow: "ready" as const,
    gate: open,
    child: readyChild,
    guardian: { state: "ready" as const, value: true },
    paymentStarted: false,
    roster: roomy,
  };
  /** What useGamePaymentGuardianReady reports once its deadline passed with no answer (data dropped, isError). */
  const guardianPastDeadline = checkStateOf<boolean>({ data: undefined, isError: true });
  const rosterOf = (liveCount: number | undefined, waitExpired: boolean, maxPlayers = 10) => {
    const count = rosterCountState({ liveCount, store: "loading", read: "out", waitExpired });
    return count.state === "ready"
      ? { state: "ready" as const, value: { count: count.value, maxPlayers } }
      : count;
  };
  const flows = ["loading", "error", "ready"] as const;
  const gates = [
    open,
    gateFor("closed_by_host"),
    gateFor("in_progress"),
    gateFor("closed_cutoff"),
    gateFor("completed"),
  ];

  it("waits 6 s for the roster count, as for the page's other entry reads", () => {
    expect(ROSTER_COUNT_DEADLINE_MS).toBe(6000);
  });

  describe("rosterCountState", () => {
    const stores = ["loading", "ready", "error"] as const;
    const reads = ["none", "out", "settled"] as const;

    it("is loading while something still out may bring the count and the wait has not run out", () => {
      // The wait's read by id is out: it may bring the count, whatever the store's full read did.
      for (const store of stores) {
        expect(
          rosterCountState({ liveCount: undefined, store, read: "out", waitExpired: false }),
        ).toEqual({ state: "loading" });
      }
      // The store's full read is out.
      for (const read of ["none", "settled"] as const) {
        expect(
          rosterCountState({ liveCount: undefined, store: "loading", read, waitExpired: false }),
        ).toEqual({ state: "loading" });
      }
      // Not waited for yet (no read sent): as before, loading unless the store's read failed.
      expect(
        rosterCountState({
          liveCount: undefined,
          store: "ready",
          read: "none",
          waitExpired: false,
        }),
      ).toEqual({ state: "loading" });
    });

    it("is an error once the wait ran out with no count, whatever is still out", () => {
      for (const store of stores) {
        for (const read of reads) {
          expect(
            rosterCountState({ liveCount: undefined, store, read, waitExpired: true }),
          ).toEqual({ state: "error" });
        }
      }
    });

    it("is an error at once when nothing still out can bring the count", () => {
      // The store's read failed, and no read by id is out.
      for (const read of ["none", "settled"] as const) {
        expect(
          rosterCountState({ liveCount: undefined, store: "error", read, waitExpired: false }),
        ).toEqual({ state: "error" });
      }
      // The store loaded without the count, and the read by id settled without it (no such game for this viewer).
      expect(
        rosterCountState({
          liveCount: undefined,
          store: "ready",
          read: "settled",
          waitExpired: false,
        }),
      ).toEqual({ state: "error" });
    });

    it("uses a count whenever the store has one: in time, late, or from a read by id after a failed read", () => {
      for (const store of stores) {
        for (const read of reads) {
          for (const waitExpired of [false, true]) {
            expect(rosterCountState({ liveCount: 7, store, read, waitExpired })).toEqual({
              state: "ready",
              value: 7,
            });
            // An empty roster is a count, not "no count".
            expect(rosterCountState({ liveCount: 0, store, read, waitExpired })).toEqual({
              state: "ready",
              value: 0,
            });
          }
        }
      }
    });
  });

  describe("the guardian check", () => {
    it("is 'check_failed' once its deadline passed, for every viewer and game state: never clear, never the handles", () => {
      for (const flow of flows) {
        for (const gate of [...gates, gateFor("cancelled")]) {
          for (const c of [fresh, ...inFlowCases]) {
            for (const paymentStarted of [false, true]) {
              for (const isHost of [false, true]) {
                expect(
                  payEntryView({
                    ...base,
                    ...c,
                    flow,
                    gate,
                    paymentStarted,
                    isHost,
                    guardian: guardianPastDeadline,
                  }),
                ).toEqual({ kind: "check_failed" });
              }
            }
          }
        }
      }
    });

    it("is 'check_failed' past its deadline even when the roster count is unknown too", () => {
      expect(
        payEntryView({
          ...base,
          guardian: guardianPastDeadline,
          roster: rosterOf(undefined, false),
        }),
      ).toEqual({ kind: "check_failed" });
    });

    it("moves on with an answer that comes after the deadline", () => {
      expect(payEntryView({ ...base, guardian: { state: "ready", value: true } })).toEqual({
        kind: "clear",
      });
      expect(payEntryView({ ...base, guardian: { state: "ready", value: false } })).toMatchObject({
        kind: "blocked",
        block: { kind: "guardian", message: PAYMENTS_GUARDIAN_APPROVAL_MESSAGE },
      });
    });

    it("the manual-claim check past its deadline holds back the manual methods (PayPal kept beside them)", () => {
      const step = payManualMethodsStep({
        manualClaim: guardianPastDeadline,
        hasManualMethods: true,
        paypalOffered: true,
        paypalSettled: true,
        methodPicked: false,
        paymentStarted: false,
        managedAccount: false,
      });
      expect(step).toEqual({ kind: "check_failed", paypal: true });
      expect(
        payManualMethodsStep({
          manualClaim: guardianPastDeadline,
          hasManualMethods: true,
          paypalOffered: false,
          paypalSettled: true,
          methodPicked: true,
          paymentStarted: true,
          managedAccount: false,
        }),
      ).toEqual({ kind: "check_failed", paypal: false });
    });
  });

  describe("the roster count", () => {
    it("is 'checking' before the deadline and 'check_failed' after it, for a viewer not on the roster", () => {
      expect(payEntryView({ ...base, roster: rosterOf(undefined, false) })).toEqual({
        kind: "checking",
      });
      expect(payEntryView({ ...base, roster: rosterOf(undefined, true) })).toEqual({
        kind: "check_failed",
      });
    });

    it("an unknown count past the deadline is never clear and never 'full', whatever the flow state or the game", () => {
      for (const flow of flows) {
        for (const gate of gates) {
          for (const c of [fresh, { ...fresh, approved: true }, { ...fresh, paymentIn: true }]) {
            for (const paymentStarted of [false, true]) {
              const view = payEntryView({
                ...base,
                ...c,
                flow,
                gate,
                paymentStarted,
                roster: rosterOf(undefined, true),
              });
              expect(view.kind, JSON.stringify({ flow, gate: gate.joinState, c })).not.toBe(
                "clear",
              );
              if (view.kind === "blocked") expect(view.block.kind).not.toBe("full");
            }
          }
        }
      }
    });

    it("on an open game it is the Retry card past the deadline, whatever the flow state", () => {
      for (const flow of flows) {
        for (const c of [fresh, { ...fresh, approved: true }, { ...fresh, paymentIn: true }]) {
          expect(payEntryView({ ...base, ...c, flow, roster: rosterOf(undefined, true) })).toEqual({
            kind: "check_failed",
          });
        }
      }
    });

    it("moves on with a count that comes after the deadline: room is clear, a full roster is the full block", () => {
      expect(payEntryView({ ...base, roster: rosterOf(4, true) })).toEqual({ kind: "clear" });
      expect(payEntryView({ ...base, roster: rosterOf(10, true) })).toEqual({
        kind: "blocked",
        block: { kind: "full", message: ROSTER_FULL_MESSAGE },
        paymentStarted: false,
      });
    });

    it("does not hold a viewer on the roster or the host past the deadline (they never wait for the count)", () => {
      expect(
        payEntryView({ ...base, holdsPlace: true, roster: rosterOf(undefined, true) }),
      ).toEqual({
        kind: "clear",
      });
      expect(payEntryView({ ...base, isHost: true, roster: rosterOf(undefined, true) })).toEqual({
        kind: "clear",
      });
    });

    it("an account-level block still shows at once, whatever the count", () => {
      expect(
        payEntryView({
          ...base,
          guardian: { state: "ready", value: false },
          roster: rosterOf(undefined, true),
        }),
      ).toMatchObject({ kind: "blocked", block: { kind: "guardian" } });
    });
  });

  describe("a failed flow read (the viewer's request, payments or places) is unchanged", () => {
    it("is 'check_failed' for a block a place, a payment or an approval could lift", () => {
      expect(payEntryView({ ...base, flow: "error", roster: rosterOf(10, false) })).toEqual({
        kind: "check_failed",
      });
      expect(payEntryView({ ...base, flow: "error", roster: rosterOf(undefined, false) })).toEqual({
        kind: "check_failed",
      });
      expect(payEntryView({ ...base, flow: "error", gate: gateFor("closed_by_host") })).toEqual({
        kind: "check_failed",
      });
    });

    it("is clear when nothing it could lift stands in the way", () => {
      expect(payEntryView({ ...base, flow: "error", roster: rosterOf(4, false) })).toEqual({
        kind: "clear",
      });
    });
  });
});
