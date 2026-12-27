// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

/**
 * The team and trainer editors as the app runs them: their real routes in a real router, the real store, and the
 * server's own list of fields (TeamPatch). Details that were already saved used to get lost between those.
 */
const h = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  /** While set, saves wait for it before they are stored and answered; a rejection fails them. */
  hold: null as Promise<void> | null,
  /** Delivers a change of the teams table to the store's live channel. */
  live: (_payload: unknown): void => {},
}));

vi.mock("@/lib/teams.functions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/teams.functions")>();
  return {
    ...real,
    listTeams: async () => Object.values(h.rows),
    updateTeam: async ({ data }: { data: unknown }) => {
      const { id, verified_venues: _venues, ...columns } = real.TeamPatch.parse(data);
      await h.hold;
      h.rows[id] = { ...h.rows[id], ...columns };
      return h.rows[id];
    },
  };
});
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
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, loading: false }) }));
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
vi.mock("@/integrations/supabase/client", () => {
  const session = { access_token: "token", user: { id: "u-1" } };
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session } }),
        getUser: async () => ({ data: { user: session.user } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
      from: () => ({}),
      channel: () => ({
        on: (_event: string, _filter: unknown, deliver: (payload: unknown) => void) => {
          h.live = deliver;
          return { subscribe: () => ({}) };
        },
      }),
    },
  };
});
// An upload that has finished: what it hands the page is the new picture's address.
vi.mock("@/components/ImageUploader", () => ({
  ImageUploader: (props: { kind: string; onChange: (url: string) => void }) => (
    <button type="button" onClick={() => props.onChange("https://img.test/new.png")}>
      New {props.kind}
    </button>
  ),
}));

import { Route as TeamEditor } from "@/routes/teams.$teamId.edit";
import { Route as TrainerEditor } from "@/routes/trainers.$trainerId.edit";

const VENUE = "120 Peachtree St, Atlanta, GA, USA";

/** Every column either kind of page can hold, each with a value that is not the column's default. */
const details = {
  owner_id: "u-1",
  name: "Sam Rivera",
  handle: "@samrivera",
  tagline: "Old line",
  city: "Atlanta, GA, USA",
  founded: 2019,
  sports: ["Basketball"],
  bio: "Fifteen years of working with players of every level.",
  achievements: ["2024 League Finalist"],
  accent: "#ff5500",
  avatar: "SR",
  avatar_url: "https://img.test/old.png",
  cover: "https://img.test/cover.png",
  skill_min: 2,
  skill_max: 4,
  format: "5v5",
  formats: ["5v5", "3v3"],
  venues: ["Indoor"],
  cadence: "Weekly",
  cadences: ["Weekly", "Tournaments"],
  positions_needed: { Basketball: { "Point Guard": 2 } },
  rating_system: "SELF",
  rating_min: "2",
  rating_max: "4",
  distances: ["5K"],
  league: "City League",
  home_court: "Tompkins Square Courts",
  wins: 7,
  losses: 2,
  staff: [
    { name: "Dana Lee", role: "Head Coach", avatar: `data:image/jpeg;base64,${"A".repeat(80)}` },
  ],
  credentials: ["USATF Level 2"],
  rate_per_hour: 90,
  session_types: ["1:1"],
  age_groups: ["teen"],
  venue_addresses: [VENUE],
  venue_geo: [{ address: VENUE, placeId: "p-1", lat: 33.76, lng: -84.39 }],
  primary_venue: VENUE,
  availability_slots: [{ day: "mon", start: "09:00", end: "17:00", venue: VENUE }],
  availability_overrides: [{ date: "2027-01-04", closed: true }],
  availability_rules: [
    {
      id: "r-1",
      weekdays: ["sat"],
      start: "09:00",
      end: "12:00",
      freq: "weekly",
      anchorDate: "2027-01-02",
    },
  ],
  timezone: "America/Chicago",
  cancel_cutoff_min: 1440,
  refund_rule: "before_start",
  late_refund_pct: 25,
};

const PAGES = [
  { kind: "team", editor: TeamEditor, path: "/teams/$teamId/edit", photoStep: 3 },
  { kind: "coach", editor: TrainerEditor, path: "/trainers/$trainerId/edit", photoStep: 1 },
] as const;

// The store reads the list once, so every page is in it from the start.
for (const { kind } of PAGES) {
  for (const visit of ["one-change", "reopened", "still-saving", "save-failed", "big-photo"]) {
    const id = `${kind}-${visit}`;
    h.rows[id] = { ...details, id, kind };
  }
}

/** For waits on an animated step or on the 800 ms autosave, which a loaded machine slows down. */
const slow = { timeout: 5000 };
const nameField = () => screen.getByDisplayValue("Sam Rivera");
const taglineField = () =>
  screen.findByPlaceholderText<HTMLInputElement>("One line that sums you up", {}, slow);

