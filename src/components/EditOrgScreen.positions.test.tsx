// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Org } from "@/lib/sample-data";

// The page, the store and the server's list of fields (TeamPatch) are the real ones here.
const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  /** The columns each save wrote to the row. */
  writes: [] as Record<string, unknown>[],
  /** While true, saves fail. */
  offline: false,
}));

vi.mock("@/lib/teams.functions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/teams.functions")>();
  return {
    ...real,
    listTeams: async () => [],
    updateTeam: async ({ data }: { data: unknown }) => {
      if (h.offline) throw new TypeError("Failed to fetch");
      const { id: _id, verified_venues: _venues, ...columns } = real.TeamPatch.parse(data);
      h.writes.push(columns);
      h.row = { ...h.row, ...columns };
      return h.row;
    },
  };
});
vi.mock("@/lib/org-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-store")>()),
  isMyOrg: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-start")>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" } }) }));
vi.mock("@/lib/trainer-orgs.functions", () => ({
  listTrainerOrgs: vi.fn(),
  requestToJoinTrainerOrg: vi.fn(),
  createTrainerOrg: vi.fn(),
  getTrainerOrgForTrainer: vi.fn(),
  leaveTrainerOrg: vi.fn(),
}));
vi.mock("@/lib/places.functions", () => ({
  autocompletePlaces: vi.fn(),
  getPlaceDetails: vi.fn(),
}));
vi.mock("@/lib/geocode.functions", () => ({ reverseGeocode: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: null } }),
      getUser: async () => ({ data: { user: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    from: () => ({}),
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
  },
}));

import { EditOrgScreen } from "./EditOrgScreen";
import { getOrgById } from "@/lib/org-store";
import { openSpotCount } from "@/lib/team-recruiting";
import { ORGS } from "@/lib/sample-data";

const BIO = "A friendly weeknight squad that always needs a big body.";

function page(patch: Partial<Org> = {}): Org {
  return {
    id: "t-1",
    kind: "team",
    name: "Eastside Elite",
    handle: "@eastside",
    tagline: "Weeknight hoops",
    city: "Atlanta, GA, USA",
    founded: 2024,
    sports: ["Basketball"],
    verified: false,
    cover: "",
    avatar: "EE",
    avatarInitials: "EE",
    accent: "#a3ff12",
    followers: 0,
    roster: 0,
    bio: BIO,
    achievements: [],
    upcoming: [],
    posts: [],
    staff: [],
    ...patch,
  } as Org;
}

/** For waits on an animated step or on the 800 ms autosave, which a loaded machine slows down. */
const slow = { timeout: 5000 };
const step = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const tap = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }, slow));
const saves = (n: number) => waitFor(() => expect(h.writes).toHaveLength(n), slow);
async function openDetails(org: Org) {
  render(<EditOrgScreen org={org} />);
  step(/^continue/i);
  await screen.findByDisplayValue(org.bio, {}, slow);
}
/** What the count beside a position says. */
const count = (position: string, among = within(document.body)) =>
  among.getByRole("button", { name: `Add one ${position}` }).previousElementSibling?.textContent;
/** How many spots the Teams tab counts as open. */
const recruiting = () => openSpotCount(getOrgById("t-1")!);

beforeEach(() => {
  ORGS.length = 0;
  h.writes = [];
  h.offline = false;
  h.row = { id: "t-1", owner_id: "u-1", kind: "team" };
});
afterEach(cleanup);

describe("a team's open spots", { timeout: 20_000 }, () => {
  it("are taken down one by one, and then the team is not recruiting any more", async () => {
    await openDetails(page({ positionsNeeded: { Basketball: { Center: 2 } } }));
    expect(count("Center")).toBe("2");

    await tap("Remove one Center");
    expect(count("Center")).toBe("1");
    await saves(1);
    expect(h.row.positions_needed).toEqual({ Basketball: { Center: 1 } });

    await waitFor(() => expect(recruiting()).toBe(1), slow);

    await tap("Remove one Center");
    await saves(2);
    expect(h.row.positions_needed).toEqual({ Basketball: {} });
    await waitFor(() => expect(recruiting()).toBe(0), slow);
  });

  it("can be added, also back to the number the page was opened with", async () => {
    await openDetails(page({ positionsNeeded: { Basketball: { Center: 1 } } }));
    await tap("Remove one Center");
    await saves(1);
    expect(h.row.positions_needed).toEqual({ Basketball: {} });

    step(/^add one center$/i);
    step(/^add one point guard$/i);
    await saves(2);
    expect(h.row.positions_needed).toEqual({ Basketball: { Center: 1, "Point Guard": 1 } });
    await tap("Remove one Point Guard");
    await saves(3);
    expect(h.row.positions_needed).toEqual({ Basketball: { Center: 1 } });
  });

  it("are only written by a save that changes them", async () => {
    await openDetails(page({ positionsNeeded: { Basketball: { Center: 2 } } }));
    const bio = screen.getByDisplayValue(BIO);
    fireEvent.change(bio, { target: { value: `${BIO} Join us.` } });
    await saves(1);
    expect(h.writes[0].bio).toBe(`${BIO} Join us.`);
    expect(h.writes[0]).not.toHaveProperty("positions_needed");

    await tap("Remove one Center");
    await saves(2);
    expect(h.writes[1].positions_needed).toEqual({ Basketball: { Center: 1 } });

    fireEvent.change(bio, { target: { value: `${BIO} Come by.` } });
    await saves(3);
    expect(h.writes[2].bio).toBe(`${BIO} Come by.`);
    expect(h.writes[2]).not.toHaveProperty("positions_needed");
  });

  it("are written by a later save when the one that changed them fails", async () => {
    await openDetails(page({ positionsNeeded: { Basketball: { Center: 1 } } }));
    h.offline = true;
    await tap("Remove one Center");
    await screen.findAllByText(/^Not saved/, {}, slow);

    h.offline = false;
    fireEvent.change(screen.getByDisplayValue(BIO), { target: { value: `${BIO} Join us.` } });
    await saves(1);
    expect(h.writes[0].positions_needed).toEqual({ Basketball: {} });
  });

  it("count only for the sports the team plays", async () => {
    const both = { Basketball: { Center: 1 }, Soccer: { Goalkeeper: 2 } };
    h.row.positions_needed = both;
    render(
      <EditOrgScreen org={page({ sports: ["Basketball", "Soccer"], positionsNeeded: both })} />,
    );
    await tap(/soccer$/i);
    await saves(1);
    await waitFor(() => expect(recruiting()).toBe(1), slow);
    step(/^continue/i);
    await screen.findByDisplayValue(BIO, {}, slow);
    expect(screen.queryByRole("group", { name: "Soccer — positions needed" })).toBeNull();
    expect(count("Center")).toBe("1");
  });

  it("are asked for each sport by itself, also when two share a position", async () => {
    const positionsNeeded = { Baseball: { Catcher: 2 } };
    await openDetails(page({ sports: ["Baseball", "Softball"], positionsNeeded }));
    const softball = within(screen.getByRole("group", { name: "Softball — positions needed" }));
    fireEvent.click(softball.getByRole("button", { name: "Add one Pitcher" }));
    expect(count("Pitcher", softball)).toBe("1");
    await saves(1);
    expect(h.row.positions_needed).toEqual({ Baseball: { Catcher: 2 }, Softball: { Pitcher: 1 } });
  });
});
