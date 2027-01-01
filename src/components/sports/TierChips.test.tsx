// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { scaleForSport } from "@/lib/sport-levels";
import { TierChips } from "./TierChips";

/**
 * The level chips in their three sizes. "touch" is the size used where the level is the question being asked on a
 * phone (the "I'm available" sheet): every chip and every divisions toggle is at least 44px tall. The two older
 * sizes are unchanged.
 */
afterEach(cleanup);

const chips = (size: "sm" | "lg" | "touch", sport = "Basketball", selected: string[] = []) => {
  const onToggle = vi.fn();
  render(
    <TierChips
      scale={scaleForSport(sport as never)}
      selected={selected}
      onToggle={onToggle}
      size={size}
      ariaPrefix={sport}
    />,
  );
  return onToggle;
};

describe("TierChips", () => {
  it("touch: every chip is a 44px target, named with its sport, and says whether it is picked", () => {
    const onToggle = chips("touch", "Basketball", ["Rec League"]);
    const all = screen.getAllByRole("button");
    expect(all.length).toBeGreaterThan(3);
    for (const b of all) expect(b.className).toContain("min-h-11");
    const rec = screen.getByRole("button", { name: "Basketball Rec League" });
    expect(rec.getAttribute("aria-pressed")).toBe("true");
    expect(rec.className).toContain("bg-lime");
    const high = screen.getByRole("button", { name: "Basketball High School" });
    expect(high.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(high);
    expect(onToggle).toHaveBeenCalledWith("High School");
  });

  it("touch: the divisions toggle is a 44px square, and the divisions it opens are 44px too", () => {
    chips("touch", "Baseball");
    const toggle = screen.getByRole("button", { name: "Rec League divisions" });
    expect(toggle.className).toContain("h-11 w-11");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const divisions = screen
      .getAllByRole("button")
      .filter((b) => b.className.includes("border-dashed"));
    expect(divisions.length).toBeGreaterThan(0);
    for (const d of divisions) expect(d.className).toContain("min-h-11");
  });

  it("touch: the scale's hint is readable text, not the 10px of the small size", () => {
    chips("touch", "Tennis");
    expect(screen.getByText("USTA NTRP rating.").className).toContain("text-xs");
    cleanup();
    chips("sm", "Tennis");
    expect(screen.getByText("USTA NTRP rating.").className).toContain("text-[10px]");
  });

  it("the small and large sizes are as they were", () => {
    chips("sm");
    const small = screen.getByRole("button", { name: "Basketball Rec League" });
    expect(small.className).toContain("px-2.5 py-1 text-[11px]");
    expect(small.className).not.toContain("min-h-11");
    cleanup();
    chips("lg");
    const large = screen.getByRole("button", { name: "Basketball Rec League" });
    expect(large.className).toContain("shrink-0 rounded-full border px-4 py-2 text-sm");
    expect(large.className).not.toContain("min-h-11");
    cleanup();
    chips("sm", "Baseball");
    expect(screen.getByRole("button", { name: "Rec League divisions" }).className).toContain(
      "h-6 w-6",
    );
  });

  it("a scale shown in groups keeps its group labels in every size", () => {
    chips("touch", "Football");
    expect(screen.getAllByRole("button").length).toBeGreaterThan(4);
    for (const b of screen.getAllByRole("button")) expect(b.className).toContain("min-h-11");
    expect(
      screen.getByText("Pick a level in each format you play — you can choose more than one."),
    ).toBeTruthy();
  });
});
