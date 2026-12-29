// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { RecapSummary } from "@/lib/recaps";

/**
 * "Attach to game": each game in the list has the day the rest of the app shows for it (the app's time zone), wherever
 * the member's device is. An all-day game starts at midnight there, which is still the evening before further west.
 */
const answer = vi.hoisted(() => ({ games: [] as unknown[] }));
vi.mock("@/lib/reels.functions", () => ({
  listAttachableGames: async () => answer.games,
  attachReelToGame: vi.fn(),
}));

const { AttachReelDialog } = await import("./AttachReelDialog");

const REEL = { id: "v1", title: "Best dunks", game_id: null } as unknown as RecapSummary;
/** Saturday, December 19 in New York: all day (from midnight), and from 11:30 PM, when it is the 20th in UTC. */
const ALL_DAY = { id: "g1", title: "Open run", sport: "Basketball", date: "2026-12-19T05:00:00Z" };
const EVENING = { id: "g2", title: "Night run", sport: "Soccer", date: "2026-12-20T04:30:00Z" };

const tz = process.env.TZ;
afterEach(() => {
  cleanup();
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe("Attach to game: the day of each game", () => {
  it.each([
    // Midnight in New York is 9 PM on the 18th here.
    ["America/Los_Angeles", ALL_DAY, "Basketball · 12/19/2026"],
    // 11:30 PM in New York is the afternoon of the 20th here.
    ["Asia/Tokyo", EVENING, "Soccer · 12/19/2026"],
  ])("is the app's day on a device in %s", async (zone, game, line) => {
    process.env.TZ = zone;
    answer.games = [game];
    render(<AttachReelDialog reel={REEL} onClose={() => {}} />);
    const row = await screen.findByRole("button", { name: new RegExp(game.title) });
    expect(row.textContent).toBe(game.title + line);
  });
});
