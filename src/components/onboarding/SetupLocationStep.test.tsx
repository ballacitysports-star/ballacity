// @vitest-environment jsdom
/**
 * "Where do you play?" in setup. Setup used to keep the shared position under a name nothing else read: "Location
 * shared", and then Home asked for it again. It now goes through the app's one location store, and one tap also fills
 * in the city, for an adult and only where none was typed.
 */
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const env = vi.hoisted(() => ({
  /** What the device answers with: a position, or a GeolocationPositionError code. */
  device: { lat: 40.71, lng: -73.95 } as { lat: number; lng: number } | number,
  cityOf: vi.fn(),
}));
vi.mock("@/lib/geocode.functions", () => ({ reverseGeocode: env.cityOf, geocodeAddress: vi.fn() }));
vi.mock("@/lib/location-denial-telemetry", () => ({ recordDenial: vi.fn() }));

import { cityAt } from "@/lib/area-point";
import { SetupLocationStep } from "./SetupLocationStep";
import type { ProfileLocationValue } from "@/components/profile/ProfileLocationFields";
import {
  __resetViewerLocationForTests,
  getViewerLocation,
  setManualViewerLocation,
} from "@/lib/geo";

const watchPosition = vi.fn(() => 1);
const getCurrentPosition = vi.fn((ok: PositionCallback, no: PositionErrorCallback) => {
  if (typeof env.device === "number") {
    no({ code: env.device } as GeolocationPositionError);
  } else {
    const { lat: latitude, lng: longitude } = env.device;
    ok({ coords: { latitude, longitude } } as GeolocationPosition);
  }
});

/** The wizard has been told to wait for a city. */
const asked = vi.fn();
function Setup({ city = "", adult = true }: { city?: string; adult?: boolean }) {
  const [value, setValue] = useState<ProfileLocationValue>({ city, searchRadiusMi: 10 });
  return (
    <SetupLocationStep
      value={value}
      onChange={(patch) => setValue((v) => ({ ...v, ...patch }))}
      travels={false}
      findCity={
        adult
          ? async (position) => {
              asked();
              const at = await position;
              const found = at && (await cityAt(at));
              if (found) setValue((v) => (v.city ? v : { ...v, city: found }));
            }
          : undefined
      }
    />
  );
}
const button = (name: string) => screen.getByRole("button", { name });
const city = () => (screen.getByRole("textbox", { name: "City" }) as HTMLInputElement).value;
const share = async (name = "Use my location") => {
  await act(async () => void fireEvent.click(button(name)));
};

beforeEach(() => {
  window.localStorage.clear();
  __resetViewerLocationForTests();
  env.device = { lat: 40.71, lng: -73.95 };
  env.cityOf.mockReset().mockResolvedValue({ city: "Brooklyn, New York", formatted: "1 Main St" });
  // The slider measures its thumb.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("navigator", {
    language: "en-US",
    languages: ["en-US"],
    geolocation: { getCurrentPosition, watchPosition, clearWatch: vi.fn() },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("setup: where do you play?", () => {
  it("asks the device for nothing until the member taps", () => {
    render(<Setup />);
    expect(getCurrentPosition).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
    expect(screen.queryByText("Location shared")).toBeNull();
    // One button for it: the city field has none of its own.
    expect(screen.queryByRole("button", { name: /current/i })).toBeNull();
  });

  it("shares the position with the whole app, says so, and fills in the city", async () => {
    render(<Setup />);
    const pressed = button("Use my location");
    pressed.focus();
    await share();
    expect(getViewerLocation()).toMatchObject({ coords: env.device, source: "device" });
    expect(screen.getByRole("status").textContent).toBe("Location shared");
    expect(city()).toBe("Brooklyn, New York");
    // The keyboard stays on the button that was pressed.
    expect(button("Update")).toBe(pressed);
    expect(document.activeElement).toBe(pressed);
  });

  it("says that the city is on its way, until it is known", async () => {
    let answer!: (found: { city: string }) => void;
    env.cityOf.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<Setup />);
    await share();
    expect(screen.getByRole("status").textContent).toBe("Finding your city…");
    expect(button("Update")).toHaveProperty("disabled", true);
    await act(async () => answer({ city: "Brooklyn, New York" }));
    expect(screen.getByRole("status").textContent).toBe("Location shared");
    expect(button("Update")).toHaveProperty("disabled", false);
    expect(city()).toBe("Brooklyn, New York");
  });

  it("tells the wizard with the press itself, before the device has answered", async () => {
    let here!: PositionCallback;
    getCurrentPosition.mockImplementationOnce((ok) => void (here = ok));
    render(<Setup />);
    await share();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(button("Locating…")).toHaveProperty("disabled", true);
    // Not yet: there is no position to find a city for.
    expect(screen.queryByText("Finding your city…")).toBeNull();
    await act(async () =>
      here({ coords: { latitude: 40.71, longitude: -73.95 } } as GeolocationPosition),
    );
    expect(city()).toBe("Brooklyn, New York");
    expect(button("Update")).toHaveProperty("disabled", false);
  });

  it("leaves a city that was typed, and looks none up", async () => {
    render(<Setup city="Queens" />);
    await share();
    expect(city()).toBe("Queens");
    expect(env.cityOf).not.toHaveBeenCalled();
  });

  it("looks up no city for a member it may not fill one in for", async () => {
    render(<Setup adult={false} />);
    await share();
    expect(screen.getByRole("status").textContent).toBe("Location shared");
    expect(env.cityOf).not.toHaveBeenCalled();
    expect(city()).toBe("");
  });

  it("is still shared when the city has no name for us", async () => {
    env.cityOf.mockRejectedValue(new Error("Maps credentials missing"));
    render(<Setup />);
    await share();
    expect(screen.getByRole("status").textContent).toBe("Location shared");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(city()).toBe("");
  });

  it("says why the browser gave no position, and what to do instead", async () => {
    env.device = 1;
    render(<Setup />);
    await share();
    expect(screen.getByRole("alert").textContent).toMatch(
      /^Location is blocked for this site\. .* or add your city below\.$/,
    );
    expect(screen.queryByText("Location shared")).toBeNull();
    expect(env.cityOf).not.toHaveBeenCalled();
    expect(button("Use my location")).toBeTruthy();
  });

  it("names a place the member had already typed on Home, and can replace it", async () => {
    act(() => setManualViewerLocation({ lat: 40.68, lng: -73.94 }, "Brooklyn"));
    render(<Setup />);
    expect(screen.getByRole("status").textContent).toBe("Measuring from Brooklyn");
    await share();
    expect(screen.getByRole("status").textContent).toBe("Location shared");
  });

  it("says one distance, once", () => {
    render(<Setup />);
    screen.getByText("Show games within 10 mi");
    expect(document.body.textContent).not.toMatch(/12,500|Anywhere/);
    expect(document.body.textContent!.match(/\d+ mi/g)).toEqual(["10 mi", "1 mi"]);
  });
});
