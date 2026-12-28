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
const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const rows: Record<string, Row> = {};
  let changes = 0;
  return {
    rows,
    /** Changes a stored row, and its `updated_at` with it, as the database does. */
    store: (id: string, columns: Row): Row =>
      (rows[id] = { ...rows[id], ...columns, updated_at: `2027-01-01T00:00:00.${++changes}` }),
    /** While set, saves wait for it: what becomes of them. */
    hold: null as Promise<"stored" | "refused" | "answer lost"> | null,
    /** While true, a stored page can't be read. */
    offline: false,
    /** Delivers a change of the teams table to the store's live channel. */
    live: (_payload: unknown): void => {},
  };
});

vi.mock("@/lib/teams.functions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/teams.functions")>();
  const moment = () => new Promise((resolve) => setTimeout(resolve, 30));
  return {
    ...real,
    listTeams: async () => Object.values(h.rows),
    updateTeam: async ({ data }: { data: unknown }) => {
      const { id, verified_venues: _venues, ...columns } = real.TeamPatch.parse(data);
      const end = await h.hold;
      // As over a network, the request takes a moment, and so does the answer.
      await moment();
      if (end === "refused") throw new TypeError("Failed to fetch");
      const row = h.store(id, columns);
      await moment();
      if (end === "answer lost") throw new TypeError("Failed to fetch");
      return row;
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
      from: () => {
        let columns: string[] = [];
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        const read = {
          select: (names: string) => ((columns = names.split(",")), read),
          eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), read),
          neq: (column: string, value: unknown) => (filters.push((r) => r[column] !== value), read),
          abortSignal: () => read,
          maybeSingle: async () => {
            const row = Object.values(h.rows).find((r) => filters.every((fits) => fits(r)));
            const data = row ? Object.fromEntries(columns.map((c) => [c, row[c]])) : null;
            const error = h.offline ? { message: "TypeError: Failed to fetch" } : null;
            return { data: error ? null : data, error };
          },
        };
        return read;
      },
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
const VISITS = [
  "changed",
  "reopened",
  "saving",
  "refused",
  "answer lost",
  "offline",
  "back",
  "missed",
  "big-photo",
];
for (const { kind } of PAGES) {
  for (const visit of VISITS)
    h.store(`${kind}-${visit}`, { ...details, id: `${kind}-${visit}`, kind });
}
/** A page's stored columns, except for when it was last changed. */
const stored = (id: string) => {
  const { updated_at: _, ...columns } = h.rows[id];
  return columns;
};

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
  const stuck = createRoute({
    getParentRoute: () => root,
    path: "/stuck",
    loader: () => new Promise<null>(() => {}),
  });
  const url = path.replace(/\$\w+/, id);
  const router = createRouter({
    routeTree: root.addChildren([edit as never, home, stuck]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(<RouterProvider router={router as never} />);
  const go = (to: string, meanwhile = () => {}) =>
    act(async () => {
      const arrived = router.navigate({ href: to });
      meanwhile();
      await arrived;
    });
  return {
    leave: async () => {
      await go("/");
      await screen.findByText("Another page", {}, slow);
    },
    reopen: (meanwhile?: () => void) => go(url, meanwhile),
    /** Goes to a page that doesn't load, and back again. */
    turnBack: () =>
      act(async () => {
        void router.navigate({ href: "/stuck" });
        await new Promise((resolve) => setTimeout(resolve, 100));
        router.history.back();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }),
  };
}

/** Holds the next saves back until the function it returns is called with what becomes of them. */
function holdSaves() {
  type End = Awaited<NonNullable<typeof h.hold>>;
  let end = (_end: End) => {};
  h.hold = new Promise((resolve) => (end = resolve));
  return (how: End) => {
    h.hold = null;
    end(how);
  };
}
/** Goes to the form's next step. */
const next = () => fireEvent.click(screen.getByRole("button", { name: /^continue/i }));
/** One more change on the open form, a new name: the rest of the page has to stay as it is. */
async function rename(id: string) {
  const before = stored(id);
  fireEvent.change(nameField(), { target: { value: "Sam R." } });
  await waitFor(() => expect(h.rows[id].name).toBe("Sam R."), slow);
  expect(stored(id)).toEqual({ ...before, name: "Sam R." });
  if (before.kind === "coach") {
    // Age groups are only sent when they are changed, so only the form can show that they were lost.
    next();
    const teens = await screen.findByRole("button", { name: /^teens/i }, slow);
    expect(teens.getAttribute("aria-pressed")).toBe("true");
  }
}

afterEach(() => {
  cleanup();
  h.hold = null;
  h.offline = false;
});

describe.each(PAGES)("the $kind editor", { timeout: 25_000 }, (page) => {
  it("saves only what was changed", async () => {
    const id = `${page.kind}-changed`;
    openEditor(page, id);
    await taglineField();
    await rename(id);
  });

  it("opens again with what was saved, so the next change keeps it", async () => {
    const id = `${page.kind}-reopened`;
    const before = stored(id);
    const app = openEditor(page, id);

    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    for (let step = 1; step < page.photoStep; step++) next();
    fireEvent.click(await screen.findByRole("button", { name: "New avatar" }, slow));
    const saved = { tagline: "New line", avatar_url: "https://img.test/new.png" };
    await waitFor(() => expect(h.rows[id]).toMatchObject(saved), slow);
    expect(stored(id)).toEqual({ ...before, ...saved });

    await app.leave();
    await app.reopen();
    expect((await taglineField()).value).toBe("New line");
    await rename(id);
  });

  it("waits for a save that is still under way before it opens again", async () => {
    const id = `${page.kind}-saving`;
    const before = stored(id);
    const app = openEditor(page, id);

    // The second line is typed during the first one's save, so it goes out only after that.
    const endSave = holdSaves();
    fireEvent.change(await taglineField(), { target: { value: "First line" } });
    await screen.findByText(/^saving/i, {}, slow);
    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    await app.leave();
    await app.reopen(() => endSave("stored"));

    expect((await taglineField()).value).toBe("New line");
    expect(stored(id)).toEqual({ ...before, tagline: "New line" });
    await rename(id);
  });

  it.each([
    ["refused", "Old line"],
    ["answer lost", "New line"],
  ] as const)("opens again with what is stored after a failed save: %s", async (how, line) => {
    const id = `${page.kind}-${how}`;
    const app = openEditor(page, id);

    const endSave = holdSaves();
    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    await app.leave();
    await app.reopen(() => endSave(how));

    expect((await taglineField()).value).toBe(line);
    await rename(id);
  });

  it("says why it stays closed when what is stored can't be read", async () => {
    h.offline = true;
    const app = openEditor(page, `${page.kind}-offline`);
    await screen.findByText(/^We couldn't connect/, {}, slow);

    h.offline = false;
    await app.leave();
    await app.reopen();
    expect((await taglineField()).value).toBe("Old line");

    // A message in a file of its own couldn't be fetched without a signal: it has to come with the form.
    const [formsFile] = page.editor.options.codeSplitGroupings ?? [];
    expect(formsFile).toEqual(["component", "errorComponent", "notFoundComponent"]);
  });

  it("keeps the open form when Back is pressed before another page has loaded", async () => {
    const app = openEditor(page, `${page.kind}-back`);
    fireEvent.change(await taglineField(), { target: { value: "New line" } });
    h.offline = true;
    await app.turnBack();
    expect((await taglineField()).value).toBe("New line");
  });

  it.each([
    ["never arrived here", "missed"],
    ["came without its longer values", "big-photo"],
  ])("keeps a change made on another device that %s", async (_, visit) => {
    const id = `${page.kind}-${visit}`;
    const app = openEditor(page, id);
    await taglineField();
    await app.leave();

    const theirs = {
      tagline: "From the laptop",
      bio: `${details.bio} And a few younger ones, too.`,
    };
    const row = h.store(id, theirs);
    if (visit === "big-photo") {
      // What Supabase sends for a change over 1 MB, which one staff photo can reach.
      const short = Object.entries(row).filter(([, v]) => JSON.stringify(v).length <= 64);
      const errors = ["Error 413: Payload Too Large"];
      act(() => h.live({ eventType: "UPDATE", new: Object.fromEntries(short), errors }));
    }
    await app.reopen();
    expect((await taglineField()).value).toBe("From the laptop");
    await rename(id);
  });
});
