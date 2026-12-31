// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { resolveGameStatus } from "@/lib/game-status";
import type { GameFacts, ViewerSpot } from "@/lib/game-summary";
import { GameSummary, GameSummaryLines } from "./GameSummary";

afterEach(cleanup);

const facts: GameFacts = {
  when: "Tomorrow · 10:43 AM – 12:43 PM",
  place: "Tompkins Square Courts, East Village",
  price: "Free",
  joining: "Joins instantly",
  playing: "4 of 10 playing · 6 spots left",
};

function show(over: Partial<ComponentProps<typeof GameSummary>> = {}) {
  render(
    <GameSummary
      facts={facts}
      directionsTo="Tompkins Square Courts, East Village"
      nearby="Outdoor · 1.2 mi"
      state={null}
      spot={null}
      {...over}
    />,
  );
  return screen.getByTestId("game-summary");
}

describe("GameSummary", () => {
  it("says when, where, for how much, how joining works and how many are playing", () => {
    const block = show();
    const terms = [...block.querySelectorAll("dt")].map((t) => t.textContent);
    expect(terms).toEqual(["When", "Where", "Price", "Players"]);
    const [when, where, price, players] = [...block.querySelectorAll("dd")].map(
      (d) => d.textContent,
    );
    expect(when).toBe("Tomorrow · 10:43 AM – 12:43 PM");
    expect(where).toContain("Tompkins Square Courts, East Village");
    expect(where).toContain("Directions");
    expect(where).toContain("Outdoor · 1.2 mi");
    expect(price).toBe("Free · Joins instantly");
    expect(players).toBe("4 of 10 playing · 6 spots left");
  });

  it("a player who is not in reads no place and gets no Leave game", () => {
    show();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("button", { name: "Leave game" })).toBeNull();
  });

  it.each<[ViewerSpot, string]>([
    ["in", "You're in"],
    ["approved", "Approved"],
    ["approved_off_roster", "Approved · Not on the roster"],
    ["paid", "Paid"],
    ["paid_off_roster", "Paid · Not on the roster"],
  ])("names the place a player holds: %s", (spot, words) => {
    const onLeave = vi.fn();
    show({ spot, onLeave });
    expect(screen.getByRole("heading").textContent).toBe(words);
    fireEvent.click(screen.getByRole("button", { name: "Leave game" }));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("does not offer to leave twice while the first one is on its way", () => {
    show({ spot: "in", onLeave: () => {}, leaveDisabled: true });
    expect(screen.getByRole("button", { name: "Leave game" })).toHaveProperty("disabled", true);
  });

  it("names the game's own state, and how to get a spot no longer", () => {
    const cancelled = resolveGameStatus({
      date: "2030-01-05T18:00:00.000Z",
      duration: "2 hours",
      status: "cancelled",
    } as never);
    const block = show({
      state: cancelled,
      facts: { ...facts, joining: null, playing: "4 of 10 on the roster" },
      directionsTo: null,
    });
    expect(block.textContent).toContain("Cancelled");
    expect(block.textContent).not.toContain("Joins instantly");
    expect(block.textContent).not.toContain("Directions");
    // The place stays: it is where the game would have been.
    expect(block.textContent).toContain("Tompkins Square Courts, East Village");
  });

  it("says that the host has not set the place, with no way to a place that is not there", () => {
    const block = show({ facts: { ...facts, place: null }, directionsTo: null });
    expect(block.textContent).toContain("The host hasn't set the place yet");
    expect(within(block).queryByRole("link")).toBeNull();
    expect(within(block).queryByRole("button")).toBeNull();
  });

  it("is not a status that is read aloud: the bar at the bottom does that, once", () => {
    const block = show({ spot: "in", onLeave: () => {} });
    expect(block.closest("[aria-live]")).toBeNull();
    expect(block.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
    // The focus can be sent here when the button that opened a dialog is gone.
    expect(block.tabIndex).toBe(-1);
    expect(block.getAttribute("aria-label")).toBe("When, where and your spot");
  });

  it("writes nothing a player decides by in letters under 13 px", () => {
    const block = show({
      spot: "in",
      state: resolveGameStatus({
        date: "2030-01-05T18:00:00.000Z",
        duration: "2 hours",
        status: "cancelled",
      } as never),
      onLeave: () => {},
    });
    const small = [...block.querySelectorAll<HTMLElement>("*")].filter((el) =>
      /(^|\s)text-(xs|\[(?:[0-9]|1[0-2])px\])(\s|$)/.test(el.getAttribute("class") ?? ""),
    );
    // Only the label of the Directions link, beside the place itself.
    expect(small.map((el) => el.textContent?.trim())).toEqual(["Directions"]);
  });
});

describe("GameSummaryLines, in the join dialogs", () => {
  it("repeats the facts with nothing to tap", () => {
    render(<GameSummaryLines facts={facts} />);
    const lines = screen.getByTestId("join-summary");
    expect([...lines.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "Tomorrow · 10:43 AM – 12:43 PM",
      "Tompkins Square Courts, East Village",
      "Free · Joins instantly · 4 of 10 playing · 6 spots left",
    ]);
    expect(lines.querySelector("a, button")).toBeNull();
  });

  it("leaves out how joining works once that no longer matters, and says when the place is not set", () => {
    render(<GameSummaryLines facts={{ ...facts, joining: null, place: null }} />);
    const lines = screen.getByTestId("join-summary");
    expect(lines.textContent).toContain("The host hasn't set the place yet");
    expect(lines.textContent).toContain("Free · 4 of 10 playing · 6 spots left");
  });
});
