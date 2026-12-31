// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "@supabase/supabase-js";

vi.mock("@/lib/location-denial-telemetry", () => ({ recordDenial: vi.fn() }));

import {
  __resetViewerLocationForTests,
  getViewerLocation,
  requestViewerLocation,
  setAreaOrigin,
  setManualViewerLocation,
  useUserLocation,
} from "@/lib/geo";
import { act, cleanup, renderHook } from "@testing-library/react";
import { forgetLoadedData, resetPerUserClientState } from "@/lib/per-user-state";
import { followLocationViewer } from "@/lib/stored-location";

/**
 * The place distances are measured from, from one visit to the next and from one person to the next. On a shared phone
 * nobody may see miles from somebody else's place, and nobody should have to set their own one twice.
 */
const KEY = "openrun.userLoc.v1";
const HOME = { lat: 40.65, lng: -73.95 };
const BROOKLYN = { coords: { lat: 40.6782, lng: -73.9442 }, label: "Brooklyn" };
const MINUTE = 60_000;

const person = (id: string, managed = false) =>
  ({ id, app_metadata: managed ? { managed: true } : {} }) as unknown as User;
const ANA = person("ana");
const BEN = person("ben");
const CHILD = person("kid", true);

const kept = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");
const keep = (place: object) => window.localStorage.setItem(KEY, JSON.stringify(place));
const share = () => act(async () => void (await requestViewerLocation()));
/** The page loaded (again): what the tab held is gone, what the browser keeps is not. */
function loadPage() {
  cleanup();
  __resetViewerLocationForTests();
  renderHook(() => useUserLocation());
}
const arrives = (user: User | null) => act(() => followLocationViewer(user));
const origin = () => getViewerLocation().origin;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal("navigator", {
    language: "en-US",
    geolocation: {
      getCurrentPosition: (ok: PositionCallback) =>
        ok({ coords: { latitude: HOME.lat, longitude: HOME.lng } } as GeolocationPosition),
    },
  });
  loadPage();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("from one visit to the next", () => {
  it("a member finds the position they shared, exact while it is fresh and rough after that", async () => {
    arrives(ANA);
    await share();
    loadPage();
    arrives(ANA);
    expect(origin()).toEqual({ coords: HOME, kind: "device", label: null, approx: false });
    keep({ ...kept(), at: Date.now() - 11 * MINUTE });
    loadPage();
    arrives(ANA);
    expect(origin()).toEqual({ coords: HOME, kind: "device", label: null, approx: true });
  });

  it("a typed place keeps its name and does not grow old", () => {
    arrives(ANA);
    act(() => setManualViewerLocation(HOME, "Flatbush"));
    keep({ ...kept(), at: Date.now() - 90 * 24 * 60 * MINUTE });
    loadPage();
    arrives(ANA);
    expect(origin()).toEqual({ coords: HOME, kind: "place", label: "Flatbush", approx: false });
    expect(getViewerLocation().remembered).toBe(false);
  });

  it("sharing the position replaces a typed place, name and all", async () => {
    arrives(ANA);
    act(() => setManualViewerLocation({ lat: 1, lng: 2 }, "Elsewhere"));
    await share();
    loadPage();
    arrives(ANA);
    expect(origin()).toMatchObject({ coords: HOME, kind: "device", label: null });
  });

  it("a place kept by an earlier version is the member's from then on", () => {
    keep({ at: Date.now(), coords: HOME });
    loadPage();
    arrives(ANA);
    expect(origin()?.coords).toEqual(HOME);
    loadPage();
    arrives(BEN);
    expect(origin()).toBeNull();
  });

  it("the copies earlier versions left behind are removed", () => {
    window.localStorage.setItem("openrun.home_coords", JSON.stringify(HOME));
    window.sessionStorage.setItem(KEY, JSON.stringify({ at: 1, coords: HOME }));
    arrives(ANA);
    expect(window.localStorage.getItem("openrun.home_coords")).toBeNull();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it.each(["not json", "null", '{"at":1}', '{"at":1,"coords":{"lat":"40","lng":-73}}'])(
    "what cannot be read is no place: %s",
    (text) => {
      window.localStorage.setItem(KEY, text);
      loadPage();
      arrives(ANA);
      expect(origin()).toBeNull();
    },
  );

  it("a browser that keeps nothing still has the place for this visit", async () => {
    const refuse = () => {
      throw new Error("refused");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);
    arrives(ANA);
    await share();
    expect(origin()?.coords).toEqual(HOME);
    act(() => forgetLoadedData());
    expect(origin()).toBeNull();
  });
});

describe("from one person to the next", () => {
  it("shows a member's place only once they are known to be here", async () => {
    arrives(ANA);
    await share();
    loadPage();
    expect(origin()).toBeNull();
    arrives(ANA);
    expect(origin()?.coords).toEqual(HOME);
  });

  it.each([
    ["another member", BEN],
    ["a managed child", CHILD],
  ])("%s who comes after the session ended does not see it, and it is gone", async (_who, next) => {
    arrives(ANA);
    await share();
    loadPage();
    arrives(next);
    expect(origin()).toBeNull();
    expect(kept()).toBeNull();
  });

  it("nobody signed in: a member's place is not shown, and is there again for them", async () => {
    arrives(ANA);
    await share();
    loadPage();
    arrives(null);
    expect(origin()).toBeNull();
    arrives(ANA);
    expect(origin()?.coords).toEqual(HOME);
  });

  it("a visitor's place becomes theirs when they sign in", async () => {
    arrives(null);
    await share();
    expect(origin()?.coords).toEqual(HOME);
    arrives(ANA);
    expect(origin()?.coords).toEqual(HOME);
    loadPage();
    arrives(BEN);
    expect(origin()).toBeNull();
  });

  it("a managed child does not take over a place that nobody owns", async () => {
    arrives(null);
    await share();
    arrives(CHILD);
    expect(origin()).toBeNull();
    expect(kept()).toBeNull();
  });

  it("a managed child's own place is theirs", async () => {
    arrives(CHILD);
    await share();
    loadPage();
    arrives(CHILD);
    expect(origin()?.coords).toEqual(HOME);
  });

  it.each([
    ["a sign-out or a change of account", () => forgetLoadedData()],
    ["a switch into a child's profile", () => void resetPerUserClientState()],
  ])("%s in an open tab forgets the place and the city", async (_what, gone) => {
    arrives(ANA);
    act(() => setAreaOrigin(BROOKLYN));
    await share();
    act(gone);
    expect(origin()).toBeNull();
    expect(kept()).toBeNull();
  });

  it.each([
    ["a sign-out", () => forgetLoadedData(), BEN],
    ["a switch into a child's profile", () => void resetPerUserClientState(), CHILD],
  ])("an answer the device gives after %s is nobody's", async (_what, gone, next) => {
    const answers: { ok: PositionCallback; no: PositionErrorCallback }[] = [];
    vi.stubGlobal("navigator", {
      language: "en-US",
      geolocation: {
        getCurrentPosition: (ok: PositionCallback, no: PositionErrorCallback) =>
          answers.push({ ok, no }),
      },
    });
    arrives(ANA);
    for (const answer of [
      () => answers[0].ok({ coords: { latitude: 1, longitude: 2 } } as GeolocationPosition),
      () => answers[1].no({ code: 1 } as GeolocationPositionError),
    ]) {
      const asked = requestViewerLocation();
      act(gone);
      arrives(next);
      await act(async () => {
        answer();
        await asked;
      });
      expect(getViewerLocation()).toMatchObject({ origin: null, status: "idle", error: null });
      expect(kept()).toBeNull();
      arrives(ANA);
    }
  });

  it("the same member again, as with every refreshed token, changes nothing", async () => {
    arrives(ANA);
    await share();
    const before = getViewerLocation();
    arrives(person("ana"));
    expect(getViewerLocation()).toBe(before);
  });
});

describe("the member's own city", () => {
  it("is measured from, roughly, while there is no position, and is never kept", async () => {
    arrives(ANA);
    act(() => setAreaOrigin(BROOKLYN));
    expect(origin()).toEqual({
      coords: BROOKLYN.coords,
      kind: "city",
      label: "Brooklyn",
      approx: true,
    });
    expect(kept()).toBeNull();
    await share();
    expect(origin()).toMatchObject({ kind: "device", coords: HOME });
  });

  it("is not lost to a refused position", async () => {
    vi.stubGlobal("navigator", {
      geolocation: {
        getCurrentPosition: (_ok: PositionCallback, no: PositionErrorCallback) =>
          no({ code: 1 } as GeolocationPositionError),
      },
    });
    arrives(ANA);
    act(() => setAreaOrigin(BROOKLYN));
    await share();
    expect(getViewerLocation()).toMatchObject({ coords: null, status: "denied", error: "denied" });
    expect(origin()).toMatchObject({ kind: "city", label: "Brooklyn" });
  });
});
