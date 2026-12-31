// @vitest-environment jsdom
/**
 * "Distance" on Edit profile and in setup: how far away games may be, and how far the profile and the posts say the
 * member travels. What the form says of both has to be so, also for the many whose saved distance nobody chose: setup
 * used to save 15 km, as 9 miles, for everybody who did not touch its slider.
 */
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ProfileLocationFields } from "./ProfileLocationFields";
import { DEFAULT_PREFS, setFeedPrefsFor } from "@/lib/user-prefs-store";

const changed = vi.fn();
function Form({ saved }: { saved: number | null }) {
  const [searchRadiusMi, setSearchRadiusMi] = useState(saved);
  return (
    <ProfileLocationFields
      showCity={false}
      value={{ city: "", searchRadiusMi }}
      onChange={(patch) => {
        changed(patch);
        if (patch.searchRadiusMi !== undefined) setSearchRadiusMi(patch.searchRadiusMi);
      }}
    />
  );
}
const homeFilter = (maxDistanceMi: number | null, distanceUnit: "mi" | "km" = "mi") =>
  setFeedPrefsFor(null, { ...DEFAULT_PREFS, maxDistanceMi, distanceUnit });
/** Moves the slider one stop, or all the way to the right. */
const move = (key: "ArrowRight" | "ArrowLeft" | "End") =>
  fireEvent.keyDown(screen.getByRole("slider"), { key });
const POSTS_SHOW_IT = "Your profile and your posts show it as how far you'll travel.";
const PICK_ONE = "Pick a distance, and your profile and posts show it as how far you'll travel.";

beforeEach(() => {
  window.localStorage.clear();
  homeFilter(null);
  changed.mockClear();
  // The slider measures its thumb.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the distance on a profile", () => {
  it("one that was chosen: says that the profile and the posts show it", () => {
    render(<Form saved={20} />);
    screen.getByText("Show games within 20 mi");
    screen.getByText(POSTS_SHOW_IT);
  });

  it.each([
    ["none", null],
    ["setup's old untouched 15 km", 9],
  ])("%s: shows Home's own filter, and that nothing was picked yet", (_what, saved) => {
    const { unmount } = render(<Form saved={saved} />);
    screen.getByText("Show games at any distance");
    screen.getByText(PICK_ONE);
    unmount();
    homeFilter(50);
    render(<Form saved={saved} />);
    screen.getByText("Show games within 50 mi");
    screen.getByText(PICK_ONE);
    move("ArrowLeft");
    expect(changed).toHaveBeenCalledWith({ searchRadiusMi: 40 });
    screen.getByText("Show games within 40 mi");
    screen.getByText(POSTS_SHOW_IT);
  });

  it("any distance: the profile says so, and a new post says 25 miles", () => {
    render(<Form saved={20} />);
    move("End");
    expect(changed).toHaveBeenCalledWith({ searchRadiusMi: 12_500 });
    screen.getByText("Show games at any distance");
    screen.getByText("Your profile says you'll travel any distance. New posts say up to 25 mi.");
  });

  it("15 km is a choice like any other", () => {
    homeFilter(null, "km");
    render(<Form saved={6} />);
    screen.getByText("Show games within 10 km");
    move("ArrowRight");
    expect(changed).toHaveBeenCalledWith({ searchRadiusMi: 10 });
    screen.getByText("Show games within 15 km");
    screen.getByText(POSTS_SHOW_IT);
    move("End");
    screen.getByText("Your profile says you'll travel any distance. New posts say up to 40 km.");
  });
});
