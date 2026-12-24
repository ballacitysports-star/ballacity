// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Org } from "@/lib/sample-data";

const h = vi.hoisted(() => ({
  updateOrg: vi.fn(),
  nav: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => h.nav,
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
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" } }) }));
vi.mock("@/lib/org-store", () => ({
  getOrgById: vi.fn(),
  ensureOrgById: vi.fn(),
  updateOrg: h.updateOrg,
  deleteOrg: vi.fn(),
  isMyOrg: () => true,
}));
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
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    from: () => ({}),
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
  },
}));

import { EditOrgScreen } from "./EditOrgScreen";

const VENUE = "120 Peachtree St, Atlanta, GA, USA";

/** A trainer page whose weekly schedule started two months ago, and whose one closed day has gone by. */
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
    availabilityOverrides: [{ date: "2026-11-26", closed: true, windows: [] }],
    availabilityRules: [
      {
        id: "r-1",
        label: "",
        weekdays: ["tue", "thu"],
        start: "17:00",
        end: "20:00",
        venue: VENUE,
        freq: "weekly",
        interval: 1,
        anchorDate: "2026-10-23",
      },
    ],
    timezone: "America/New_York",
    venueAddresses: [VENUE],
    primaryVenue: VENUE,
    ...patch,
  } as Org;
}

/** For waits on an animated step or on the 800 ms autosave, which a loaded machine slows down. */
const slow = { timeout: 5000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What the nth save sent (0-based). */
const sent = (n: number) => h.updateOrg.mock.calls[n]![1] as Partial<Org>;
const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const goForward = (steps: number) => {
  for (let i = 0; i < steps; i++) click(/^continue/i);
};
const editTagline = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText("One line that sums you up"), {
    target: { value },
  });

beforeEach(() => {
  // Only the date is fixed: the step animations and the 800 ms autosave run on real timers, as in the app.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 9, 0) });
  h.updateOrg.mockReset();
  h.updateOrg.mockImplementation(async (_id: string, patch: Partial<Org>) => ({
    ...trainer(),
    ...patch,
  }));
  h.nav.mockReset();
  Object.values(h.toast).forEach((fn) => fn.mockReset());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("EditOrgScreen on a trainer page whose schedule has started", () => {
  it("saves a change, and sends the schedule and the past date exception as they were", async () => {
    render(<EditOrgScreen org={trainer()} />);
    editTagline("Hitting, fielding and more");
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    expect(sent(0).tagline).toBe("Hitting, fielding and more");
    expect(sent(0).availabilityRules).toEqual(trainer().availabilityRules);
    expect(sent(0).availabilityOverrides).toEqual(trainer().availabilityOverrides);
    expect(screen.queryByRole("alert")).toBeNull();
  }, 15_000);

  it("shows no error for them on the Availability step", async () => {
    render(<EditOrgScreen org={trainer()} />);
    goForward(3);
    await screen.findByText("Every Tue, Thu", undefined, slow);
    expect(screen.queryByText(/in the past/i)).toBeNull();
  }, 15_000);

  it("keeps saving on a page left open until a schedule and a closed day added on it have passed", async () => {
    const page = trainer({ availabilityRules: [], availabilityOverrides: [] });
    const { container } = render(<EditOrgScreen org={page} />);
    goForward(3);
    fireEvent.click(await screen.findByRole("button", { name: /add rule/i }, slow));
    fireEvent.click(screen.getByRole("button", { name: "24" }));
    fireEvent.click(await screen.findByRole("button", { name: /mark this day closed/i }, slow));
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);
    expect(sent(0).availabilityRules).toMatchObject([{ anchorDate: "2026-12-24" }]);
    expect(sent(0).availabilityOverrides).toMatchObject([{ date: "2026-12-24", closed: true }]);

    // The next morning, on the same page: both lists change again.
    vi.setSystemTime(new Date(2026, 11, 25, 9, 0));
    fireEvent.change(container.querySelector('input[placeholder="e.g. Youth clinic"]')!, {
      target: { value: "Youth clinic" },
    });
    fireEvent.click(screen.getByText("26").closest("button")!);
    fireEvent.click(await screen.findByRole("button", { name: /mark this day closed/i }, slow));
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(2), slow);
    expect(sent(1).availabilityRules).toMatchObject([
      { anchorDate: "2026-12-24", label: "Youth clinic" },
    ]);
    expect(sent(1).availabilityOverrides).toMatchObject([
      { date: "2026-12-24" },
      { date: "2026-12-26" },
    ]);
    expect(screen.queryByText(/in the past/i)).toBeNull();
  }, 20_000);
});

