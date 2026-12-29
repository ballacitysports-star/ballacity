// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The "Host a game" route with the real hosted-games store, over a table with a primary key. After an unclear outcome
 * the same game is never in the table twice, also after a reload, and a changed game is only sent once the host knows
 * whether the first one is live. "Reload" here is an unmount and a new mount: what the form held in memory is gone, what
 * is on the device stays.
 */

type Row = Record<string, unknown> & { id: string; host_id: string; date: string };
type Answer = { data?: unknown; error: unknown; status?: number };

const h = vi.hoisted(() => ({
  userId: "host-1",
  nav: vi.fn(),
  rows: new Map<string, Record<string, unknown>>(),
  /** What was sent, and what the device held at that moment. */
  inserts: [] as { row: Record<string, unknown>; storage: string }[],
  reads: [] as string[],
  /** One entry per coming insert; without one the insert is answered. */
  next: [] as ((row: Record<string, unknown>) => Promise<unknown>)[],
  readFails: false,
  /** What the look-up of a game, the profile read, the address look-up and the repeat step wait for. */
  lookUp: null as Promise<unknown> | null,
  profile: null as Promise<unknown> | null,
  address: null as Promise<unknown> | null,
  repeat: null as Promise<unknown> | null,
}));

const land = (row: Record<string, unknown>): Answer => {
  if (h.rows.has(row.id as string)) {
    return {
      error: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "hosted_games_pkey"',
      },
      status: 409,
    };
  }
  h.rows.set(row.id as string, { hidden_at: null, ...row });
  return { error: null, status: 201 };
};
const LOST: Answer = { error: { message: "TypeError: Failed to fetch", code: "" }, status: 0 };
const lost = async () => LOST;
const landedButLost = async (row: Record<string, unknown>) => {
  land(row);
  return LOST;
};
const never = () => new Promise<never>(() => {});
const refused = async () => ({
  error: { code: "22023", hint: "HOST_GAME_LIMIT", message: "You can have up to 50 games." },
  status: 400,
});

vi.mock("@/integrations/supabase/client", () => {
  const channel = { on: () => channel, subscribe: () => channel };
  const from = (table: string) => {
    let id = "";
    const query = {
      select: () => query,
      is: () => query,
      eq: (_column: string, value: string) => {
        id = value;
        return query;
      },
      order: () => new Promise(() => {}),
      maybeSingle: async () => {
        if (table === "profiles") return (await h.profile) ?? { data: null, error: null };
        h.reads.push(id);
        await h.lookUp;
        return h.readFails
          ? { data: null, error: { message: "Failed to fetch" } }
          : { data: h.rows.get(id) ?? null, error: null };
      },
      insert: (row: Record<string, unknown>) => {
        h.inserts.push({ row, storage: JSON.stringify({ ...window.localStorage }) });
        const answer = (h.next.shift() ?? (async (r) => land(r)))(row);
        return { abortSignal: () => answer };
      },
    };
    return query;
  };
  return {
    supabase: {
      from,
      rpc: async () => (await h.repeat) ?? { data: null, error: null },
      channel: () => channel,
      removeChannel: () => undefined,
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: null }, error: null }),
      },
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({}) }),
  Link: (p: { to: string; params?: { gameId?: string }; children?: ReactNode }) => (
    <a href={p.to.replace("$gameId", p.params?.gameId ?? "")}>{p.children}</a>
  ),
  useNavigate: () => h.nav,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/components/public/PreviewGate", () => ({
  PreviewGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/hooks/use-auth", async () => {
  const { useMemo } = await import("react");
  return {
    useAuth: () => ({
      user: useMemo(() => ({ id: h.userId, email: "host@example.com" }), [h.userId]),
      loading: false,
    }),
  };
});
vi.mock("@/lib/user-prefs-store", () => ({
  useMyProfile: () => ({
    name: "Sam Host",
    username: "sam",
    avatar: "SH",
    city: "Austin",
    stats: { sportsmanship: 5 },
  }),
}));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({
    can: () => ({ allowed: true }),
    status: { cohort: "adult" },
    isLoading: false,
  }),
}));
vi.mock("@/lib/account-profiles", () => ({ useMyProfiles: () => ({ active: null }) }));
vi.mock("@/lib/default-sports", () => ({
  useDefaultSports: () => ({ sports: [], loaded: true }),
}));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => ({ loading: false, hasOpenAvailability: true }),
}));
vi.mock("@/components/availability/AvailabilityPromptDialog", () => ({
  AvailabilityPromptBanner: () => null,
}));
vi.mock("@/components/layout/BackButton", () => ({ BackButton: () => null }));
vi.mock("@/components/ImageUploader", () => ({ ImageUploader: () => null }));
vi.mock("@/components/LocationAutocomplete", () => ({
  LocationAutocomplete: (p: {
    ariaLabel: string;
    value: string;
    onChange: (v: string) => void;
  }) => (
    <input aria-label={p.ariaLabel} value={p.value} onChange={(e) => p.onChange(e.target.value)} />
  ),
}));
vi.mock("@/lib/teams.functions", () => ({ listMyTeams: async () => [] }));
vi.mock("@/lib/trainer-orgs.functions", () => ({
  getOrgEventContext: async () => ({ org: null, official: false }),
  listMyManagedOrgs: async () => [],
}));
vi.mock("@/lib/geocode.functions", () => ({
  geocodeAddress: async () => (await h.address) ?? { lat: 30.27, lng: -97.74 },
}));
vi.mock("@/lib/safety-acks", () => ({ recordSafetyAck: async () => {} }));
const saveSettings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/payments", () => ({
  saveGamePaymentSettingsIfUnchanged: () => saveSettings(),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: () => {}, trackTaskError: () => {} }));
