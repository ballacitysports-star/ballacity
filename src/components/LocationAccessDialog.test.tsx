// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/** The one place where a member says where they are: opening it asks the device nothing, and one choice is one message. */
const env = vi.hoisted(() => ({
  geocode: vi.fn(),
  suggest: vi.fn(),
  details: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/geocode.functions", () => ({
  geocodeAddress: env.geocode,
  reverseGeocode: vi.fn(),
}));
vi.mock("@/lib/places.functions", () => ({
  autocompletePlaces: env.suggest,
  getPlaceDetails: env.details,
}));
vi.mock("@/lib/location-denial-telemetry", () => ({ recordDenial: vi.fn() }));
vi.mock("sonner", () => ({ toast: env.toast }));

import { LocationAccessDialog } from "./LocationAccessDialog";
import { PlaceButton } from "./PlaceButton";
import { __resetViewerLocationForTests, getViewerLocation, setAreaOrigin } from "@/lib/geo";
import { forgetLoadedData } from "@/lib/per-user-state";

const getCurrentPosition = vi.fn();
const watchPosition = vi.fn(() => 1);
const closed = vi.fn();
const field = () => screen.getByRole("textbox", { name: "City, neighborhood or venue" });
const button = (name: string) => screen.getByRole("button", { name });
const settle = (ms = 0) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const origin = () => getViewerLocation().origin;

