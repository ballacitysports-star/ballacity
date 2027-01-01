// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

/**
 * The gym editor as the app runs it: its real route in a real router, with the app's query cache and the server's own
 * save. Its form sends every detail with each save, so what it starts from decides what is stored.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  /** What the gyms table holds. */
  gyms: {} as Record<string, Record<string, unknown>>,
  /** Who may edit each gym besides its owner. */
  admins: {} as Record<string, string[]>,
  /** The trainers listed below the form. */
  trainers: [] as Record<string, unknown>[],
  /** While set, saves wait for it before they are stored. */
  holdSaves: null as Promise<void> | null,
  /** While set, reads of this table, or of who may edit ("admins"), wait for it before they are answered. */
  holdReads: {} as Record<string, Promise<void> | undefined>,
  /** Reads of these fail. */
  unreadable: null as RegExp | null,
}));

// A server function is its handler here, with the same database behind it.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (data: unknown) => data;
    const fn = {
      middleware: () => fn,
      inputValidator: (check: typeof validate) => ((validate = check), fn),
      handler:
        (run: (call: unknown) => unknown) =>
        async ({ data }: { data?: unknown } = {}) => {
          const sent = validate(structuredClone(data));
          const { supabase } = await import("@/integrations/supabase/client");
          return run({ data: sent, context: { supabase, userId: "u-1" } });
        },
    };
    return fn;
  },
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client", () => {
  const read = async (what: string, find: () => unknown) => {
    await h.holdReads[what];
    if (h.unreadable?.test(what)) {
      return { data: null, error: { message: "TypeError: Failed to fetch" } };
    }
    return { data: structuredClone(find()), error: null };
  };
  const supabase = {
    rpc: (_name: string, { _org, _user }: { _org: string; _user: string }) => ({
      abortSignal: () =>
        read("admins", () => h.gyms[_org]?.owner_id === _user || !!h.admins[_org]?.includes(_user)),
    }),
    from: (table: string) => {
      let columns: string[] = [];
      let id = "";
      let changes: Row | null = null;
      const answer = async () => {
        if (changes) {
          await h.holdSaves;
          if (!h.gyms[id]) return { data: [], error: null };
          Object.assign(h.gyms[id], changes);
          return { data: [{ id }], error: null };
        }
        return read(table, () => {
          if (table !== "trainer_orgs") return h.trainers;
          const row = h.gyms[id];
          return row ? Object.fromEntries(columns.map((c) => [c, row[c]])) : null;
        });
      };
      const query = {
        select: (names: string) => ((columns = names.split(",")), query),
        update: (values: Row) => ((changes = structuredClone(values)), query),
        eq: (_column: string, value: string) => ((id = value), query),
        abortSignal: () => query,
        maybeSingle: answer,
        then: (ok: (value: unknown) => unknown, no: (error: unknown) => unknown) =>
          answer().then(ok, no),
      };
      return query;
    },
  };
  return { supabase };
});
vi.mock("@/lib/trainer-orgs.functions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trainer-orgs.functions")>()),
  listOrgMembers: async () => [],
  setOrgMemberRole: async ({ data }: { data: { orgId: string } }) => {
    h.admins[data.orgId] = [];
    return { ok: true };
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, loading: false }) }));
vi.mock("@/lib/places.functions", () => ({
  autocompletePlaces: async () => ({ suggestions: [] }),
  getPlaceDetails: vi.fn(),
}));
vi.mock("@/components/ImageUploader", () => ({ ImageUploader: () => null }));

import { Route as GymEditor } from "@/routes/orgs.$orgId.edit";

const GYM = "00000000-0000-4000-8000-000000000001";
const OTHER_GYM = "00000000-0000-4000-8000-000000000002";
/** Every detail a gym page can hold, each with a value that is not the column's default. */
const gym = (over: Row = {}): Row => ({
  id: GYM,
  owner_id: "u-1",
  name: "Peachtree Gym",
  handle: "peachtree-gym",
  city: "Atlanta, GA, USA",
  bio: "Two full courts.",
  website: "https://gym.test/",
  booking_url: "https://gym.test/book",
  address: "120 Peachtree St, Atlanta, GA, USA",
  place_id: "place-1",
  geo: { lat: 33.7, lng: -84.4 },
  avatar_url: "https://img.test/logo.png",
  cover_url: "https://img.test/cover.png",
  phone: "555-000-0000",
  email: "desk@gym.test",
  org_type: "business",
  category: "Basketball gym",
  amenities: ["Parking"],
  photos: ["https://img.test/court.png"],
  hours: { "1": { ranges: [{ open: "09:00", close: "21:00" }] } },
  timezone: "America/New_York",
  ...over,
});

