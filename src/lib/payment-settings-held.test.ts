import { describe, expect, it } from "vitest";
import type { GamePaymentSettings, GamePaymentSettingsInput } from "@/lib/payments";
import { holdsSent } from "./payment-settings-held";

/** A stored row, as the API hands it back: the deadline in "+00:00" form. */
const ROW: GamePaymentSettings = {
  id: "s1",
  game_id: "g1",
  host_id: "host-1",
  entry_fee: 20,
  accepted_method_ids: ["m-venmo", "m-cash"],
  payment_deadline: "2030-01-01T18:00:00+00:00",
  payment_hold_minutes: 60,
  refund_rule: "until_cutoff",
  late_refund_pct: 0,
  refund_policy: null,
  payment_instructions: "Put your name in the note.",
  requires_approval: true,
  payment_mode: "direct_host",
  created_at: "2026-12-01T09:00:00.000001+00:00",
  updated_at: "2026-12-06T17:50:01.654321+00:00",
};

/** What the game editor sent for that row. */
const SENT: GamePaymentSettingsInput = {
  game_id: "g1",
  entry_fee: 20,
  accepted_method_ids: ["m-venmo", "m-cash"],
  payment_deadline: "2030-01-01T18:00:00+00:00",
  payment_hold_minutes: 60,
  refund_rule: "until_cutoff",
  late_refund_pct: 0,
  refund_policy: null,
  payment_instructions: "Put your name in the note.",
  requires_approval: true,
};

describe("holdsSent", () => {
  it("holds a send when the row has every value it sent", () => {
    expect(holdsSent(ROW, SENT)).toBe(true);
  });

  it("does not hold a send whose fee the row does not have", () => {
    expect(holdsSent(ROW, { ...SENT, entry_fee: 25 })).toBe(false);
  });

  it("compares the deadline as an instant", () => {
    expect(holdsSent(ROW, { ...SENT, payment_deadline: "2030-01-01T18:00:00.000Z" })).toBe(true);
    expect(holdsSent(ROW, { ...SENT, payment_deadline: "2030-01-01T19:00:00.000Z" })).toBe(false);
  });

  it("counts a column the row lacks as null", () => {
    const { payment_hold_minutes: _hold, ...withoutHold } = ROW;
    expect(holdsSent(withoutHold, { ...SENT, payment_hold_minutes: null })).toBe(true);
    expect(holdsSent(withoutHold, { ...SENT, payment_hold_minutes: 60 })).toBe(false);
  });

  it("skips a value left undefined, since it was not sent", () => {
    expect(holdsSent(ROW, { ...SENT, refund_policy: undefined })).toBe(true);
  });
});