/** The app opened on one page's editor. */
function openEditor({ editor, path }: (typeof PAGES)[number], id: string) {
  const root = createRootRoute();
  // The same wiring routeTree.gen.ts gives it, under a bare root.
  const edit = editor.update({ id: path, path, getParentRoute: () => root } as never);
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>Another page</p>,
  });
  const url = path.replace(/\$\w+/, id);
  const router = createRouter({
    routeTree: root.addChildren([edit as never, home]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(<RouterProvider router={router as never} />);
  const go = (to: string) => act(() => router.navigate({ href: to }));
  return {
    leave: async () => {
      await go("/");
      await screen.findByText("Another page", {}, slow);
    },
    reopen: () => go(url),
  };
}

/** Holds the next saves back until `store` or `fail` is called. */
function holdSaves() {
  let store = () => {};
  let fail = () => {};
  h.hold = new Promise<void>((resolve, reject) => {
    store = resolve;
    fail = () => reject(new TypeError("Failed to fetch"));
  });
  h.hold.catch(() => {});
  const end = (how: () => void) => act(async () => (how(), (h.hold = null)));
  return { store: () => end(store), fail: () => end(fail) };
}
/** Goes to the form's next step. */
const next = () => fireEvent.click(screen.getByRole("button", { name: /^continue/i }));

afterEach(() => {
  cleanup();
  h.hold = null;
});

describe.each(PAGES)("the $kind editor", (page) => {
  it("saves only what was changed", async () => {
    const id = `${page.kind}-one-change`;
    const before = h.rows[id];
    openEditor(page, id);
    await taglineField();

    fireEvent.change(nameField(), { target: { value: "Sam R." } });
    await waitFor(() => expect(h.rows[id].name).toBe("Sam R."), slow);

    expect(h.rows[id]).toEqual({ ...before, name: "Sam R." });
  }, 15_000);

  it("opens again with what was saved, so the next change keeps it", async () => {
    const id = `${page.kind}-reopened`;
    const before = h.rows[id];
    const app = openEditor(page, id);

    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    for (let step = 1; step < page.photoStep; step++) next();
    fireEvent.click(await screen.findByRole("button", { name: "New avatar" }, slow));
    const saved = { tagline: "New line", avatar_url: "https://img.test/new.png" };
    await waitFor(() => expect(h.rows[id]).toMatchObject(saved), slow);

    await app.leave();
    await app.reopen();
    expect((await taglineField()).value).toBe("New line");

    fireEvent.change(nameField(), { target: { value: "Sam R." } });
    await waitFor(() => expect(h.rows[id].name).toBe("Sam R."), slow);
    expect(h.rows[id]).toEqual({ ...before, ...saved, name: "Sam R." });
  }, 25_000);

  it("waits for a save that is still under way before it opens again", async () => {
    const id = `${page.kind}-still-saving`;
    const before = h.rows[id];
    const app = openEditor(page, id);

    // The second line is typed during the first one's save, so it goes out only after that.
    const saves = holdSaves();
    fireEvent.change(await taglineField(), { target: { value: "First line" } });
    await screen.findByText(/^saving/i, {}, slow);
    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    await app.leave();
    const reopened = app.reopen();
    await saves.store();
    await reopened;

    expect((await taglineField()).value).toBe("New line");
    if (page.kind === "coach") {
      next();
      const teens = await screen.findByRole("button", { name: /^teens/i }, slow);
      expect(teens.getAttribute("aria-pressed")).toBe("true");
    }
    expect(h.rows[id]).toEqual({ ...before, tagline: "New line" });
  }, 25_000);

  it("shows what is stored when the save it waited for fails", async () => {
    const id = `${page.kind}-save-failed`;
    const app = openEditor(page, id);

    const saves = holdSaves();
    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    await app.leave();
    const reopened = app.reopen();
    await saves.fail();
    await reopened;

    expect((await taglineField()).value).toBe("Old line");
  }, 25_000);

  it("keeps every detail after a live change that came without its longer values", async () => {
    const id = `${page.kind}-big-photo`;
    const before = h.rows[id];
    const app = openEditor(page, id);

    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    await waitFor(() => expect(h.rows[id].tagline).toBe("New line"), slow);
    // What Supabase sends for a change over 1 MB, which one staff photo can reach.
    const short = Object.entries(h.rows[id]).filter(([, v]) => JSON.stringify(v).length <= 64);
    act(() =>
      h.live({
        eventType: "UPDATE",
        new: Object.fromEntries(short),
        errors: ["Error 413: Payload Too Large"],
      }),
    );
    await app.leave();
    await app.reopen();

    fireEvent.change(await screen.findByDisplayValue("Sam Rivera", {}, slow), {
      target: { value: "Sam R." },
    });
    await waitFor(() => expect(h.rows[id].name).toBe("Sam R."), slow);
    expect(h.rows[id]).toEqual({ ...before, tagline: "New line", name: "Sam R." });
  }, 25_000);
});