vi.mock("@/lib/nav-analytics", () => ({ trackOpenCreate: () => {} }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { Route } from "@/routes/_tabs.create";
import { formatShortDate } from "@/lib/game-schedule";
import { NEW_GAME_LOOKUP_DEADLINE_MS, NEW_GAME_WRITE_DEADLINE_MS } from "@/lib/game-publish";
import { toast } from "sonner";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

// Each test draws the whole form several times, which takes long on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const TRIES_KEY = "ballacity.publish_tries.v1:host-1";
const DRAFT_KEY = "ballacity.create_draft.v1:host-1";
const UNCONFIRMED =
  "We couldn't confirm that your game was published. Check your connection and try again. It won't be published twice.";
const EARLIER =
  "This game was already published on an earlier try, so changes you made since may be missing. Please check its details.";

const sent = () => h.inserts.map((i) => i.row as Row);
const sentIds = () => new Set(sent().map((r) => r.id));
const savedTries = () => JSON.parse(localStorage.getItem(TRIES_KEY) ?? "[]") as { id: string }[];
const venueBox = () => screen.getByLabelText("Venue");
// Under "More options", which may be closed.
const titleBox = () => screen.getByLabelText("Game title");
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const publishStep = () => screen.queryByRole("dialog", { name: /publish this game\?/i });
const publishButton = () =>
  screen.getByRole("button", { name: /^(publish game|acknowledge to publish)$/i });

async function openForm() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>
  );
  const { rerender } = render(page());
  await screen.findByRole("button", { name: /^review and publish$/i });
  return { redraw: () => rerender(page()) };
}

async function openStep() {
  fireEvent.click(screen.getByRole("button", { name: /^review and publish$/i }));
  await waitFor(() => expect(publishStep()).not.toBeNull());
  fireEvent.click(screen.getByRole("checkbox"));
}

/** From the form: open the Publish step, press Publish, and wait until the button is free again. */
async function publish() {
  await openStep();
  fireEvent.click(publishButton());
  await waitFor(() => expect((publishButton() as HTMLButtonElement).disabled).toBe(false));
}

async function backToEdit() {
  fireEvent.click(screen.getByRole("button", { name: /^back to edit$/i }));
  await waitFor(() => expect(publishStep()).toBeNull());
}

/** Open the form and publish with an outcome the app can't tell. */
async function unclearPublish(title = "") {
  await openForm();
  if (title) type(titleBox(), title);
  type(venueBox(), "Rucker Park, 155th St");
  await publish();
  expect(toast.error).toHaveBeenLastCalledWith(UNCONFIRMED);
}

/** A week later than the form's own day, 10 May. */
function pickAnotherDay() {
  fireEvent.click(screen.getByRole("button", { name: "Open calendar" }));
  fireEvent.click(screen.getByRole("button", { name: "2030-05-17" }));
}

const dayButton = (day: number) =>
  screen.getByLabelText(formatShortDate(`2030-06-${String(day).padStart(2, "0")}`));
/** "Multiple days", with these days of June picked. */
function pickDays(...days: number[]) {
  fireEvent.click(screen.getByRole("button", { name: "Multiple days" }));
  fireEvent.click(screen.getByRole("button", { name: "Next month" }));
  days.forEach((d) => fireEvent.click(dayButton(d)));
}
/** The days of the month of the games in the table, in the order they landed. */
const liveDays = () => [...h.rows.values()].map((r) => new Date(r.date as string).getDate());

/** What the Publish step says about games already published. */
const stepNotice = () =>
  publishStep()?.querySelector('[role="alert"]')?.textContent?.replace(/\s+/g, " ") ?? null;
const notFailed = () => {
  expect(toast.error).not.toHaveBeenCalled();
  expect(toast.warning).not.toHaveBeenCalled();
};

/** A game whose insert landed and whose answer was lost, and the look-up after it too. */
async function landedUnseen(title = "") {
  h.next.push(landedButLost);
  h.readFails = true;
  await unclearPublish(title);
  if (title) await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain(title));
  h.readFails = false;
  vi.mocked(toast.error).mockClear();
}
/** The page goes, and with it the deadlines of a press still running. */
function leavePage() {
  cleanup();
  const { calls, results } = vi.mocked(setTimeout).mock;
  calls.forEach(([, ms], i) => {
    if (ms === NEW_GAME_WRITE_DEADLINE_MS) clearTimeout(results[i]!.value);
  });
}
const gate = () => {
  let open = (_?: unknown) => {};
  const closed = new Promise<unknown>((resolve) => (open = resolve));
  return { closed, open: () => act(async () => open()) };
};

