// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/** The nearby panel on Find players measures from the page's one place, and does not ask for the city on the profile itself. */
const env = vi.hoisted(() => ({
  geocode: vi.fn(async ({ data }: { data: { address: string } }) =>
    data.address === "Queens" ? { lat: 40.7282, lng: -73.7949 } : { lat: 34.05, lng: -118.24 },
  ),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock("@/components/ui/drawer", () => {
  const Part = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Drawer: Part,
    DrawerContent: Part,
    DrawerDescription: () => null,
    DrawerHeader: Part,
    DrawerTitle: Part,
    DrawerTrigger: Part,
  };
});
vi.mock("@/lib/geocode.functions", () => ({ geocodeAddress: env.geocode }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/lib/user-avatars", () => ({ usePrefetchUserAvatars: () => {} }));

import { NearbyPlayersPanel } from "./NearbyPlayersPanel";
import { __resetViewerLocationForTests, setAreaOrigin } from "@/lib/geo";

const player = (id: string, city: string) => ({
  id,
  user_id: id,
  author_name: `Player ${id}`,
  author_sport_levels: {},
  sports: ["Tennis"],
  city,
});
const players = [player("far", "Los Angeles"), player("near", "Queens")] as never;
const open = () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NearbyPlayersPanel
        players={players}
        mySports={["Tennis"]}
        currentUserId="me"
        withinMi={25}
      />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  window.localStorage.clear();
  __resetViewerLocationForTests();
  env.geocode.mockClear();
});
afterEach(cleanup);

it("says which place it is closest to, and ranks from there", async () => {
  setAreaOrigin({ coords: { lat: 40.6782, lng: -73.9442 }, label: "Brooklyn" });
  open();
  expect(screen.getByText("Closest to Brooklyn")).toBeTruthy();
  await vi.waitFor(() => expect(screen.getAllByText(/^Player /)).toHaveLength(2));
  expect(screen.getAllByText(/^Player /).map((el) => el.textContent)).toEqual([
    "Player near",
    "Player far",
  ]);
  expect(env.geocode.mock.calls.map(([{ data }]) => data.address).sort()).toEqual([
    "Los Angeles",
    "Queens",
  ]);
});

it("calls only those near who are", async () => {
  setAreaOrigin({ coords: { lat: 40.6782, lng: -73.9442 }, label: "Brooklyn" });
  open();
  expect(await screen.findByText("1 near you")).toBeTruthy();
  cleanup();
  __resetViewerLocationForTests();
  setAreaOrigin({ coords: { lat: 41.8781, lng: -87.6298 }, label: "Chicago" });
  open();
  await vi.waitFor(() => expect(screen.getAllByText(/^Player /)).toHaveLength(2));
  expect(screen.getByText("Explore")).toBeTruthy();
  expect(screen.queryByText(/near you$/)).toBeNull();
});

it("without a place it names none", () => {
  open();
  expect(screen.queryByText(/^Closest to/)).toBeNull();
});