describe("EditOrgScreen when a change is not saved", () => {
  it("refuses a start date newly set in the past, and names the rule on every step", async () => {
    const { container } = render(<EditOrgScreen org={trainer()} />);
    goForward(3);
    fireEvent.click(await screen.findByText("Every Tue, Thu", undefined, slow));
    fireEvent.change(container.querySelector('input[type="date"]')!, {
      target: { value: "2026-10-01" },
    });
    const message = "Not saved — Availability, rule 1: Start date is in the past.";
    expect(screen.getByRole("alert").textContent).toBe(message);
    // Said once: the line at the top of the page gives way to it.
    expect(screen.getAllByText(/not saved/i)).toHaveLength(1);

    click(/^back$/i);
    await screen.findByText("Session venues", undefined, slow);
    expect(screen.getByRole("alert").textContent).toBe(message);
    await sleep(900);
    expect(h.updateOrg).not.toHaveBeenCalled();
  }, 15_000);

  it.each([
    [
      "weekly hours",
      { availabilitySlots: [{ day: "mon", start: "19:00", end: "17:00" }] } as Partial<Org>,
      "Not saved — Availability: End time must be after start time.",
    ],
    [
      "a date exception",
      {
        availabilityOverrides: [
          { date: "2026-12-26", windows: [{ start: "09:00", end: "11:00", venue: "Old gym" }] },
        ],
      } as Partial<Org>,
      "Not saved — Availability: Pick a venue from your verified list.",
    ],
  ])("names the Availability step for a problem with %s", (_what, page, message) => {
    render(<EditOrgScreen org={trainer(page)} />);
    editTagline("New season");
    expect(screen.getByRole("alert").textContent).toBe(message);
  });

  it("names the Venues step for an address that was not picked from the suggestions", async () => {
    render(<EditOrgScreen org={trainer()} />);
    goForward(2);
    fireEvent.click(await screen.findByRole("button", { name: /add venue/i }, slow));
    expect(screen.getByRole("alert").textContent).toBe("Not saved — Venues: Address is required");
  }, 15_000);

  it("stops saying so once the field is back to what is saved", () => {
    render(<EditOrgScreen org={trainer()} />);
    const name = screen.getByDisplayValue("Sam Rivera");
    fireEvent.change(name, { target: { value: "" } });
    expect(screen.getByRole("alert").textContent).toBe("Not saved — name is required");
    fireEvent.change(name, { target: { value: "Sam Rivera" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stays on the page when Done can't save, and leaves once Retry has", async () => {
    h.updateOrg.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<EditOrgScreen org={trainer()} />);
    goForward(4);
    fireEvent.click(await screen.findByRole("button", { name: "Coral" }, slow));
    click(/done/i);
    const alert = await screen.findByRole("alert", undefined, slow);
    expect(alert.textContent).toMatch(/^Not saved — We couldn't connect\./);
    await sleep(50);
    expect(h.nav).not.toHaveBeenCalled();

    // Said on the other steps too.
    click(/^back$/i);
    await screen.findByText("Cancellation cutoff", undefined, slow);
    expect(screen.getByRole("alert")).toBeTruthy();

    h.updateOrg.mockImplementation(async (_id: string, patch: Partial<Org>) => ({
      ...trainer(),
      ...patch,
    }));
    click(/^retry$/i);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), slow);
    expect(h.updateOrg.mock.lastCall![1].accent).toBe("#ff3d68");
    goForward(1);
    fireEvent.click(await screen.findByRole("button", { name: /done/i }, slow));
    await waitFor(() => expect(h.nav).toHaveBeenCalledTimes(1), slow);
  }, 20_000);

  it("stays on the page when Done is pressed during a save and the edit made since can't be saved", async () => {
    let answer!: (saved: Org) => void;
    h.updateOrg.mockImplementationOnce(() => new Promise<Org>((resolve) => (answer = resolve)));
    render(<EditOrgScreen org={trainer()} />);
    goForward(4);
    fireEvent.click(await screen.findByRole("button", { name: "Coral" }, slow));
    await waitFor(() => expect(h.updateOrg).toHaveBeenCalledTimes(1), slow);

    h.updateOrg.mockRejectedValue(new TypeError("Failed to fetch"));
    click(/^sky$/i);
    click(/done/i);
    answer({ ...trainer(), accent: "#ff3d68" });
    expect((await screen.findByRole("alert", undefined, slow)).textContent).toMatch(
      /^Not saved — /,
    );
    expect(h.updateOrg.mock.lastCall![1].accent).toBe("#8ad6ff");
    await sleep(50);
    expect(h.nav).not.toHaveBeenCalled();
  }, 15_000);
});
