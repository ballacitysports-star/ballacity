// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FeedDayChips } from "./FeedDayChips";

afterEach(cleanup);

const chips = () => within(screen.getByRole("group", { name: "Which day" })).getAllByRole("button");
const chip = (name: string) => screen.getByRole("button", { name });

describe("the day buttons above Home's games", () => {
  it("are the four, with the one that is on said to be on", () => {
    render(<FeedDayChips value="tomorrow" onChange={vi.fn()} />);
    expect(chips().map((c) => [c.textContent, c.getAttribute("aria-pressed")])).toEqual([
      ["Any day", "false"],
      ["Today", "false"],
      ["Tomorrow", "true"],
      ["This weekend", "false"],
    ]);
  });

  it("start on Any day", () => {
    render(<FeedDayChips value={null} onChange={vi.fn()} />);
    expect(chip("Any day").getAttribute("aria-pressed")).toBe("true");
  });

  it("pick a day, and take it back with Any day or a second tap on it", () => {
    const pick = vi.fn();
    const { rerender } = render(<FeedDayChips value={null} onChange={pick} />);
    fireEvent.click(chip("This weekend"));
    expect(pick).toHaveBeenLastCalledWith("weekend");
    rerender(<FeedDayChips value="weekend" onChange={pick} />);
    fireEvent.click(chip("Today"));
    expect(pick).toHaveBeenLastCalledWith("today");
    fireEvent.click(chip("This weekend"));
    expect(pick).toHaveBeenLastCalledWith(null);
    fireEvent.click(chip("Any day"));
    expect(pick).toHaveBeenLastCalledWith(null);
  });
});