const slow = { timeout: 5000 };
// One test can need several of those.
vi.setConfig({ testTimeout: 25_000 });
const phone = () => screen.findByLabelText<HTMLInputElement>(/^phone/i, {}, slow);
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const stored = (id = GYM) => h.gyms[id];
const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const tryAgain = () => fireEvent.click(screen.getByRole("button", { name: "Try again" }));

/** What the gym's own page shows: each part as it was stored when its read was sent. */
function GymPage() {
  const read = (part: string, column: string) => ({
    queryKey: [part, GYM],
    queryFn: async () => {
      const found = String(stored()[column]);
      await h.holdReads[part];
      return found;
    },
  });
  const org = useQuery(read("trainer-org", "name"));
  const contact = useQuery(read("trainer-org-contact", "phone"));
  return <p>{`Own page: ${org.data}, ${contact.data}`}</p>;
}
const ownPage = (text: string | RegExp) => screen.findByText(text, {}, slow);

function open() {
  const client = new QueryClient();
  const root = createRootRoute();
  const path = "/orgs/$orgId/edit";
  const editor = GymEditor.update({ id: path, path, getParentRoute: () => root } as never);
  const own = createRoute({
    getParentRoute: () => root,
    path: "/orgs/$orgId",
    component: GymPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([editor as never, own]),
    history: createMemoryHistory({ initialEntries: [`/orgs/${GYM}/edit`] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  const go = (to: string) => act(() => router.navigate({ href: to }));
  return {
    client,
    go,
    leave: async () => {
      await go(`/orgs/${GYM}`);
      await ownPage(/^Own page/);
    },
    reopen: () => go(`/orgs/${GYM}/edit`),
  };
}
let release = () => {};
/** Holds saves back until `release` is called. */
function holdSaves() {
  h.holdSaves = new Promise((resolve) => (release = resolve));
}

beforeEach(() => {
  h.gyms = {
    [GYM]: gym(),
    [OTHER_GYM]: gym({ id: OTHER_GYM, name: "Midtown Gym", phone: "555-222-2222" }),
  };
  Object.assign(h, { admins: {}, trainers: [], holdSaves: null, holdReads: {}, unreadable: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  release();
  onlineManager.setOnline(true);
});

describe("the gym editor", () => {
  it("shows what was typed right before it was left, and keeps it", async () => {
    const page = open();
    holdSaves();
    type(await phone(), "555-111-1111");
    await page.leave();
    await page.reopen();
    // The change is not stored yet.
    await pause(100);
    expect(screen.queryByLabelText(/^phone/i)).toBeNull();
    release();

    expect(await phone()).toHaveProperty("value", "555-111-1111");
    type(screen.getByDisplayValue("Two full courts."), "Three full courts.");
    await waitFor(() => expect(stored().bio).toBe("Three full courts."), slow);
    expect(stored().phone).toBe("555-111-1111");
  });

  it("shows what was changed elsewhere since it was open last, and keeps it", async () => {
    const page = open();
    await phone();
    await page.leave();
    Object.assign(stored(), { phone: "555-333-3333", amenities: ["Parking", "Showers"] });
    await page.reopen();

    expect(await phone()).toHaveProperty("value", "555-333-3333");
    type(screen.getByDisplayValue("Two full courts."), "Three full courts.");
    await waitFor(() => expect(stored().bio).toBe("Three full courts."), slow);
    expect(stored()).toEqual(
      gym({ bio: "Three full courts.", phone: "555-333-3333", amenities: ["Parking", "Showers"] }),
    );
  });

  it("has the gym's own page show a change once it is stored", async () => {
    const page = open();
    holdSaves();
    type(await phone(), "555-111-1111");
    type(screen.getByDisplayValue("Peachtree Gym"), "Eastside Gym");
    await page.leave();
    await ownPage("Own page: Peachtree Gym, 555-000-0000");
    release();
    await ownPage("Own page: Eastside Gym, 555-111-1111");
  });

  it("has the gym's own page show a change also when that was still loading", async () => {
    const page = open();
    holdSaves();
    type(await phone(), "555-111-1111");
    type(screen.getByDisplayValue("Peachtree Gym"), "Eastside Gym");
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    h.holdReads = { "trainer-org": held, "trainer-org-contact": held };
    await page.leave();
    h.holdReads = {};
    release();
    await ownPage("Own page: Eastside Gym, 555-111-1111");
    answer();
    await pause(50);
    await ownPage("Own page: Eastside Gym, 555-111-1111");
  });

  it("says when the last change is still being saved, and opens once it is", async () => {
    const page = open();
    holdSaves();
    type(await phone(), "555-111-1111");
    await page.leave();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await page.reopen();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByText(/^Your last change is still being saved/)).toBeTruthy();
    vi.useRealTimers();

    release();
    tryAgain();
    expect(await phone()).toHaveProperty("value", "555-111-1111");
  });

  it("says when there is no answer, and opens once there is", async () => {
    h.holdReads = { trainer_orgs: new Promise(() => {}) };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByText("Couldn't open this gym for editing")).toBeTruthy();
    vi.useRealTimers();

    h.holdReads = {};
    tryAgain();
    expect(await phone()).toHaveProperty("value", "555-000-0000");
  });

  it("says when the gym is gone", async () => {
    h.gyms = {};
    open();
    expect(await screen.findByText("Gym not found", {}, slow)).toBeTruthy();
  });

  it("says when the gym was removed while it was open", async () => {
    const page = open();
    const field = await phone();
    delete h.gyms[GYM];
    type(field, "555-111-1111");
    expect(await screen.findByText(/We couldn't find this listing/, {}, slow)).toBeTruthy();
    void page.client.invalidateQueries();
    expect(await screen.findByText("Gym not found", {}, slow)).toBeTruthy();
  });

  it("keeps what is being typed when the app loads its data again without a signal", async () => {
    const page = open();
    type(await phone(), "555-111-1111");
    h.unreadable = /./;
    void page.client.invalidateQueries();
    const read = () => page.client.getQueryState(["org-edit", GYM, "u-1"])?.status;
    await waitFor(() => expect(read()).toBe("error"), slow);
    await pause(50);
    expect(screen.getByLabelText(/^phone/i)).toHaveProperty("value", "555-111-1111");
    await waitFor(() => expect(stored().phone).toBe("555-111-1111"), slow);
  });

  it("starts over for another gym, and saves what was typed to the first", async () => {
    const page = open();
    type(await phone(), "555-111-1111");
    await page.go(`/orgs/${OTHER_GYM}/edit`);
    expect(await screen.findByDisplayValue("Midtown Gym", {}, slow)).toBeTruthy();
    expect(await phone()).toHaveProperty("value", "555-222-2222");
    await waitFor(() => expect(stored().phone).toBe("555-111-1111"), slow);

    type(await phone(), "555-444-4444");
    await waitFor(() => expect(stored(OTHER_GYM).phone).toBe("555-444-4444"), slow);
    expect(stored(OTHER_GYM)).toEqual(
      gym({ id: OTHER_GYM, name: "Midtown Gym", phone: "555-444-4444" }),
    );
    expect(stored()).toEqual(gym({ phone: "555-111-1111" }));
  });

  it("opens for an admin who is not the owner", async () => {
    h.gyms[GYM].owner_id = "u-2";
    h.admins[GYM] = ["u-1"];
    open();
    expect(await phone()).toHaveProperty("value", "555-000-0000");
  });

  it("refuses an admin who gave up that role here", async () => {
    h.gyms[GYM].owner_id = "u-2";
    h.admins[GYM] = ["u-1"];
    h.trainers = [{ id: "m-1", trainer_id: "t-1", user_id: "u-1", role: "admin", teams: null }];
    open();
    fireEvent.change(await screen.findByDisplayValue("admin", {}, slow), {
      target: { value: "member" },
    });
    expect(await screen.findByText("Only owners and admins can edit this gym.")).toBeTruthy();
  });

  it("is only for the owner and admins, and says so once it knows", async () => {
    h.gyms[GYM].owner_id = "u-2";
    let answer = () => {};
    h.holdReads = { admins: new Promise((resolve) => (answer = resolve)) };
    open();
    await pause(100);
    expect(screen.getByText("Loading…")).toBeTruthy();
    answer();
    expect(await screen.findByText("Only owners and admins can edit this gym.")).toBeTruthy();
    expect(screen.queryByLabelText(/^phone/i)).toBeNull();
  });

  it.each([
    ["the gym", /trainer_orgs/],
    ["who may edit it", /admins/],
  ])("says when %s can't be read, and opens once it can", async (_what, unreadable) => {
    h.unreadable = unreadable;
    open();
    expect(await screen.findByText("Couldn't open this gym for editing", {}, slow)).toBeTruthy();
    h.unreadable = null;
    tryAgain();
    expect(await phone()).toHaveProperty("value", "555-000-0000");
  });

  it("says at once when there is no connection, and opens by itself when there is one", async () => {
    const page = open();
    await phone();
    await page.leave();
    onlineManager.setOnline(false);
    await page.reopen();
    expect(await screen.findByText("Couldn't open this gym for editing")).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    expect(await phone()).toHaveProperty("value", "555-000-0000");
  });
});
