// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/** Without a position, distances are measured from the member's own city: one lookup at most, and nothing waits for it. */
const env = vi.hoisted(() => ({ user: { id: "ana" } as { id: string } | null, geocode: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/geocode.functions", () => ({
  geocodeAddress: env.geocode,
  reverseGeocode: vi.fn(),
}));

import { useAreaOrigin } from "./use-area-origin";
import {
  __resetViewerLocationForTests,
  getViewerLocation,
  setAreaOrigin,
  setManualViewerLocation,
} from "@/lib/geo";

function Page({ city }: { city: string | null | undefined }) {
  return useAreaOrigin(city) ? <p>cannot be found</p> : null;
}
let client: QueryClient;
let view: ReturnType<typeof render>;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const tree = (city: string | null | undefined) => (
  <QueryClientProvider client={client}>
    <Page city={city} />
    <Page city={city} />
  </QueryClientProvider>
);
async function open(city: string | null | undefined) {
  view = render(tree(city));
  await settle();
}
async function becomes(city: string | null | undefined) {
  view.rerender(tree(city));
  await settle();
}
const origin = () => getViewerLocation().origin;

beforeEach(() => {
  window.localStorage.clear();
  __resetViewerLocationForTests();
  env.user = { id: "ana" };
  env.geocode.mockReset().mockResolvedValue({ lat: 40.74, lng: -74.03 });
  client = new QueryClient();
});
afterEach(cleanup);

describe("useAreaOrigin", () => {
  it("a borough is measured from at once, without a lookup", async () => {
    view = render(tree("Brooklyn, New York"));
    expect(origin()).toMatchObject({ kind: "city", label: "Brooklyn", approx: true });
    await settle();
    expect(env.geocode).not.toHaveBeenCalled();
  });

  it("another city is looked up once, and not again on the next visit", async () => {
    await open("Hoboken, NJ");
    expect(env.geocode).toHaveBeenCalledTimes(1);
    expect(env.geocode).toHaveBeenCalledWith({ data: { address: "Hoboken, NJ" } });
    expect(origin()).toMatchObject({ coords: { lat: 40.74, lng: -74.03 }, label: "Hoboken" });
    cleanup();
    __resetViewerLocationForTests();
    client = new QueryClient();
    view = render(tree("Hoboken, NJ"));
    expect(origin()).toMatchObject({ label: "Hoboken" });
    await settle();
    expect(env.geocode).toHaveBeenCalledTimes(1);
  });

  it("a city that cannot be looked up gives nothing to measure from, and the page is told", async () => {
    const lost = () => view.queryAllByText("cannot be found").length;
    env.geocode.mockRejectedValue(new Error("Maps credentials missing"));
    client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    view = render(tree("Nowhere"));
    expect(lost()).toBe(0);
    await settle();
    expect([origin(), lost()]).toEqual([null, 2]);
    await becomes("Brooklyn");
    expect([origin()?.label, lost()]).toEqual(["Brooklyn", 0]);
  });

  it("follows the profile: another city, and none", async () => {
    await open("Brooklyn");
    await becomes("Queens");
    expect(origin()?.label).toBe("Queens");
    await becomes("");
    expect(origin()).toBeNull();
  });

  it("a page that does not know the city yet leaves the one another page has set", async () => {
    setAreaOrigin({ coords: { lat: 40.68, lng: -73.94 }, label: "Brooklyn" });
    await open(undefined);
    expect(origin()?.label).toBe("Brooklyn");
  });

  it("looks nothing up while there is a position, or for a visitor", async () => {
    setManualViewerLocation({ lat: 40.7, lng: -73.9 }, "Bushwick");
    await open("Hoboken, NJ");
    expect(origin()).toMatchObject({ kind: "place", label: "Bushwick" });
    cleanup();
    __resetViewerLocationForTests();
    window.localStorage.clear();
    env.user = null;
    await open("Hoboken, NJ");
    expect(origin()).toBeNull();
    expect(env.geocode).not.toHaveBeenCalled();
  });
});
