// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * The Sports editor shared by setup and Edit profile. The level is asked as a question, so it is plain that an
 * answer is wanted; positions are marked optional; and setup can say something once above the sports and under them.
 */
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

import { ProfileSportsFields, type SportEntry } from "./ProfileSportsFields";

function Harness({
  initial,
  intro,
  after,
  hideAdd,
}: {
  initial: SportEntry[];
  intro?: React.ReactNode;
  after?: React.ReactNode;
  hideAdd?: boolean;
}) {
  const [sports, setSports] = useState(initial);
  return (
    <>
      <ProfileSportsFields
        sports={sports}
        onChange={setSports}
        intro={intro}
        after={after}
        hideAdd={hideAdd}
      />
      <output data-testid="state">{JSON.stringify(sports)}</output>
    </>
  );
}
const state = () => JSON.parse(screen.getByTestId("state").textContent ?? "[]") as SportEntry[];

afterEach(cleanup);

describe("ProfileSportsFields", () => {
  it("asks for the level as a question, and names the scale only when it is a rating", () => {
    render(
      <Harness
        initial={[{ name: "Basketball" }, { name: "Tennis" }, { name: "Running" }]}
        hideAdd
      />,
    );
    expect(screen.getAllByText("What's your level?")).toHaveLength(2);
    expect(screen.getByText("What's your pace?")).toBeTruthy();
    // A rating a player knows by name is named; "Level" and "Pace" are not repeated after the question.
    expect(screen.getByText("NTRP")).toBeTruthy();
    expect(screen.queryByText("Level")).toBeNull();
    expect(screen.queryByText("Pace")).toBeNull();
    expect(screen.getAllByText("· pick one or more")).toHaveLength(3);
  });

  it("picking a level stores it on that sport only", () => {
    render(<Harness initial={[{ name: "Basketball" }, { name: "Soccer" }]} hideAdd />);
    fireEvent.click(screen.getByRole("button", { name: "Basketball Rec League" }));
    expect(state()).toEqual([
      { name: "Basketball", level: { system: "Level", tier: "Rec League", tiers: ["Rec League"] } },
      { name: "Soccer" },
    ]);
  });

  it("positions are marked optional, and each chip says whether it is picked", () => {
    render(<Harness initial={[{ name: "Basketball" }]} hideAdd />);
    expect(screen.getByText("Positions")).toBeTruthy();
    // The one word that says positions may be skipped has to be readable: at 70% of the muted colour, 10 px text
    // on the card came to about 3.8:1, under the 4.5:1 minimum. The plain muted colour is about 6.7:1.
    const optional = screen.getByText("Optional");
    expect(optional.className.split(/\s+/)).toContain("text-muted-foreground");
    expect(optional.className).not.toMatch(/text-muted-foreground\/\d/);
    expect(optional.className).not.toMatch(/opacity-/);
    const guard = screen.getByRole("button", { name: "Point Guard" });
    expect(guard.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(guard);
    expect(screen.getByRole("button", { name: "Point Guard" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(state()[0].positions).toEqual(["Point Guard"]);
  });

  it("what setup says goes once above the sports and once under them, not once per sport", () => {
    render(
      <Harness
        initial={[{ name: "Basketball" }, { name: "Soccer" }]}
        hideAdd
        intro={<p>What a level is for.</p>}
        after={<p>One more thing.</p>}
      />,
    );
    const intro = screen.getByText("What a level is for.");
    const after = screen.getByText("One more thing.");
    const first = screen.getByRole("button", { name: "Basketball Rec League" });
    const last = screen.getByRole("button", { name: "Soccer Rec League" });
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(intro.compareDocumentPosition(first) & FOLLOWING).toBeTruthy();
    expect(last.compareDocumentPosition(after) & FOLLOWING).toBeTruthy();
    expect(screen.getAllByText("What a level is for.")).toHaveLength(1);
  });

  it("without those two it renders exactly the sports, and Add sport unless a picker above does that", () => {
    render(<Harness initial={[{ name: "Basketball" }]} />);
    expect(screen.getByText("Add sport")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Tennis/ }));
    expect(state().map((s) => s.name)).toEqual(["Basketball", "Tennis"]);
    cleanup();
    render(<Harness initial={[{ name: "Basketball" }]} hideAdd />);
    expect(screen.queryByText("Add sport")).toBeNull();
  });

  it("the first sport is the primary; another can be made primary", () => {
    render(<Harness initial={[{ name: "Basketball" }, { name: "Soccer" }]} hideAdd />);
    expect(screen.getAllByText("Primary")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Make primary" }));
    expect(state().map((s) => s.name)).toEqual(["Soccer", "Basketball"]);
    const cards = screen.getAllByText("Primary");
    expect(cards).toHaveLength(1);
    expect(within(cards[0].parentElement as HTMLElement).getByText(/Soccer/)).toBeTruthy();
  });
});