beforeEach(() => {
  window.localStorage.clear();
  __resetViewerLocationForTests();
  vi.clearAllMocks();
  env.suggest.mockResolvedValue({ suggestions: [] });
  vi.stubGlobal("navigator", {
    language: "en-US",
    geolocation: { getCurrentPosition, watchPosition, clearWatch: vi.fn() },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const opener = { current: null };
const open = () => render(<LocationAccessDialog open onOpenChange={closed} returnTo={opener} />);

describe("LocationAccessDialog", () => {
  it("asks the device for nothing until the member taps", async () => {
    open();
    await settle();
    expect(screen.getByRole("heading", { name: "Set your location" })).toBeTruthy();
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("Use my current location measures from there and closes", async () => {
    getCurrentPosition.mockImplementation((ok: PositionCallback) =>
      ok({ coords: { latitude: 40.7, longitude: -73.9 } } as GeolocationPosition),
    );
    open();
    fireEvent.click(button("Use my current location"));
    await settle();
    expect(origin()).toMatchObject({ kind: "device", coords: { lat: 40.7, lng: -73.9 } });
    expect(env.toast.success).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledWith(false);
  });

  it("says why there is no position, and stays open for a place", async () => {
    getCurrentPosition.mockImplementation((_ok: PositionCallback, no: PositionErrorCallback) =>
      no({ code: 1 } as GeolocationPositionError),
    );
    open();
    fireEvent.click(button("Use my current location"));
    await settle();
    expect(screen.getByText(/^Location is blocked for this site\./)).toBeTruthy();
    expect(closed).not.toHaveBeenCalled();
  });

  it("takes a known place as it was typed, without a lookup or a suggestion", async () => {
    open();
    type(" brooklyn ");
    fireEvent.click(button("Use this place"));
    await settle();
    expect(origin()).toMatchObject({ kind: "place", label: "Brooklyn", approx: false });
    expect(env.geocode).not.toHaveBeenCalled();
    expect(env.toast.success).toHaveBeenCalledWith("Measuring distances from Brooklyn");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("looks any other place up, and says when there is none", async () => {
    env.geocode.mockResolvedValueOnce({ lat: 40.74, lng: -74.03, formatted: "Hoboken, NJ, USA" });
    open();
    type("Hoboken, NJ");
    fireEvent.submit(field().closest("form")!);
    await settle();
    expect(origin()).toMatchObject({ coords: { lat: 40.74, lng: -74.03 }, label: "Hoboken" });
    cleanup();
    window.localStorage.clear();
    __resetViewerLocationForTests();
    closed.mockClear();
    env.geocode.mockRejectedValueOnce(new Error("No location found"));
    open();
    type("Asdfgh");
    fireEvent.click(button("Use this place"));
    await settle();
    expect(env.toast.error).toHaveBeenCalledWith(
      "Couldn't find that place. Check the spelling, or try another.",
    );
    expect(origin()).toBeNull();
    expect(closed).not.toHaveBeenCalled();
  });

  // Nothing is wrong with the words they typed.
  it.each([
    ["Geocode failed: 500", /^Couldn't look that place up right now\./],
    ["Maps credentials missing", /^Couldn't look that place up right now\./],
    ["Failed to fetch", /Check your internet connection/],
    ["Unauthorized: Invalid token", /^Your session has ended\./],
    ["Unauthorized: No authorization header provided", /^Sign in to use that place, or/],
  ])("does not blame the spelling when the lookup answers %j", async (answer, words) => {
    env.geocode.mockRejectedValueOnce(new Error(answer));
    open();
    type("Hoboken, NJ");
    fireEvent.click(button("Use this place"));
    await settle();
    expect(env.toast.error).toHaveBeenCalledTimes(1);
    expect(env.toast.error.mock.calls[0][0]).toMatch(words);
    expect(env.toast.error.mock.calls[0][0]).not.toMatch(/spelling/);
    expect(closed).not.toHaveBeenCalled();
  });

  it("one tap on a suggestion sets it once, under its short name", async () => {
    env.suggest.mockResolvedValue({
      suggestions: [{ id: "p1", primary: "Williamsburg", secondary: "Brooklyn, NY, USA" }],
    });
    env.details.mockResolvedValue({
      lat: 40.71,
      lng: -73.95,
      formattedAddress: "Williamsburg, Brooklyn, NY, USA",
    });
    open();
    type("Willi");
    await settle(300);
    fireEvent.mouseDown(screen.getByText("Williamsburg"));
    await settle();
    expect(origin()).toMatchObject({
      coords: { lat: 40.71, lng: -73.95 },
      label: "Williamsburg",
    });
    expect(env.toast.success).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("a suggestion whose position cannot be read sets nothing and says so", async () => {
    env.suggest.mockResolvedValue({
      suggestions: [{ id: "p1", primary: "Williamsburg", secondary: "Brooklyn, NY, USA" }],
    });
    env.details.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    open();
    type("Willi");
    await settle(300);
    fireEvent.mouseDown(screen.getByText("Williamsburg"));
    await settle();
    expect(origin()).toBeNull();
    expect(env.toast.error).toHaveBeenCalledTimes(1);
    expect(env.toast.error.mock.calls[0][0]).toMatch(/^Couldn't look that place up right now\./);
    expect(closed).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a typed place",
      async () => {
        type("Hoboken, NJ");
        fireEvent.submit(field().closest("form")!);
      },
    ],
    [
      "a suggestion",
      async () => {
        type("Willi");
        await settle(300);
        fireEvent.mouseDown(screen.getByText("Williamsburg"));
      },
    ],
    ["the position", async () => void fireEvent.click(button("Use my current location"))],
  ])("%s that is found after the member signed out is not the next one's", async (_what, ask) => {
    let found = (_at: object) => {};
    const later = new Promise<object>((resolve) => (found = resolve));
    env.suggest.mockResolvedValue({
      suggestions: [{ id: "p1", primary: "Williamsburg", secondary: "Brooklyn, NY, USA" }],
    });
    env.geocode.mockReturnValue(later);
    env.details.mockReturnValue(later);
    getCurrentPosition.mockImplementation(
      (ok: PositionCallback) =>
        void later.then(() => ok({ coords: { latitude: 1, longitude: 2 } } as GeolocationPosition)),
    );
    open();
    await ask();
    act(() => forgetLoadedData());
    found({ lat: 40.71, lng: -73.95, formattedAddress: "Williamsburg, Brooklyn, NY, USA" });
    await settle();
    expect(origin()).toBeNull();
    expect(env.toast.success).not.toHaveBeenCalled();
    expect(env.toast.error).not.toHaveBeenCalled();
  });

  it("does not submit the form it was opened from", async () => {
    const outer = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    render(
      <form onSubmit={outer}>
        <LocationAccessDialog open onOpenChange={closed} returnTo={opener} />
      </form>,
    );
    type("Brooklyn");
    fireEvent.click(button("Use this place"));
    await settle();
    expect(closed).toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
  });
});

describe("PlaceButton", () => {
  it("offers to set a place, and to change the one in use", () => {
    render(<PlaceButton />);
    expect(button("Set location").textContent).toBe("Set location");
    act(() => setAreaOrigin({ coords: { lat: 40.68, lng: -73.94 }, label: "Brooklyn" }));
    expect(button("Change location").textContent).toBe("Change");
    fireEvent.click(button("Change location"));
    expect(screen.getByText("Distances are measured from Brooklyn.")).toBeTruthy();
  });

  // Safari does not focus a button that is tapped, and neither does fireEvent.click.
  it("has the focus again once the dialog is closed, with a place or without", async () => {
    render(<PlaceButton />);
    fireEvent.click(button("Set location"));
    await settle();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle(20);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button("Set location"));
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(button("Set location"));
    type("Brooklyn");
    fireEvent.click(button("Use this place"));
    await settle(20);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button("Change location"));
  });
});
