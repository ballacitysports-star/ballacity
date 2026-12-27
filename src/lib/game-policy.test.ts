import { describe, expect, it } from "vitest";
import {
  CANCELLATION_POLICIES,
  defaultGamePolicy,
  normalizeGamePolicy,
  validateGamePolicy,
  gamePolicyLines,
  gamePolicyTeaser,
  HOST_ACK_ITEMS,
  type GamePolicy,
} from "./game-policy";

describe("game policy", () => {
  it("defaults to a runnable, waitlisted, flexible policy", () => {
    const p = defaultGamePolicy(10);
    expect(p.maxPlayers).toBe(10);
    expect(p.minPlayers).toBe(0);
    expect(p.allowWaitlist).toBe(true);
    expect(p.cancellationPolicy).toBe("flexible");
  });

  it("normalizes bad input instead of throwing", () => {
    const p = normalizeGamePolicy({ maxPlayers: 999, minPlayers: -4, entryFee: -2 });
    expect(p.maxPlayers).toBeLessThanOrEqual(30);
    expect(p.minPlayers).toBe(0);
    expect(p.entryFee).toBe(0);
  });

  it("rejects a minimum above the player limit", () => {
    const res = validateGamePolicy({ ...defaultGamePolicy(6), minPlayers: 8 });
    expect(res.ok).toBe(false);
  });

  it("requires wording for a custom cancellation policy", () => {
    const bad = validateGamePolicy(
      normalizeGamePolicy({ cancellationPolicy: "custom", cancellationNotes: "" }),
    );
    expect(bad.ok).toBe(false);
    const good = validateGamePolicy(
      normalizeGamePolicy({ cancellationPolicy: "custom", cancellationNotes: "Text me 2h ahead." }),
    );
    expect(good.ok).toBe(true);
  });

  it("always surfaces payment and approval as critical lines", () => {
    const lines = gamePolicyLines(
      normalizeGamePolicy({ entryFee: 12, requiresApproval: true, refundPolicy: "No refunds." }),
    );
    const critical = lines.filter((l) => l.critical).map((l) => l.label);
    expect(critical).toContain("Payment");
    expect(critical).toContain("Joining");
  });

  it("covers the eight host acknowledgment topics", () => {
    expect(HOST_ACK_ITEMS).toHaveLength(8);
    expect(new Set(HOST_ACK_ITEMS.map((i) => i.id)).size).toBe(8);
  });
});

describe("the words of a cancellation policy and the game's cutoff", () => {
  const game = (cancellationPolicy: string, cancelCutoffMin: number, cancellationNotes = "") => {
    const policy = normalizeGamePolicy({
      cancellationPolicy: cancellationPolicy as GamePolicy["cancellationPolicy"],
      cancelCutoffMin,
      cancellationNotes,
    });
    const line = gamePolicyLines(policy).find((l) => l.id === "cancellation")!.value;
    return { teaser: gamePolicyTeaser(policy), line };
  };

  it("Flexible names its 2 hours, in the preset and on the game page", () => {
    const { short, text, cutoffMin } = CANCELLATION_POLICIES[0];
    expect(cutoffMin).toBe(120);
    expect(short).toBe("Cancel up to 2 hours ahead");
    expect(text).toContain("up to 2 hours before start without it counting as late");
    expect(game("flexible", 120).teaser).toContain("Cancel up to 2 hours ahead");
    expect(game("flexible", 120).line).toBe(text);
  });

  it("names the game's own cutoff when the host changed it apart from the policy", () => {
    expect(game("flexible", 1440).teaser).toContain("Cancel up to 1 day ahead");
    expect(game("flexible", 1440).line).toContain("up to 1 day before start");
    expect(game("standard", 360).teaser).toContain("Cancel up to 6 hours ahead");
    expect(game("standard", 360).line).toContain("up to 6 hours before start");
    expect(game("standard", 360).line).not.toContain("24 hours");
    // A paid game states its refund rule on its own line; only Flexible speaks of refunds here.
    expect(game("standard", 360).line).not.toContain("Refunds");
  });

  it("says anytime only when no cancellation counts as late", () => {
    expect(game("flexible", 0).teaser).toContain("Cancel anytime");
    expect(game("flexible", 0).line).toContain("any time before start");
    for (const cutoff of [60, 120, 1440]) {
      expect(game("flexible", cutoff).teaser).not.toMatch(/any ?time/i);
      expect(game("flexible", cutoff).line).not.toMatch(/any ?time/i);
    }
  });

  it("leaves a policy that names no time, and the host's own words, as they are", () => {
    expect(game("strict", 60).teaser).toContain("No late cancels");
    expect(game("strict", 60).line).toContain("Spots are committed once approved");
    expect(game("custom", 60, "Text me first.").teaser).toContain("Host's own policy");
    expect(game("custom", 60, "Text me first.").line).toBe("Text me first.");
    expect(game("custom", 60).line).toContain("up to 1 hour before start");
    expect(game("flexible", 60, "Text me first.").line).toMatch(/1 hour .* Text me first\.$/);
  });
});

describe("cancellation policy presets and the cutoff", () => {
  it("each named preset promises a cutoff that matches its label", () => {
    const byId = Object.fromEntries(CANCELLATION_POLICIES.map((p) => [p.id, p.cutoffMin]));
    expect(byId.standard).toBe(1440); // "Cancel 24h ahead"
    expect(byId.strict).toBeGreaterThan(byId.standard as number);
    expect(byId.custom).toBeNull(); // custom leaves the host's cutoff alone
  });
});