beforeEach(() => {
  // The clock is fixed and runs on: an edit of the time never crosses midnight.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2030, 4, 10, 10, 0) });
  localStorage.clear();
  h.userId = "host-1";
  h.rows.clear();
  h.inserts.length = 0;
  h.reads.length = 0;
  h.next.length = 0;
  h.readFails = false;
  h.lookUp = h.profile = h.address = h.repeat = null;
  vi.spyOn(globalThis, "setTimeout");
  saveSettings.mockImplementation(async () => ({ kind: "written", row: {} }));
});
afterEach(() => {
  vi.useRealTimers();
  leavePage();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("Host a game: an unclear outcome, then an edit", () => {
  const EDITS: [string, () => void][] = [
    ["venue", () => type(venueBox(), "Rucker Park, 280 W 155th St, New York")],
    ["sport", () => fireEvent.click(screen.getByRole("button", { name: "Soccer" }))],
    ["time", () => type(screen.getByLabelText("Start time"), "17:00")],
    ["day", () => pickAnotherDay()],
    [
      "day, venue and sport",
      () => {
        pickAnotherDay();
        type(venueBox(), "Dyckman Park");
        fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
      },
    ],
  ];

  it.each(EDITS)(
    "the %s: the first one isn't there, so only the new one is made",
    async (_, edit) => {
      h.next.push(lost);
      await unclearPublish();
      h.reads.length = 0;
      await backToEdit();
      edit();
      await publish();
      const [first, second] = sent();
      expect(h.reads).toEqual([first!.id]);
      expect(second!.id).not.toBe(first!.id);
      expect([...h.rows.values()]).toEqual([expect.objectContaining(second!)]);
      expect(toast.success).toHaveBeenCalledWith("Game published");
      expect(toast.warning).not.toHaveBeenCalled();
      expect(savedTries()).toEqual([]);
    },
  );

  it.each(EDITS)(
    "the %s, when the first had landed: says so first, then makes it",
    async (_, edit) => {
      await landedUnseen();
      await backToEdit();
      edit();
      await publish();
      const { id } = sent()[0]!;
      expect(sent()).toHaveLength(1);
      expect(stepNotice()).toMatch(
        /^Your game “.+” on Fri, May 10 was already published\. Open the game/,
      );
      expect(stepNotice()).toContain(
        "Publish makes another game only if its time, sport or venue is different.",
      );
      expect(publishStep()!.querySelector('[role="alert"] a')!.getAttribute("href")).toBe(
        `/games/${id}`,
      );
      notFailed();
      expect(toast.success).not.toHaveBeenCalled();
      expect(h.nav).not.toHaveBeenCalled();
      expect(savedTries()).toMatchObject([{ id }]);

      fireEvent.click(publishButton());
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
      expect(h.rows.size).toBe(2);
      expect(h.nav).toHaveBeenCalledWith(
        expect.objectContaining({ params: { gameId: sent()[1]!.id } }),
      );
      await waitFor(() => expect(savedTries()).toEqual([]));
    },
  );

  it("the first one can't be told: nothing is sent, and the button is free again", async () => {
    await landedUnseen();
    h.readFails = true;
    await backToEdit();
    pickAnotherDay();
    await publish();
    expect(sent()).toHaveLength(1);
    expect(toast.error).toHaveBeenLastCalledWith(UNCONFIRMED);
    expect(savedTries()).toMatchObject([{ id: sent()[0]!.id }]);
  });

  it.each([
    ["is someone else's", { host_id: "host-2" }],
    ["was cancelled", { cancelled_at: "2030-05-10T15:00:00Z" }],
  ])("the game under the first id %s: not named, and the new one is made", async (_, over) => {
    await landedUnseen();
    const { id } = sent()[0]!;
    h.rows.set(id, { ...h.rows.get(id), ...over });
    await backToEdit();
    pickAnotherDay();
    await publish();
    expect(stepNotice()).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(savedTries()).toEqual([]);
  });

  it("a really different game is not swallowed, and stays on the form and the device until it is sent", async () => {
    await landedUnseen("Friday run");
    await backToEdit();
    type(titleBox(), "Sunday soccer");
    type(venueBox(), "Dyckman Park");
    pickAnotherDay();
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain("Sunday soccer"));
    await publish();
    expect(stepNotice()).toContain("Your game “Friday run” on Fri, May 10 was already published.");
    expect(localStorage.getItem(DRAFT_KEY)).toContain("Sunday soccer");
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect([...h.rows.values()].map((g) => g.title)).toEqual(["Friday run", "Sunday soccer"]);
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it("another title only: the same game, opened with a word about the change", async () => {
    await landedUnseen();
    await backToEdit();
    type(titleBox(), "Friday run");
    await publish();
    expect(h.rows.size).toBe(1);
    expect(toast.warning).toHaveBeenCalledWith(EARLIER);
    expect(toast.success).not.toHaveBeenCalled();
    expect(h.nav).toHaveBeenCalledWith(
      expect.objectContaining({ params: { gameId: sent()[0]!.id } }),
    );
  });

  it("the first id holds another game by now: this one is made under its own", async () => {
    h.next.push(lost);
    await unclearPublish();
    const first = sent()[0]!;
    land({ ...first, sport: "Soccer", location: "Dyckman Park", title: "Pickup Soccer" });
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect([...h.rows.values()].map((g) => g.sport)).toEqual(["Soccer", first.sport]);
    expect(h.nav).toHaveBeenCalledWith(
      expect.objectContaining({ params: { gameId: sent().at(-1)!.id } }),
    );
  });

  it("a refused press wrote nothing, so an edited one that lands has nothing missing", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    h.next.push(refused);
    await publish();
    expect(savedTries()).toEqual([]);
    await backToEdit();
    type(titleBox(), "Friday run");
    h.next.push(landedButLost);
    await publish();
    expect(h.rows.size).toBe(1);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Game published");
  });

  it("a refusal after an unclear try keeps its id, and finds the game when it had landed", async () => {
    h.next.push(lost);
    await unclearPublish();
    h.next.push(refused);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(toast.error).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Couldn't publish your game\./),
    );
    await waitFor(() => expect((publishButton() as HTMLButtonElement).disabled).toBe(false));
    // The first try lands after all, and the limit refuses the next one before its id is looked at.
    land(sent()[0]!);
    h.next.push(refused);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect(sentIds().size).toBe(1);
    expect(h.rows.size).toBe(1);
  });
});

describe("Host a game: several days and an unclear outcome", () => {
  async function openWithDays(...days: number[]) {
    await openForm();
    type(titleBox(), "Friday run");
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(...days);
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain("Friday run"));
  }

  it("a day added before the unclear one, then that one moved: each day once, as one series", async () => {
    await openWithDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    expect(toast.error).toHaveBeenLastCalledWith(
      "1 of 2 games were published, but we couldn't confirm the next one. Check your connection and try again. No game will be published twice.",
    );
    const unclear = sent()[1]!;

    await backToEdit();
    fireEvent.click(dayButton(5));
    h.next.push(async (r) => land(r), lost);
    await publish();
    const [, , added, again] = sent();
    expect(added!.id).not.toBe(unclear.id);
    expect(again).toMatchObject({ id: unclear.id, date: unclear.date });

    await backToEdit();
    fireEvent.click(dayButton(12));
    fireEvent.click(dayButton(20));
    await publish();
    expect(sent()).toHaveLength(5);
    expect(liveDays()).toEqual([10, 5, 20]);
    expect(new Set(sent().map((g) => g.series_id)).size).toBe(1);
    expect(sent()[0]!.series_id).toBeTruthy();
    // The series opens on the first one published.
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(h.nav).toHaveBeenCalledTimes(1);
    expect(h.nav).toHaveBeenCalledWith(
      expect.objectContaining({ params: { gameId: sent()[0]!.id } }),
    );
  });

  it("the unclear day had landed and is taken off: says so, and no other day goes missing", async () => {
    await openWithDays(10, 12, 14);
    h.next.push(landedButLost);
    h.readFails = true;
    await publish();
    h.readFails = false;
    await backToEdit();
    fireEvent.click(dayButton(10));
    await publish();
    expect(stepNotice()).toContain("on Mon, Jun 10 was already published.");
    expect(liveDays()).toEqual([10]);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Created 2 games"));
    expect(liveDays()).toEqual([10, 12, 14]);
  });

  /** The first day lands, the second doesn't answer, and the page goes. */
  async function reloadMidway() {
    await openWithDays(10, 12);
    h.next.push(async (r) => land(r), never);
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.inserts).toHaveLength(2));
    leavePage();
  }

  it("the page goes when the first is live: named on the next visit, and the same days make no copy", async () => {
    await reloadMidway();
    await openForm();
    await screen.findByText(/Your game “Friday run” on Mon, Jun 10 was already published\./);
    expect(screen.queryByText(/Jun 12/)).toBeNull();
    expect(screen.getByText(/We kept what you filled in\./)).toBeTruthy();
    expect(savedTries()).toHaveLength(2);
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    await publish();
    expect(liveDays()).toEqual([10, 12]);
    expect(sentIds().size).toBe(2);
    expect(toast.success).toHaveBeenCalledWith("Created 2 games");
    expect(savedTries()).toEqual([]);
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it("the missing day, published after the page went, joins the series of the day found published", async () => {
    await reloadMidway();
    await openForm();
    await screen.findByText(/on Mon, Jun 10 was already published\./);
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(12);
    await publish();
    expect(liveDays()).toEqual([10, 12]);
    const [first, second] = [...h.rows.values()];
    expect(first!.series_id).toBeTruthy();
    expect(second!.series_id).toBe(first!.series_id);
    // The series opens on its first day.
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(h.nav).toHaveBeenCalledWith(expect.objectContaining({ params: { gameId: first!.id } }));
  });

  it("the same days again with the look-up on opening still out: the series of the day the press finds", async () => {
    await reloadMidway();
    h.lookUp = new Promise(() => {});
    await openForm();
    h.lookUp = null;
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    await publish();
    expect(liveDays()).toEqual([10, 12]);
    const [first, second] = [...h.rows.values()];
    expect(first!.series_id).toBeTruthy();
    expect(second!.series_id).toBe(first!.series_id);
  });

  it("another event on the same form starts its own series, and opens its own first day", async () => {
    await openWithDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    await backToEdit();
    fireEvent.click(dayButton(12));
    fireEvent.click(dayButton(20));
    fireEvent.click(dayButton(21));
    type(venueBox(), "Dyckman Park");
    await publish();
    expect(liveDays()).toEqual([10, 20, 21]);
    const [first, , third, fourth] = sent();
    expect(third!.series_id).toBeTruthy();
    expect(fourth!.series_id).toBe(third!.series_id);
    expect(third!.series_id).not.toBe(first!.series_id);
    expect(toast.success).toHaveBeenCalledWith("Created 2 games");
    expect(h.nav).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { gameId: third!.id } }),
    );
  });

  it("the same, with the look-up on opening still out: a changed day waits for its own look-up", async () => {
    await reloadMidway();
    h.lookUp = new Promise(() => {});
    await openForm();
    h.lookUp = null;
    type(venueBox(), "Dyckman Park");
    pickDays(10, 12);
    await publish();
    expect(sent()).toHaveLength(2);
    expect(stepNotice()).toContain("on Mon, Jun 10 was already published.");
  });

  it("after an unclear second day: the live one is named on every visit until the form is finished", async () => {
    await openWithDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    for (let visit = 0; visit < 2; visit++) {
      cleanup();
      await openForm();
      await screen.findByText(/on Mon, Jun 10 was already published\./);
      expect(savedTries()).toHaveLength(2);
    }
  });

  it("no draft, and the page goes twice after an unclear second day: the same days make no copy", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    cleanup();
    await openForm();
    await screen.findByText(/on Mon, Jun 10 was already published\./);
    expect(savedTries()).toHaveLength(2);

    cleanup();
    h.reads.length = 0;
    await openForm();
    await waitFor(() => expect(h.reads).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    // Told once, on the visit before.
    expect(screen.queryByText(/already published/)).toBeNull();
    expect(savedTries()).toHaveLength(2);
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    await publish();
    expect(liveDays()).toEqual([10, 12]);
    expect(sentIds().size).toBe(2);
    expect(toast.success).toHaveBeenCalledWith("Created 2 games");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(savedTries()).toEqual([]);
  });

  it("Start over ends the series: the days published after it start their own", async () => {
    await openForm();
    type(titleBox(), "Friday run");
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain("Friday run"));
    cleanup();
    // The draft is back, and with it the Start over button.
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    await backToEdit();
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    fireEvent.click(dayButton(12));
    fireEvent.click(dayButton(20));
    fireEvent.click(dayButton(21));
    await publish();
    expect(liveDays()).toEqual([10, 20, 21]);
    const [first, , third, fourth] = sent();
    expect(third!.series_id).toBeTruthy();
    expect(fourth!.series_id).toBe(third!.series_id);
    expect(third!.series_id).not.toBe(first!.series_id);
  });

  it("the host goes Back during the press and opens the form again: a day sent since makes no copy", async () => {
    await openWithDays(10, 12);
    const first = gate();
    h.next.push(
      async (r) => {
        await first.closed;
        return land(r);
      },
      async (r) => {
        h.readFails = true;
        return landedButLost(r);
      },
    );
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.inserts).toHaveLength(1));
    cleanup();
    await openForm();
    await first.open();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(liveDays()).toEqual([10, 12]);
    h.readFails = false;
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    await publish();
    expect(liveDays()).toEqual([10, 12]);
  });

  it("the host goes Back during the first of two days and publishes the same days again: each day once", async () => {
    await openWithDays(10, 12);
    const first = gate();
    h.next.push(async (r) => {
      await first.closed;
      return land(r);
    });
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.inserts).toHaveLength(1));
    // Both ids were on the device before the first day was sent.
    const kept = JSON.parse(h.inserts[0]!.storage) as Record<string, string>;
    expect(JSON.parse(kept[TRIES_KEY]!)).toHaveLength(2);
    cleanup();
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    await publish();
    expect(toast.success).toHaveBeenCalledWith("Created 2 games");
    // The first press goes on, and finds both days published.
    await first.open();
    await waitFor(() => expect(h.inserts).toHaveLength(4));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(liveDays()).toEqual([10, 12]);
    expect(sentIds().size).toBe(2);
    notFailed();
  });

  it("one day live with other details, then a refusal: opens the one to check", async () => {
    await openWithDays(10, 12, 14);
    h.next.push(
      async (r) => land(r),
      async (r) => {
        h.readFails = true;
        return landedButLost(r);
      },
    );
    await publish();
    h.readFails = false;
    await backToEdit();
    type(titleBox(), "Monday run");
    h.next.push(async (r) => land(r), refused);
    await publish();
    expect(toast.warning).toHaveBeenCalledWith(
      "One of these games was already published on an earlier try, so changes you made since may be missing. Please check its details.",
    );
    expect(toast.error).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Only 1 of 2 games were published\./),
    );
    expect(h.nav).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { gameId: sent()[1]!.id } }),
    );
    // The form isn't finished, so its ids stay.
    expect(savedTries()).toHaveLength(2);
  });
});

