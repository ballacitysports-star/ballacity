// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * The distance part of Home's filters. The slider is on only when there is a place to measure from, and without one the
 * sheet asks for it: a distance that cannot be applied used to look as if it was.
 */
const env = vi.hoisted(() => ({ answer: "yes" as "yes" | "no", change: vi.fn() }));
vi.mock("@/lib/location-denial-telemetry", () => ({ recordDenial: vi.fn() }));
vi.mock("./FeedViewsRow", () => ({ FeedViewsRow: () => null }));
vi.mock("@/components/LocationAccessDialog", () => ({
  LocationAccessDialog: ({ open }: { open: boolean }) => (open ? <p>The dialog</p> : null),
}));
vi.mock("@/components/DistanceSlider", () => ({
  DistanceSlider: ({ disabled }: { disabled?: boolean }) => (
    <p>{disabled ? "slider off" : "slider on"}</p>
  ),
}));

import { FeedPreferencesBody } from "./FeedPreferencesSheet";
import { __resetViewerLocationForTests, setAreaOrigin, setManualViewerLocation } from "@/lib/geo";
import { DEFAULT_PREFS } from "@/lib/user-prefs-store";

const open = (maxDistanceMi: number | null = null) =>
  render(
    <FeedPreferencesBody
      shown={{ prefs: { ...DEFAULT_PREFS, maxDistanceMi }, change: env.change } as never}
    />,
  );
const text = () => document.body.textContent!;
const tap = async (name: string) => {
  await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
};

beforeEach(() => {
  env.answer = "yes";
  window.localStorage.clear();
  __resetViewerLocationForTests();
  vi.stubGlobal("navigator", {
    language: "en-US",
    geolocation: {
      getCurrentPosition: (ok: PositionCallback, no: PositionErrorCallback) =>
        env.answer === "yes"
          ? ok({ coords: { latitude: 40.7, longitude: -73.9 } } as GeolocationPosition)
          : no({ code: 1 } as GeolocationPositionError),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Distance in Home's filters", () => {
  it("says what it measures from, and how to change it", async () => {
    setAreaOrigin({ coords: { lat: 40.68, lng: -73.94 }, label: "Brooklyn" });
    open();
    expect(text()).toContain("Measured from Brooklyn, your city · Change");
    expect(text()).toContain("slider on");
    act(() => setManualViewerLocation({ lat: 40.71, lng: -73.95 }, "Williamsburg"));
    expect(text()).toContain("Measured from Williamsburg · Change");
    await tap("Change");
    expect(screen.getByText("The dialog")).toBeTruthy();
  });

  it("asks for a place when there is none, and is on as soon as there is one", async () => {
    open();
    expect(text()).toContain("Where should distances be measured from?");
    expect(text()).toContain("slider off");
    await tap("Use my location");
    expect(text()).toContain("Measured from where you are · Change");
    expect(text()).toContain("slider on");
    expect(screen.queryByText("The dialog")).toBeNull();
  });

  it("says that a saved distance waits for a place", () => {
    open(10);
    expect(text()).toContain("Applies once we know where you are.");
  });

  it("goes on to the dialog when the browser gives no position, or for a typed place", async () => {
    env.answer = "no";
    open();
    await tap("Use my location");
    expect(screen.getByText("The dialog")).toBeTruthy();
    cleanup();
    open();
    await tap("Enter a place");
    expect(screen.getByText("The dialog")).toBeTruthy();
  });
});
