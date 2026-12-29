// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Org } from "@/lib/sample-data";

// The page, the store and the server's list of fields (TeamPatch) are the real ones here: a trainer's cancellation
// cutoff and refund policy used to get lost between them.
const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  /** The columns each save wrote to the row. */
  writes: [] as Record<string, unknown>[],
  /** The next save is stored, but the page never hears back. */
  loseNextAnswer: false,
}));

vi.mock("@/lib/teams.functions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/teams.functions")>();
  return {
    ...real,
    listTeams: async () => [],
    updateTeam: async ({ data }: { data: unknown }) => {
      const { id: _id, verified_venues: _venues, ...columns } = real.TeamPatch.parse(data);
      h.writes.push(columns);
      h.row = { ...h.row, ...columns };
      if (h.loseNextAnswer) {
        h.loseNextAnswer = false;
        throw new TypeError("Failed to fetch");
      }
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
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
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
import { ORGS } from "@/lib/sample-data";

const VENUE = "120 Peachtree St, Atlanta, GA, USA";

/** A trainer page with the terms a new page starts with. */
function trainer(patch: Partial<Org> = {}): Org {
  return {
    id: "c-1",
    kind: "coach",
    name: "Sam Rivera",
    handle: "@samrivera",
    tagline: "Hitting and fielding",
    city: "Atlanta, GA, USA",
    founded: 2026,
    sports: ["Baseball"],
    verified: false,
    cover: "",
    avatar: "SR",
    avatarInitials: "SR",
    accent: "#a3ff12",
    followers: 0,
    roster: 0,
    bio: "Fifteen years of coaching hitters and infielders of every level.",
    achievements: [],
    upcoming: [],
    posts: [],
    credentials: [],
    ratePerHour: 75,
    sessionTypes: ["1:1"],
    ageGroups: ["teen"],
    skillRange: { min: 1, max: 3 },
    availabilitySlots: [],
    availabilityOverrides: [],
    availabilityRules: [],
    timezone: "America/New_York",
    cancelCutoffMin: 120,
    refundRule: "until_cutoff",
    lateRefundPct: 0,
    venueAddresses: [VENUE],
    primaryVenue: VENUE,
    ...patch,
  } as Org;
}

/** For waits on an animated step or on the 800 ms autosave, which a loaded machine slows down. */
const slow = { timeout: 5000 };
const next = () => fireEvent.click(screen.getByRole("button", { name: /^continue/i }));
const field = (label: RegExp) => screen.findByLabelText<HTMLSelectElement>(label, {}, slow);
async function pick(label: RegExp, value: string) {
  fireEvent.change(await field(label), { target: { value } });
}
const saves = (n: number) => waitFor(() => expect(h.writes).toHaveLength(n), slow);
function openTerms(org: Org) {
  render(<EditOrgScreen org={org} />);
  for (let i = 0; i < 3; i++) next();
}

const CUTOFF = /^cancellation cutoff/i;
const POLICY = /^refund policy/i;
const SHARE = /^late cancellations and no-shows/i;

beforeEach(() => {
  ORGS.length = 0;
  h.writes = [];
  h.loseNextAnswer = false;
  h.row = {
    id: "c-1",
    owner_id: "u-1",
    kind: "coach",
    cancel_cutoff_min: 120,
    refund_rule: "until_cutoff",
    late_refund_pct: 0,
    venue_addresses: [VENUE],
    primary_venue: VENUE,
  };
});
afterEach(cleanup);

describe("a trainer's cancellation cutoff and refund policy", () => {
  it.each([
    ["the cutoff", CUTOFF, "1440", { cancel_cutoff_min: 1440 }],
    ["the refund policy", POLICY, "none", { refund_rule: "none", late_refund_pct: 0 }],
    ["the late share", SHARE, "50", { refund_rule: "until_cutoff", late_refund_pct: 50 }],
  ])(
    "stores %s when nothing else is changed, and shows it when the page is opened again",
    async (_what, label, value, columns) => {
      openTerms(trainer());
      await pick(label, value);
      await saves(1);
      expect(h.row).toMatchObject(columns);
      await waitFor(() => expect(getOrgById("c-1")).toBeDefined());

      cleanup();
      openTerms(getOrgById("c-1")!);
      expect((await field(label)).value).toBe(value);
    },
    15_000,
  );

  it("stores the earlier terms when they are switched back", async () => {
    openTerms(trainer());
    await pick(POLICY, "none");
    await pick(CUTOFF, "1440");
    await saves(1);
    expect(h.row).toMatchObject({ refund_rule: "none", cancel_cutoff_min: 1440 });

    await pick(POLICY, "until_cutoff");
    await pick(CUTOFF, "120");
    await saves(2);
    expect(h.row).toMatchObject({ refund_rule: "until_cutoff", cancel_cutoff_min: 120 });
  }, 15_000);

  it("stores the earlier terms after a save that was stored although it failed here", async () => {
    openTerms(trainer());
    h.loseNextAnswer = true;
    await pick(POLICY, "none");
    await saves(1);
    expect(h.row).toMatchObject({ refund_rule: "none" });

    await pick(POLICY, "until_cutoff");
    await pick(CUTOFF, "60");
    await saves(2);
    expect(h.row).toMatchObject({ refund_rule: "until_cutoff", cancel_cutoff_min: 60 });
  }, 15_000);

  // Opened again soon after a save, the page starts from the copy the router kept and gets the stored one a moment
  // later. An old tab never gets it.
  it.each([
    ["the page then gets the stored ones", true],
    ["the page keeps its older copy", false],
  ])(
    "leaves newer terms alone in a save of something else, when %s",
    async (_what, arrives) => {
      h.row = { ...h.row, cancel_cutoff_min: 60, refund_rule: "none" };
      const page = render(<EditOrgScreen org={trainer()} />);
      if (arrives) {
        const stored = trainer({ cancelCutoffMin: 60, refundRule: "none" });
        page.rerender(<EditOrgScreen org={stored} />);
      }
      fireEvent.change(screen.getByPlaceholderText("One line that sums you up"), {
        target: { value: "New season" },
      });
      await saves(1);
      expect(h.row).toMatchObject({
        tagline: "New season",
        cancel_cutoff_min: 60,
        refund_rule: "none",
      });

      for (let i = 0; i < 3; i++) next();
      expect((await field(CUTOFF)).value).toBe(arrives ? "60" : "120");
      expect((await field(POLICY)).value).toBe(arrives ? "none" : "until_cutoff");
    },
    15_000,
  );
});