describe("Host a game: tries kept on the device", () => {
  it("the page goes while an insert is out: its id was saved before, and the same game uses it", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    h.next.push(never);
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.inserts).toHaveLength(1));
    const { id } = sent()[0]!;
    expect(h.inserts[0]!.storage).toContain(TRIES_KEY);
    expect(h.inserts[0]!.storage).toContain(id);
    leavePage();

    await openForm();
    await waitFor(() => expect(h.reads).toEqual([id]));
    await act(async () => {});
    // The card this browser holds for the insert still out doesn't pass for a published game.
    expect(screen.queryByText(/already published/)).toBeNull();
    expect(savedTries()).toMatchObject([{ id }]);
    // It lands now, after the look-up.
    land(sent()[0]!);
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(sentIds().size).toBe(1);
    expect(h.rows.size).toBe(1);
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(savedTries()).toEqual([]);
  });

  it("the host goes Back while the address is looked up and publishes the same game again: made once", async () => {
    const address = gate();
    h.address = address.closed;
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    fireEvent.click(publishButton());
    // Its id is on the device before anything is sent.
    await waitFor(() => expect(savedTries()).toHaveLength(1));
    expect(h.inserts).toHaveLength(0);
    cleanup();
    h.address = null;
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(h.rows.size).toBe(1);
    // The first press goes on, and finds the game published.
    await address.open();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(h.inserts).toHaveLength(2);
    expect(sentIds().size).toBe(1);
    expect(h.rows.size).toBe(1);
    notFailed();
  });

  it("the same while an earlier try is looked up: the second press takes the id the first one saved", async () => {
    h.next.push(lost);
    await unclearPublish();
    vi.mocked(toast.error).mockClear();
    await backToEdit();
    type(venueBox(), "Dyckman Park");
    const lookUp = gate();
    h.lookUp = lookUp.closed;
    h.reads.length = 0;
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.reads).toHaveLength(1));
    cleanup();
    await openForm();
    type(venueBox(), "Dyckman Park");
    await openStep();
    fireEvent.click(publishButton());
    // The look-up when the form opens, and the one of this press.
    await waitFor(() => expect(h.reads).toHaveLength(3));
    await lookUp.open();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(sentIds().size).toBe(2);
    expect([...h.rows.values()].map((r) => r.location)).toEqual(["Dyckman Park"]);
    notFailed();
  });

  it("a try another tab saved after this form opened is looked up before this press sends", async () => {
    await landedUnseen("Friday run");
    const fromTheOtherTab = localStorage.getItem(TRIES_KEY)!;
    cleanup();
    localStorage.removeItem(TRIES_KEY);
    localStorage.removeItem(DRAFT_KEY);
    await openForm();
    // Only now does the other tab save its try: this form read the device before.
    localStorage.setItem(TRIES_KEY, fromTheOtherTab);
    type(titleBox(), "Sunday soccer");
    type(venueBox(), "Dyckman Park");
    pickAnotherDay();
    fireEvent.click(screen.getByRole("button", { name: "Soccer" }));
    await publish();
    expect(stepNotice()).toContain("Your game “Friday run” on Fri, May 10 was already published.");
    expect(sent()).toHaveLength(1);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect([...h.rows.values()].map((g) => g.title)).toEqual(["Friday run", "Sunday soccer"]);
  });

  it("never landed, and the next try's answer and look-up are lost too: not called published", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    h.next.push(never);
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.inserts).toHaveLength(1));
    leavePage();
    h.readFails = true;
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    h.next.push(lost);
    await publish();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenLastCalledWith(UNCONFIRMED);
    expect(sentIds().size).toBe(1);
    expect(savedTries()).toHaveLength(1);
  });

  it("found when the form opens: a notice, on every visit while the draft is there", async () => {
    await landedUnseen("Friday run");
    const { id } = sent()[0]!;
    for (let visit = 0; visit < 2; visit++) {
      cleanup();
      await openForm();
      const notice = await screen.findByText(
        /Your game “Friday run” on Fri, May 10 was already published\./,
      );
      expect(notice.querySelector("a")!.getAttribute("href")).toBe(`/games/${id}`);
      expect(
        screen.getByText(
          "Approval, fee and repeat settings may not be saved. Check them on the game page.",
        ),
      ).toBeTruthy();
      expect(screen.getByText(/We kept what you filled in\./)).toBeTruthy();
      // Longer than the wait before a draft is saved.
      await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
      expect(localStorage.getItem(DRAFT_KEY)).toContain("Friday run");
      expect(savedTries()).toMatchObject([{ id }]);
    }
    expect((titleBox() as HTMLInputElement).value).toBe("Friday run");
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect((titleBox() as HTMLInputElement).value).toBe("");
    expect(screen.queryByText(/already published/)).toBeNull();
    expect(screen.queryByText(/We kept/)).toBeNull();
    expect(savedTries()).toEqual([]);
  });

  it("Start over keeps a try that may still have landed", async () => {
    h.next.push(lost);
    await unclearPublish("Friday run");
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain("Friday run"));
    cleanup();
    await openForm();
    expect(screen.getByText(/We kept your unfinished game\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(savedTries()).toMatchObject([{ id: sent()[0]!.id }]);
  });

  it("found, without a draft: shown once, and its id stays on the device until a press has finished", async () => {
    await landedUnseen();
    const { id } = sent()[0]!;
    cleanup();
    await openForm();
    await screen.findByText(/was already published\./);
    expect(savedTries()).toMatchObject([{ id, told: true }]);

    cleanup();
    h.reads.length = 0;
    await openForm();
    await waitFor(() => expect(h.reads).toEqual([id]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText(/already published/)).toBeNull();
    expect(savedTries()).toMatchObject([{ id }]);
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(sentIds().size).toBe(1);
    expect(h.rows.size).toBe(1);
    expect(savedTries()).toEqual([]);

    cleanup();
    h.reads.length = 0;
    await openForm();
    await act(async () => {});
    expect(screen.queryByText(/already published/)).toBeNull();
    expect(h.reads).toEqual([]);
  });

  it("told on an earlier visit, without a draft: another game is sent at the first press", async () => {
    await landedUnseen();
    for (let visit = 0; visit < 2; visit++) {
      cleanup();
      h.reads.length = 0;
      await openForm();
      await waitFor(() => expect(h.reads).toHaveLength(1));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    }
    type(venueBox(), "Dyckman Park");
    await publish();
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(h.rows.size).toBe(2);
    notFailed();
  });

  it.each([
    ["the page closes", () => cleanup()],
    [
      "another account signs in",
      (redraw: () => void) => {
        h.userId = "host-2";
        redraw();
      },
    ],
  ])(
    "%s before the look-up on opening answers: the host is told on the next visit",
    async (_, leave) => {
      await landedUnseen();
      const { id } = sent()[0]!;
      cleanup();
      const lookUp = gate();
      h.lookUp = lookUp.closed;
      h.reads.length = 0;
      const { redraw } = await openForm();
      await waitFor(() => expect(h.reads).toEqual([id]));
      leave(redraw);
      await lookUp.open();
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      h.lookUp = null;
      expect(screen.queryByText(/already published/)).toBeNull();
      expect(savedTries()).toMatchObject([{ id }]);
      expect(savedTries()[0]).not.toHaveProperty("told");

      cleanup();
      h.userId = "host-1";
      await openForm();
      await screen.findByText(/was already published\./);
    },
  );

  it("found with a draft: the try lasts as long as the draft does", async () => {
    await landedUnseen("Friday run");
    // Six and eight days after it was sent.
    for (const day of [16, 18]) {
      cleanup();
      vi.setSystemTime(new Date(2030, 4, day, 10, 0));
      await openForm();
      await screen.findByText(/Your game “Friday run” on Fri, May 10 was already published\./);
      expect(screen.getByText(/We kept what you filled in\./)).toBeTruthy();
      // Longer than the wait before a draft is saved.
      await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    }
    expect(savedTries()).toMatchObject([{ id: sent()[0]!.id }]);
  });

  it("someone else's game under a try's id is not shown", async () => {
    await landedUnseen();
    const { id } = sent()[0]!;
    h.rows.set(id, { ...h.rows.get(id), host_id: "host-2", title: "Not yours" });
    cleanup();
    h.reads.length = 0;
    await openForm();
    await waitFor(() => expect(h.reads).toEqual([id]));
    await act(async () => {});
    expect(screen.queryByText(/already published|Not yours/)).toBeNull();
  });

  it("the look-up on opening answers during a press: the same game keeps its id", async () => {
    await landedUnseen("Friday run");
    cleanup();
    const lookUp = gate();
    const address = gate();
    h.lookUp = lookUp.closed;
    h.address = address.closed;
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    fireEvent.click(publishButton());
    await lookUp.open();
    await waitFor(() => expect(stepNotice()).toContain("“Friday run”"));
    await address.open();
    await waitFor(() => expect(h.nav).toHaveBeenCalled());
    expect(h.rows.size).toBe(1);
    expect(sentIds().size).toBe(1);
  });

  it("the look-up on opening answers during the press of a changed game: said before that is sent", async () => {
    await landedUnseen("Friday run");
    cleanup();
    const lookUp = gate();
    h.lookUp = lookUp.closed;
    await openForm();
    type(venueBox(), "Dyckman Park");
    await openStep();
    fireEvent.click(publishButton());
    await lookUp.open();
    await waitFor(() => expect((publishButton() as HTMLButtonElement).disabled).toBe(false));
    expect(stepNotice()).toContain("“Friday run”");
    expect(sent()).toHaveLength(1);
  });

  it("the look-up on opening answers while the Publish step is open: said there, and no copy is made", async () => {
    await landedUnseen("Friday run");
    cleanup();
    const lookUp = gate();
    h.lookUp = lookUp.closed;
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    expect(stepNotice()).toBeNull();
    await lookUp.open();
    await waitFor(() => expect(stepNotice()).toContain("“Friday run”"));
    // True for this form too, which still holds that game: its press opens the game and sends nothing.
    expect(stepNotice()).toContain(
      "Publish makes another game only if its time, sport or venue is different.",
    );
    fireEvent.click(publishButton());
    await waitFor(() => expect(h.nav).toHaveBeenCalled());
    expect(h.rows.size).toBe(1);
    expect(sent()).toHaveLength(2);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("another account on this device neither reads nor uses them", async () => {
    h.next.push(lost);
    await unclearPublish();
    const { id } = sent()[0]!;
    cleanup();
    h.reads.length = 0;
    h.userId = "host-2";
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(h.reads).toEqual([]);
    expect(sent()[1]!.id).not.toBe(id);
    expect(savedTries()).toMatchObject([{ id }]);
  });

  it("another account signs in on the open form: neither the ids nor the notice are theirs", async () => {
    await landedUnseen("Friday run");
    cleanup();
    const { redraw } = await openForm();
    await screen.findByText(/“Friday run”/);
    h.userId = "host-2";
    redraw();
    await screen.findByLabelText("Venue");
    expect(screen.queryByText(/“Friday run”/)).toBeNull();
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(sent()[1]).toMatchObject({ host_id: "host-2" });
    expect(sentIds().size).toBe(2);
    expect(h.rows.size).toBe(2);
  });

  it("storage that throws: the ids still hold on this form", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(blocked);
    h.next.push(lost);
    await unclearPublish();
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect(sentIds().size).toBe(1);
  });

  it.each([
    "{not json",
    "null",
    '"x"',
    "{}",
    '[null,1,{"id":"host-a"},{"id":7,"at":1,"game":"","details":[]}]',
  ])("storage that holds %s: publishes as usual", async (rubbish) => {
    localStorage.setItem(TRIES_KEY, rubbish);
    h.next.push(lost);
    await unclearPublish();
    expect(savedTries()).toMatchObject([{ id: sent()[0]!.id }]);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game published"));
    expect(sentIds().size).toBe(1);
    expect(localStorage.getItem(TRIES_KEY)).toBeNull();
  });

  it("the page goes while the new game's settings are saved: the draft is not offered again", async () => {
    await openForm();
    type(titleBox(), "Friday run");
    type(venueBox(), "Rucker Park, 155th St");
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain("Friday run"));
    saveSettings.mockImplementation(never);
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(savedTries()).toEqual([]);
  });
});

describe("Host a game: a step that never answers", () => {
  /** Fill in the form, press Publish with every timer in the test's hands, and let `ms` pass. */
  async function pressAndWait(ms: number, fillIn = () => {}) {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    fillIn();
    await openStep();
    vi.useRealTimers();
    vi.useFakeTimers({ now: new Date(2030, 4, 10, 10, 0) });
    fireEvent.click(publishButton());
    await act(() => vi.advanceTimersByTimeAsync(ms));
  }
  const busy = () => screen.queryByRole("button", { name: "Publishing…" }) !== null;
  const SETTINGS =
    "Your game was saved, but its approval and fee settings weren't. Check them on the game page.";

  it("the insert, not found after the deadline: the button is free, and a late landing makes no second game", async () => {
    h.next.push(never);
    await pressAndWait(NEW_GAME_WRITE_DEADLINE_MS - 1);
    expect(h.inserts).toHaveLength(1);
    expect(busy()).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(toast.error).toHaveBeenCalledWith(UNCONFIRMED);
    expect(busy()).toBe(false);

    land(sent()[0]!);
    fireEvent.click(publishButton());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(sentIds().size).toBe(1);
    expect(h.rows.size).toBe(1);
  });

  it("the insert, found after the deadline: published like any other", async () => {
    h.next.push(never);
    await pressAndWait(0);
    land(sent()[0]!);
    await act(() =>
      vi.advanceTimersByTimeAsync(NEW_GAME_WRITE_DEADLINE_MS + NEW_GAME_LOOKUP_DEADLINE_MS),
    );
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(toast.error).not.toHaveBeenCalled();
    expect(savedTries()).toEqual([]);
  });

  it("the look-up of an earlier try: nothing is sent, and the host hears it can't be told", async () => {
    await landedUnseen();
    cleanup();
    h.lookUp = never();
    await pressAndWait(NEW_GAME_LOOKUP_DEADLINE_MS - 1, () => pickAnotherDay());
    expect(busy()).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(toast.error).toHaveBeenCalledWith(UNCONFIRMED);
    expect(busy()).toBe(false);
    expect(sent()).toHaveLength(1);
  });

  it("the profile read: the card shows the profile in memory", async () => {
    h.profile = never();
    await pressAndWait(NEW_GAME_LOOKUP_DEADLINE_MS);
    expect(sent()).toMatchObject([{ host_snapshot: { name: "Sam Host", username: "@sam" } }]);
    expect(toast.success).toHaveBeenCalledWith("Game published");
  });

  it("the address look-up: published without a place on the map, and the host hears it", async () => {
    h.address = never();
    await pressAndWait(NEW_GAME_WRITE_DEADLINE_MS);
    expect(toast.warning).toHaveBeenCalledWith(
      "We couldn't place that address on the map",
      expect.anything(),
    );
    expect(sent()).toMatchObject([{ lat: null, lng: null }]);
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(busy()).toBe(false);
  });

  it("the settings of the first of two days: said, and the second is still sent", async () => {
    saveSettings.mockImplementationOnce(never);
    await pressAndWait(NEW_GAME_WRITE_DEADLINE_MS - 1, () => pickDays(10, 12));
    expect(sent()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(vi.mocked(toast.error).mock.calls).toEqual([[SETTINGS]]);
    expect(liveDays()).toEqual([10, 12]);
    expect(toast.success).toHaveBeenCalledWith("Created 2 games");
    expect(busy()).toBe(false);
  });

  it("the repeat step: said, and the game opens", async () => {
    h.repeat = never();
    await pressAndWait(NEW_GAME_WRITE_DEADLINE_MS, () =>
      fireEvent.click(screen.getByRole("radio", { name: "Every week" })),
    );
    expect(toast.error).toHaveBeenCalledWith(
      "Game published, but it couldn't be set to repeat. It was published as a single game.",
    );
    expect(h.nav).toHaveBeenCalledTimes(1);
    expect(busy()).toBe(false);
  });

  it("the game page: the button is free again, and a press opens the game only", async () => {
    h.nav.mockImplementationOnce(never);
    await pressAndWait(NEW_GAME_WRITE_DEADLINE_MS);
    expect(busy()).toBe(false);
    fireEvent.click(publishButton());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(h.nav).toHaveBeenCalledTimes(2);
    expect(sent()).toHaveLength(1);
  });
});

describe("Host a game: a first success for the Home Screen and alerts offer", () => {
  const offerKey = (userId: string) => `ballacity.install-offer.${userId}`;
  const recorded = (userId = "host-1") =>
    localStorage.getItem(offerKey(userId))?.includes('"succeeded":true') ?? false;

  it("not while no game is known to be published: refused, or an outcome that can't be told", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    h.next.push(refused, lost);
    await publish();
    expect(recorded()).toBe(false);
    fireEvent.click(publishButton());
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(UNCONFIRMED));
    expect(recorded()).toBe(false);
  });

  it("as soon as the game is live, before its settings are saved", async () => {
    saveSettings.mockImplementation(never);
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await openStep();
    fireEvent.click(publishButton());
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    expect(recorded()).toBe(true);
  });

  it("the answer was lost and the look-up finds the game", async () => {
    h.next.push(landedButLost);
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    await publish();
    expect(toast.success).toHaveBeenCalledWith("Game published");
    expect(recorded()).toBe(true);
  });

  it("the first of two days is live and the second can't be confirmed", async () => {
    await openForm();
    type(venueBox(), "Rucker Park, 155th St");
    pickDays(10, 12);
    h.next.push(async (r) => land(r), lost);
    await publish();
    expect(liveDays()).toEqual([10]);
    expect(recorded()).toBe(true);
  });

  it("a press for a changed game finds the earlier one published", async () => {
    await landedUnseen();
    expect(recorded()).toBe(false);
    await backToEdit();
    pickAnotherDay();
    await publish();
    expect(sent()).toHaveLength(1);
    expect(recorded()).toBe(true);
  });

  it("found when the form opens, also on a visit that has nothing new to tell the host", async () => {
    await landedUnseen();
    cleanup();
    await openForm();
    await screen.findByText(/was already published\./);
    expect(recorded()).toBe(true);

    cleanup();
    localStorage.removeItem(offerKey("host-1"));
    await openForm();
    await waitFor(() => expect(recorded()).toBe(true));
    expect(screen.queryByText(/already published/)).toBeNull();
  });

  it.each([
    ["is someone else's", { host_id: "host-2" }],
    ["was cancelled", { cancelled_at: "2030-05-10T15:00:00Z" }],
  ])("not when the game found under a try's id %s", async (_, over) => {
    await landedUnseen();
    const { id } = sent()[0]!;
    h.rows.set(id, { ...h.rows.get(id), ...over });
    cleanup();
    h.reads.length = 0;
    await openForm();
    await waitFor(() => expect(h.reads).toEqual([id]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(recorded()).toBe(false);
  });
});
