// @vitest-environment jsdom
import { Profiler, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

// The player profile route, rendered on its own. Under RLS a nonexistent player and one
// the viewer may not see (private, or age-restricted) both come back as no row, so each
// must land on the same screen and the page never says which. A failed read, or one with
// no answer by the deadline, is not that answer: it says it couldn't load, with Try
// again, and an answer that comes later is still shown. The answer is per viewer: no
// read goes out before the session is known, each read (the profile, the availability,
// the age) is cached under the viewer it is for, and it is refused unless the client
// held that viewer's session just before it was sent and again when it answered (a
// session that changes and changes back while the read is out is not seen; see
// player-profile-per-viewer.test.tsx). The availability and the age never hold the
// profile up, and the age is never asked for a signed-out visitor, whom profile_ages
// refuses.
const USER_ID = "00000000-0000-4000-8000-0000000000a1";
let routeUserId = USER_ID;
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ userId: routeUserId }),
  }),
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
  Navigate: () => null,
  useNavigate: () => () => {},
  useRouter: () => ({ history: { back: () => {} }, navigate: () => {} }),
}));

type QueryAnswer = { data: unknown; error: unknown };
type Answer = QueryAnswer | Promise<QueryAnswer>;
let profileAnswer: Answer = { data: null, error: null };
let availabilityAnswer: Answer = { data: null, error: null };
// profile_ages answers per caller, as the SQL function does: by default the "guardian" viewer sees age 15, any other
// member gets no row, and a signed-out visitor is refused (EXECUTE is revoked from anon, 20261106150000).
const ANON_REFUSED = { data: null, error: { code: "42501", message: "permission denied" } };
const NO_SUCH_FUNCTION = {
  data: null,
  error: { code: "PGRST202", message: "Could not find the function in the schema cache" },
};
const ageAnswerFor = (viewer: string): Answer =>
  viewer === "anon"
    ? ANON_REFUSED
    : { data: viewer === "guardian" ? [{ id: USER_ID, age: 15 }] : [], error: null };
let ageAnswer: (viewer: string) => Answer = ageAnswerFor;
let profileReads = 0;
// Who each availability and age read was sent as (the viewer signed in when it went out), in order.
let availabilityReads: string[] = [];
let ageReads: string[] = [];
// The abort signal each read was sent with, in order.
let profileSignals: AbortSignal[] = [];
let sideSignals: { availability: AbortSignal[]; age: AbortSignal[] } = {
  availability: [],
  age: [],
};
// Called each time React commits the page (its Profiler), with the screen as committed.
let onCommit: (() => void) | null = null;
// Each from() read as it was built, in order: the table, and each call on it with its arguments (the abort signal left
// out). The answers above do not depend on them, except that a row comes back with only the columns its select names,
// as PostgREST answers it; the tests that check what is asked for read these.
let fromCalls: { table: string; calls: unknown[][] }[] = [];

/** The row as PostgREST answers a select: only the columns it names ("*": all). */
function pick(row: unknown, select: unknown): unknown {
  if (row == null || typeof row !== "object" || select === undefined || select === "*") return row;
  const columns = String(select)
    .split(",")
    .map((c) => c.trim());
  return Object.fromEntries(Object.entries(row).filter(([k]) => columns.includes(k)));
}

function query(table: string, answer: () => Answer, onSignal?: (s: AbortSignal) => void) {
  const calls: unknown[][] = [];
  fromCalls.push({ table, calls });
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "limit"])
    chain[m] = (...args: unknown[]) => {
      calls.push([m, ...args]);
      return chain;
    };
  chain.abortSignal = (s: AbortSignal) => {
    onSignal?.(s);
    return chain;
  };
  chain.maybeSingle = () => {
    calls.push(["maybeSingle"]);
    const select = calls.find(([m]) => m === "select")?.[1];
    return Promise.resolve(answer()).then((a) => ({ ...a, data: pick(a.data, select) }));
  };
  return chain;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "profiles") profileReads += 1;
      if (table === "player_availabilities") availabilityReads.push(auth.user?.id ?? "anon");
      return query(
        table,
        () =>
          table === "profiles"
            ? profileAnswer
            : table === "player_availabilities"
              ? availabilityAnswer
              : { data: null, error: null },
        table === "profiles"
          ? (s) => profileSignals.push(s)
          : table === "player_availabilities"
            ? (s) => sideSignals.availability.push(s)
            : undefined,
      );
    },
    rpc: (name: string, args: unknown) => {
      const viewer = auth.user?.id ?? "anon";
      if (name === "profile_ages") ageReads.push(viewer);
      // Only profile_ages with { _ids: [this player's id] } is answered as the function would. Any other call, another
      // name or other arguments, is answered PGRST202 here, so a read of the wrong player shows no age.
      const known =
        name === "profile_ages" && JSON.stringify(args) === JSON.stringify({ _ids: [routeUserId] });
      const answer = known ? ageAnswer(viewer) : NO_SUCH_FUNCTION;
      const p = Promise.resolve(answer);
      return Object.assign(p, {
        abortSignal: (s: AbortSignal) => {
          if (name === "profile_ages") sideSignals.age.push(s);
          return p;
        },
      });
    },
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      // The session the client holds now: the one each read goes out with.
      getSession: () =>
        Promise.resolve({ data: { session: auth.user ? { user: auth.user } : null }, error: null }),
    },
  },
}));
const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));
// Who is signed in, as useAuth says it: `loading` while the session is not known yet.
let auth: { user: { id: string } | null; loading: boolean } = {
  user: { id: "viewer" },
  loading: false,
};
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/lib/privacy", () => ({ usePublicPrivacyFlags: () => ({ data: undefined }) }));
vi.mock("@/lib/follows", () => ({ useFollow: () => ({ followers: 0, following: 0 }) }));
vi.mock("@/lib/reviews-db", () => ({ useReviewsFor: () => [] }));
vi.mock("@/lib/review-subject", () => ({ useReviewSubjectIsAdult: () => null }));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  useDistanceUnit: () => "mi",
}));
vi.mock("@/components/messages/useMessageOrGuardian", () => ({
  useMessageOrGuardian: () => ({ startMessage: () => Promise.resolve() }),
}));
vi.mock("@/hooks/use-reel-realtime", () => ({ useReelRealtime: () => {} }));
vi.mock("@/lib/reels.functions", () => ({ listPublicReels: () => Promise.resolve([]) }));
// The sections below the header read their own data; each has its own tests.
vi.mock("@/components/players/PlayerOrgsSection", () => ({ PlayerOrgsSection: () => null }));
vi.mock("@/components/players/PlayerPassportSection", () => ({
  PlayerPassportSection: () => null,
}));
vi.mock("@/components/SkillRatingCard", () => ({ SkillRatingCard: () => null }));
vi.mock("@/components/FollowSheet", () => ({
  FollowSheet: () => null,
  UserSafetyMenu: () => null,
}));
vi.mock("@/components/PlayerShareCard", () => ({ PlayerShareCard: () => null }));
vi.mock("@/components/ReviewsSection", () => ({ ReviewsSection: () => null }));

import { Route } from "@/routes/players.$userId";

const PlayerProfilePage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

// The route's PROFILE_READ_DEADLINE_MS.
const DEADLINE_MS = 6000;
const PRIVATE = "This profile is private or unavailable.";
const COULD_NOT_LOAD = "Couldn't load this profile.";
const FAILED = { data: null, error: { message: "TypeError: Failed to fetch" } };
const PROFILE = {
  id: USER_ID,
  display_name: "Pat Player",
  avatar_initials: "PP",
  bio: null,
  sport: "Soccer",
  username: "pat",
  city: "Austin",
  avatar_url: null,
  cover_url: null,
  graduating_class: null,
  search_radius_mi: null,
  links: [],
  sport_levels: null,
};
const AVAILABILITY = {
  id: "a1",
  user_id: USER_ID,
  sports: ["Soccer"],
  skill_level: "Intermediate",
  looking_for: null,
  status: "open",
  city: "Austin",
  travel_radius_km: null,
  note: "Weeknights after six",
  created_at: "2026-12-01T00:00:00Z",
};

/** A read that answers only when the test says so. */
function later() {
  let answer!: (a: QueryAnswer) => void;
  const promise = new Promise<QueryAnswer>((r) => (answer = r));
  return { promise, answer };
}
const never = () => new Promise<QueryAnswer>(() => {});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
  toastError.mockReset();
  routeUserId = USER_ID;
  profileAnswer = { data: null, error: null };
  availabilityAnswer = { data: null, error: null };
  ageAnswer = ageAnswerFor;
  profileReads = 0;
  availabilityReads = [];
  ageReads = [];
  profileSignals = [];
  sideSignals = { availability: [], age: [] };
  fromCalls = [];
  auth = { user: { id: "viewer" }, loading: false };
  onlineManager.setOnline(true);
  onCommit = null;
});

/** The page, with no quiet retries unless given a client. The app's (src/router.tsx) is `new QueryClient()`: 3. */
function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const page = () => (
    <QueryClientProvider client={client}>
      <Profiler id="player-profile" onRender={() => onCommit?.()}>
        <PlayerProfilePage />
      </Profiler>
    </QueryClientProvider>
  );
  const rendered = render(page());
  return { ...rendered, client, rerenderPage: () => rendered.rerender(page()) };
}

async function renderUnavailable(answer: QueryAnswer) {
  profileAnswer = answer;
  const { container } = renderPage();
  await screen.findByText(PRIVATE);
  return container.innerHTML;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
/** One turn of the event loop, for the page to hear of answers already in. */
const tick = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const tryAgainButton = () => screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
/** The line under the name: username · age · city · followers · following. */
const metaLine = () =>
  screen.getByRole("heading", { level: 1 }).parentElement!.querySelector("p")?.textContent ?? "";
/**
 * Whether `what` (a text on screen, or a test run as each commit lands) held after any commit of the page from now until
 * the check, even one frame gone again. Several can watch at once; each check ends its own watch.
 */
function watchShown(what: string | (() => boolean)) {
  const isShown =
    typeof what === "string" ? () => document.body.textContent?.includes(what) === true : what;
  let shown = false;
  let watching = true;
  const others = onCommit;
  onCommit = () => {
    others?.();
    if (watching && isShown()) shown = true;
  };
  return () => {
    watching = false;
    return shown;
  };
}

describe("a player whose account was used on this device", () => {
  it("is shown as the server has them, not from the copy left here", async () => {
    window.localStorage.setItem(
      `openrun.profile.v2.${USER_ID}`,
      JSON.stringify({ name: "Old Name", bio: "Old bio", city: "Boston", username: "@old" }),
    );
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    await screen.findByRole("heading", { level: 1, name: "Pat Player" });
    expect(metaLine()).toContain("@pat");
    expect(document.body.textContent).not.toMatch(/Old Name|Old bio|Boston|@old/);
  });
});

describe("player profile the viewer may not see", () => {
  it("shows the private-or-unavailable screen, not 'removed'", async () => {
    await renderUnavailable({ data: null, error: null });
    expect(screen.getByRole("heading", { name: "Profile unavailable" })).toBeTruthy();
    expect(screen.queryByText(/removed|not found|blocked|minor/i)).toBeNull();
    expect(screen.getByRole("link", { name: "Find players" }).getAttribute("href")).toBe(
      "/players",
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it("is the same screen whatever the availability and age reads say", async () => {
    const plain = await renderUnavailable({ data: null, error: null });
    cleanup();
    availabilityAnswer = { data: AVAILABILITY, error: null };
    ageAnswer = () => ({ data: [{ id: USER_ID, age: 15 }], error: null });
    const withOthers = await renderUnavailable({ data: null, error: null });
    cleanup();
    availabilityAnswer = { data: null, error: { message: "permission denied" } };
    ageAnswer = () => ({ data: null, error: { message: "timeout" } });
    const othersFailed = await renderUnavailable({ data: null, error: null });
    expect(withOthers).toBe(plain);
    expect(othersFailed).toBe(plain);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an id that is not a profile id gets the same screen, and none of its reads is sent", async () => {
    const plain = await renderUnavailable({ data: null, error: null });
    // Not a UUID at all, a UUID with more around it, UUID-shaped with a letter past f, or one group a digit too long
    // or too short (`0${USER_ID}` and `${USER_ID}0` are the first and the last group too long).
    for (const id of [
      "not-a-profile-id",
      `${USER_ID}0`,
      `0${USER_ID}`,
      `${USER_ID}-extra`,
      "g0000000-0000-4000-8000-0000000000a1",
      "00000000-0000-4000-8000-0000000000az",
      "0000000-0000-4000-8000-0000000000a1",
      "00000000-00000-4000-8000-0000000000a1",
      "00000000-000-4000-8000-0000000000a1",
      "00000000-0000-40000-8000-0000000000a1",
      "00000000-0000-400-8000-0000000000a1",
      "00000000-0000-4000-80000-0000000000a1",
      "00000000-0000-4000-800-0000000000a1",
      "00000000-0000-4000-8000-0000000000a",
    ]) {
      cleanup();
      profileReads = 0;
      availabilityReads = [];
      ageReads = [];
      routeUserId = id;
      profileAnswer = FAILED; // what PostgREST answers for a malformed uuid (22P02); never asked
      const { container } = renderPage();
      await screen.findByText(PRIVATE);
      expect(container.innerHTML, id).toBe(plain);
      expect(profileReads, id).toBe(0);
      expect(availabilityReads, id).toEqual([]);
      expect(ageReads, id).toEqual([]);
      expect(screen.queryByText(COULD_NOT_LOAD), id).toBeNull();
    }
  });
});

describe("player profile reads", () => {
  it("says it couldn't load, with Try again, when the read fails: never 'private or unavailable'", async () => {
    profileAnswer = FAILED;
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    // The reads beside it answered.
    await waitFor(() => {
      expect(client.getQueryState(["player-availability", USER_ID, "viewer"])?.status).toBe(
        "success",
      );
      expect(client.getQueryState(["player-age", USER_ID, "viewer"])?.status).toBe("success");
    });
    // Try again reads the profile again (and only the profile: the reads beside it answered); the answer is shown.
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(tryAgainButton());
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["viewer"]);
    expect(ageReads).toEqual(["viewer"]);
  });

  it("keeps the error up with Try again disabled while Try again's read is out", async () => {
    profileAnswer = FAILED;
    renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    expect(tryAgainButton().disabled).toBe(false);
    const read = later();
    profileAnswer = read.promise;
    fireEvent.click(tryAgainButton());
    await waitFor(() => expect(tryAgainButton().disabled).toBe(true));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
    expect(profileReads).toBe(2);
    await act(async () => read.answer({ data: PROFILE, error: null }));
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the skeleton until the deadline while offline (no read is sent), and shows the answer once back online", async () => {
    onlineManager.setOnline(false);
    renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByText(COULD_NOT_LOAD)).toBeNull();
    expect(profileReads).toBe(0);
    act(() => onlineManager.setOnline(true));
    await screen.findByText(PRIVATE);
    expect(profileReads).toBe(1);
  });

  it("renders a found profile as before: the name in the heading and the open availability", async () => {
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // The card shows the post as the database answers the page's select (each row has only the columns it names).
    expect(await screen.findByText("Open availability")).toBeTruthy();
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
    expect(screen.getByText("Intermediate")).toBeTruthy();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
  });

  it("asks for this player's profile, with each column the page reads, and for their newest open availability", async () => {
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    await waitFor(() =>
      expect(fromCalls.map((r) => r.table).sort()).toEqual(["player_availabilities", "profiles"]),
    );
    const callsOn = (table: string) => fromCalls.find((r) => r.table === table)?.calls ?? [];
    const named = (calls: unknown[][], name: string) => calls.filter(([m]) => m === name);
    // The profile: one row, by its id, with every column of the row the page reads (PROFILE).
    const profile = callsOn("profiles");
    const select = named(profile, "select");
    expect(select).toHaveLength(1);
    const columns = String(select[0][1])
      .split(",")
      .map((c) => c.trim());
    expect(columns).toEqual(expect.arrayContaining(Object.keys(PROFILE)));
    expect(named(profile, "eq")).toEqual([["eq", "id", USER_ID]]);
    expect(profile.at(-1)).toEqual(["maybeSingle"]);
    // The availability: this player's open posts, newest first, and only the first of them.
    const availability = callsOn("player_availabilities");
    const filters = named(availability, "eq");
    expect(filters).toHaveLength(2);
    expect(filters).toEqual(
      expect.arrayContaining([
        ["eq", "user_id", USER_ID],
        ["eq", "status", "open"],
      ]),
    );
    expect(named(availability, "order")).toEqual([["order", "created_at", { ascending: false }]]);
    expect(named(availability, "limit")).toEqual([["limit", 1]]);
    expect(availability.at(-1)).toEqual(["maybeSingle"]);
  });

  it("an upper-case profile id is still a profile id: it is read, and the profile is shown", async () => {
    routeUserId = USER_ID.toUpperCase();
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(1);
    expect(screen.queryByText(PRIVATE)).toBeNull();
  });

  it("keeps the profile on screen when a later refresh fails: no error, no 'unavailable'", async () => {
    profileAnswer = { data: PROFILE, error: null };
    const { client } = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // The next read fails (a refocus, a reconnect or another screen asking for it again).
    profileAnswer = FAILED;
    await act(() => client.invalidateQueries({ queryKey: ["player-profile"] }));
    // The page hears of the failed read on the next tick.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(profileReads).toBe(2);
    expect(client.getQueryState(["player-profile", USER_ID, "viewer"])?.status).toBe("error");
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(COULD_NOT_LOAD)).toBeNull();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("keeps 'unavailable' when a later refresh of a no-row answer fails: no row is an answer", async () => {
    const { client } = renderPage();
    await screen.findByText(PRIVATE);
    profileAnswer = FAILED;
    await act(() => client.invalidateQueries({ queryKey: ["player-profile"] }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(client.getQueryState(["player-profile", USER_ID, "viewer"])?.status).toBe("error");
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    expect(screen.queryByText(COULD_NOT_LOAD)).toBeNull();
  });

  it("leaves the availability card out when its read fails, and still shows the profile", async () => {
    // A backstop: PostgREST answers a failure with no data, and the page never says there is no availability. An
    // answer that carried both is still not shown.
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: { message: "timeout" } };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByText("Open availability")).toBeNull();
    expect(screen.queryByText(/no open availability/i)).toBeNull();
    expect(screen.queryByText(/timeout/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("player profile read deadline", () => {
  it("keeps the skeleton until the deadline, then says it couldn't load; a later answer is shown", async () => {
    vi.useFakeTimers();
    const read = later();
    profileAnswer = read.promise;
    renderPage();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
    // The read is not given up: Try again can be pressed, and the late answer is shown.
    expect(tryAgainButton().disabled).toBe(false);
    expect(profileSignals[0]?.aborted).toBe(false);
    await act(async () => read.answer({ data: PROFILE, error: null }));
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(profileReads).toBe(1);
  });

  it("a late no-row answer is still the private-or-unavailable screen", async () => {
    vi.useFakeTimers();
    const read = later();
    profileAnswer = read.promise;
    renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    await act(async () => read.answer({ data: null, error: null }));
    await advance(0);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    expect(screen.queryByText(COULD_NOT_LOAD)).toBeNull();
  });

  it("an answer just before the deadline never shows the error", async () => {
    vi.useFakeTimers();
    const read = later();
    profileAnswer = read.promise;
    renderPage();
    await advance(DEADLINE_MS - 1);
    await act(async () => read.answer({ data: PROFILE, error: null }));
    await advance(DEADLINE_MS * 3);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offline: the skeleton until the deadline, then the error; back online the read answers", async () => {
    vi.useFakeTimers();
    onlineManager.setOnline(false);
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(profileReads).toBe(0);
    await act(async () => onlineManager.setOnline(true));
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(1);
  });

  it("offline, Try again's read waits for the network and is not sent: Try again stays pressable", async () => {
    vi.useFakeTimers();
    onlineManager.setOnline(false);
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    fireEvent.click(tryAgainButton());
    await advance(0);
    // No read is out: Try again is not busy, now or before its read's deadline.
    expect(profileReads).toBe(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(false);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(false);
    expect(profileReads).toBe(0);
    // Back online, the read is sent once, and its answer is shown.
    await act(async () => onlineManager.setOnline(true));
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(1);
  });

  it("Try again from the deadline: a new read (the one out is cancelled), busy until its own deadline", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    renderPage();
    await advance(DEADLINE_MS);
    expect(tryAgainButton().disabled).toBe(false);
    profileAnswer = never();
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(profileReads).toBe(2);
    expect(profileSignals[0]?.aborted).toBe(true);
    expect(profileSignals[1]?.aborted).toBe(false);
    // The card stays (never the skeleton), busy while Try again's read is out, until that read's own deadline.
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(3);
  });

  it("Try again after a failure whose read never answers is pressable again at its deadline", async () => {
    profileAnswer = FAILED;
    renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    vi.useFakeTimers();
    profileAnswer = never();
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS);
    expect(tryAgainButton().disabled).toBe(false);
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
  });

  it("another viewer's read starts from the skeleton with its own deadline", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    // The first viewer pressed Try again; that is theirs, not the next viewer's.
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    auth = { user: { id: "someone-else" }, loading: false };
    profileAnswer = never();
    rerenderPage();
    await advance(0);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
  });
});

describe("player profile read deadline (more)", () => {
  it("a re-read after a failure that Try again did not send keeps the error card, busy, not the skeleton", async () => {
    profileAnswer = FAILED;
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    // A refocus or a reconnect reads again; with no answer, that read puts the query back to pending.
    const read = later();
    profileAnswer = read.promise;
    await act(async () => {
      void client.refetchQueries({ queryKey: ["player-profile"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(profileReads).toBe(2);
    expect(client.getQueryState(["player-profile", USER_ID, "viewer"])?.status).toBe("pending");
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
    expect(tryAgainButton().disabled).toBe(true);
    await act(async () => read.answer({ data: PROFILE, error: null }));
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
  });

  it("the deadline starts when the read is sent: no error while the session is not known yet", async () => {
    vi.useFakeTimers();
    auth = { user: null, loading: true };
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS * 2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(profileReads).toBe(0);
    auth = { user: { id: "viewer" }, loading: false };
    rerenderPage();
    await advance(DEADLINE_MS - 1);
    expect(profileReads).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
  });

  it("with the app's quiet retries, a read that fails once and whose retry never answers says so at the deadline", async () => {
    vi.useFakeTimers();
    profileAnswer = FAILED;
    renderPage(new QueryClient());
    await advance(0);
    profileAnswer = never();
    await advance(DEADLINE_MS - 1);
    // The quiet retry went out (at 1 s); the failure before it is not shown yet.
    expect(profileReads).toBe(2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
    await advance(DEADLINE_MS * 3);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(profileReads).toBe(2);
  });

  it("with the app's quiet retries, a first read that fails late does not move the deadline: the card at 6 s from the send", async () => {
    vi.useFakeTimers();
    const first = later();
    profileAnswer = first.promise;
    renderPage(new QueryClient());
    await advance(DEADLINE_MS - 2000);
    // The first read fails at 4 s; the quiet retry goes out at 5 s and never answers.
    profileAnswer = never();
    await act(async () => first.answer(FAILED));
    await advance(1999);
    expect(profileReads).toBe(2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("a re-read long after a failure keeps Try again disabled until that re-read's own deadline", async () => {
    vi.useFakeTimers();
    profileAnswer = FAILED;
    const { client } = renderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    // Well past the first read's deadline, a refocus or a reconnect reads again, and gets no answer.
    await advance(DEADLINE_MS + 4000);
    profileAnswer = never();
    await act(async () => {
      void client.refetchQueries({ queryKey: ["player-profile"] });
    });
    await advance(0);
    expect(profileReads).toBe(2);
    expect(client.getQueryState(["player-profile", USER_ID, "viewer"])?.status).toBe("pending");
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("a viewer whose read had not answered signs back in: the skeleton again, with a deadline of its own (their Try again is gone)", async () => {
    vi.useFakeTimers();
    auth = { user: { id: "A" }, loading: false };
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    expect(profileReads).toBe(2);
    // From here on the card is not put on screen, not even for one frame.
    const cardShown = watchShown(COULD_NOT_LOAD);
    auth = { user: { id: "B" }, loading: false };
    rerenderPage();
    await advance(DEADLINE_MS / 2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    // A signs back in on this device: their read is sent again, and waits its own time.
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(4);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("a viewer whose read ran out of time, with no Try again, signs back in: the skeleton again, with a deadline of its own", async () => {
    vi.useFakeTimers();
    auth = { user: { id: "A" }, loading: false };
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    // No Try again. From here on the card is not put on screen, not even for one frame, until A's own deadline.
    const cardShown = watchShown(COULD_NOT_LOAD);
    auth = { user: { id: "B" }, loading: false };
    rerenderPage();
    await advance(DEADLINE_MS / 2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(3);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("a viewer whose read failed signs back in: the card at once, busy until their new read's own deadline; its answer is shown", async () => {
    vi.useFakeTimers();
    auth = { user: { id: "A" }, loading: false };
    profileAnswer = FAILED;
    const { rerenderPage } = renderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
    // B signs in on this device; their read has not answered.
    profileAnswer = never();
    auth = { user: { id: "B" }, loading: false };
    rerenderPage();
    await advance(DEADLINE_MS / 2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(profileReads).toBe(2);
    // A signs back in: their read is sent again. Their failure is still on record, so, as on a fresh mount over it, the
    // card shows at once (never the skeleton, not even for one frame), busy until that read's own deadline, even with
    // the read still out (it answers only after).
    const skeletonShown = watchShown(() => screen.queryByTestId("player-profile-loading") !== null);
    const read = later();
    profileAnswer = read.promise;
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    await advance(0);
    expect(profileReads).toBe(3);
    expect(profileSignals[2]?.aborted).toBe(false);
    await advance(DEADLINE_MS - 1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    expect(skeletonShown()).toBe(false);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
    // The read is not given up: its answer is shown.
    await act(async () => read.answer({ data: PROFILE, error: null }));
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(profileReads).toBe(3);
  });

  it("back to a viewer through one whose answer is on record: their Try again is gone, the skeleton with a deadline of its own", async () => {
    vi.useFakeTimers();
    // B opened the profile first: their answer is on record.
    auth = { user: { id: "B" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    const { rerenderPage } = renderPage();
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // A signs in; A's read never answers. At the deadline A presses Try again, and its read is out.
    profileAnswer = never();
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(DEADLINE_MS);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    // B signs back in: their answer shows at once, from the cache.
    auth = { user: { id: "B" }, loading: false };
    rerenderPage();
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    await advance(0);
    // A signs back in: the skeleton, never the card (not even for one frame), until A's own deadline.
    const cardShown = watchShown(COULD_NOT_LOAD);
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("back to a viewer whose re-read had run out of time, through one whose read had failed: busy until the new read's own deadline", async () => {
    vi.useFakeTimers();
    // X's read fails; then A signs in on this device, and A's read fails too.
    auth = { user: { id: "X" }, loading: false };
    profileAnswer = FAILED;
    const { client, rerenderPage } = renderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
    // A refocus reads A's profile again; it never answers, and at its deadline Try again can be pressed.
    profileAnswer = never();
    await act(async () => {
      void client.refetchQueries({ queryKey: ["player-profile", USER_ID, "A"], exact: true });
    });
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS);
    expect(tryAgainButton().disabled).toBe(false);
    // X signs back in: their failure is on record, so the card, busy while their new read is out.
    auth = { user: { id: "X" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    // A again, before X's deadline. A's failure is on record too, and A's read is sent again: that is a new visit,
    // not A's re-read that ran out before, so Try again is busy until the new read's own deadline.
    await advance(DEADLINE_MS / 2);
    const readsBefore = profileReads;
    auth = { user: { id: "A" }, loading: false };
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(readsBefore + 1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("a fresh mount over a cached failed read: the card at once, busy until the new read's own deadline; its answer is shown", async () => {
    vi.useFakeTimers();
    profileAnswer = FAILED;
    const first = renderPage();
    await advance(0);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
    expect(profileReads).toBe(1);
    // The visitor leaves the page and opens it again within the cache's time (gcTime): a new mount, the same client.
    // The read is sent again; the failure on record shows the card at once (never the skeleton, not even for one
    // frame), busy until that read's own deadline.
    first.unmount();
    const skeletonShown = watchShown(() => screen.queryByTestId("player-profile-loading") !== null);
    const read = later();
    profileAnswer = read.promise;
    renderPage(first.client);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(true);
    await advance(0);
    expect(profileReads).toBe(2);
    expect(profileSignals[1]?.aborted).toBe(false);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(true);
    expect(skeletonShown()).toBe(false);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
    await act(async () => read.answer({ data: PROFILE, error: null }));
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(2);
  });

  it("a second Try again with no answer is busy until its own deadline", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    renderPage();
    await advance(DEADLINE_MS);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS);
    expect(tryAgainButton().disabled).toBe(false);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(profileReads).toBe(3);
    expect(profileSignals[1]?.aborted).toBe(true);
    expect(profileSignals[2]?.aborted).toBe(false);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(DEADLINE_MS - 1);
    expect(tryAgainButton().disabled).toBe(true);
    await advance(1);
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("Try again also reads the availability and the age again when theirs failed", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = FAILED;
    availabilityAnswer = FAILED;
    ageAnswer = () => FAILED;
    renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    ageAnswer = () => ({ data: [{ id: USER_ID, age: 15 }], error: null });
    fireEvent.click(tryAgainButton());
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(await screen.findByText("Open availability")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(ageReads).toEqual(["guardian", "guardian"]);
  });

  it("Try again at the deadline, with the profile read still out, also reads the failed availability again; its card shows", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    availabilityAnswer = FAILED;
    const { client } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    // The profile read ran out of time: it is still out, not failed. The availability read failed.
    expect(client.getQueryState(["player-profile", USER_ID, "viewer"])?.status).toBe("pending");
    expect(client.getQueryState(["player-availability", USER_ID, "viewer"])?.status).toBe("error");
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(availabilityReads).toEqual(["viewer", "viewer"]);
    expect(screen.getByText("Open availability")).toBeTruthy();
    // The age had answered: it is not read again.
    expect(ageReads).toEqual(["viewer"]);
  });

  it("Try again at the deadline leaves this viewer's availability read still out alone: its late answer shows the card", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    const availabilityRead = later();
    availabilityAnswer = availabilityRead.promise;
    const { client } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(client.getQueryState(["player-availability", USER_ID, "viewer"])?.fetchStatus).toBe(
      "fetching",
    );
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // The availability read was not stopped: its late answer is shown, and it is not sent again.
    await act(async () => availabilityRead.answer({ data: AVAILABILITY, error: null }));
    await advance(0);
    expect(screen.queryByText("Weeknights after six")).toBeTruthy();
    expect(availabilityReads).toEqual(["viewer"]);
    expect(sideSignals.availability[0]?.aborted).toBe(false);
  });

  it("Try again at the deadline, with the profile read still out, also reads the failed age again; the age shows", async () => {
    vi.useFakeTimers();
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = never();
    ageAnswer = () => FAILED;
    const { client } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    // The profile read ran out of time: it is still out, not failed. The age read failed.
    expect(client.getQueryState(["player-profile", USER_ID, "guardian"])?.status).toBe("pending");
    expect(client.getQueryState(["player-age", USER_ID, "guardian"])?.status).toBe("error");
    profileAnswer = { data: PROFILE, error: null };
    ageAnswer = ageAnswerFor;
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(ageReads).toEqual(["guardian", "guardian"]);
    expect(metaLine()).toMatch(/· 15 ·/);
    // The availability had answered: it is not read again.
    expect(availabilityReads).toEqual(["guardian"]);
  });

  it("Try again reads the failed age again when the availability answered; the age shows", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = FAILED;
    availabilityAnswer = { data: AVAILABILITY, error: null };
    ageAnswer = () => FAILED;
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    await waitFor(() => {
      expect(client.getQueryState(["player-age", USER_ID, "guardian"])?.status).toBe("error");
      expect(client.getQueryState(["player-availability", USER_ID, "guardian"])?.status).toBe(
        "success",
      );
    });
    profileAnswer = { data: PROFILE, error: null };
    ageAnswer = ageAnswerFor;
    fireEvent.click(tryAgainButton());
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(ageReads).toEqual(["guardian", "guardian"]);
    expect(availabilityReads).toEqual(["guardian"]);
  });

  it("a second Try again, after the reads beside the profile failed again, reads them again; their answers show", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = FAILED;
    availabilityAnswer = FAILED;
    ageAnswer = () => FAILED;
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    // The first Try again: all three fail again.
    fireEvent.click(tryAgainButton());
    await waitFor(() => {
      expect(profileReads).toBe(2);
      expect(availabilityReads).toEqual(["guardian", "guardian"]);
      expect(ageReads).toEqual(["guardian", "guardian"]);
      for (const key of ["player-profile", "player-availability", "player-age"])
        expect(client.getQueryState([key, USER_ID, "guardian"])?.status, key).toBe("error");
      expect(tryAgainButton().disabled).toBe(false);
    });
    // The second Try again: all three answer.
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    ageAnswer = ageAnswerFor;
    fireEvent.click(tryAgainButton());
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    expect(await screen.findByText("Open availability")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(profileReads).toBe(3);
    expect(availabilityReads).toEqual(["guardian", "guardian", "guardian"]);
    expect(ageReads).toEqual(["guardian", "guardian", "guardian"]);
  });
});

describe("a signed-out visitor", () => {
  it("sends no profile_ages read, which refuses them, before or after Try again (with the app's quiet retries)", async () => {
    vi.useFakeTimers();
    auth = { user: null, loading: false };
    profileAnswer = FAILED;
    // profile_ages answers this visitor 42501 every time: with the app's quiet retries, a read would go out 4 times.
    renderPage(new QueryClient());
    await advance(DEADLINE_MS * 5);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(profileReads).toBe(4);
    expect(availabilityReads).toEqual(["anon"]);
    expect(ageReads).toEqual([]);
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(tryAgainButton());
    await advance(DEADLINE_MS * 5);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(profileReads).toBe(5);
    expect(availabilityReads).toEqual(["anon"]);
    expect(ageReads).toEqual([]);
  });

  it("Try again reads their availability again when it failed, and the card shows once it answers", async () => {
    auth = { user: null, loading: false };
    profileAnswer = FAILED;
    availabilityAnswer = FAILED;
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    await waitFor(() =>
      expect(client.getQueryState(["player-availability", USER_ID, "anon"])?.status).toBe("error"),
    );
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    fireEvent.click(tryAgainButton());
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(await screen.findByText("Open availability")).toBeTruthy();
    expect(availabilityReads).toEqual(["anon", "anon"]);
    expect(ageReads).toEqual([]);
  });

  it("never sees the age the guardian saw, on any commit, once the guardian signs out", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    // Negative control: the check sees the age while it is on screen.
    const guardianSaw = watchShown("· 15 ·");
    const { rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(guardianSaw()).toBe(true);
    // The guardian signs out on this device; the page stays.
    const visitorSaw = watchShown("· 15 ·");
    auth = { user: null, loading: false };
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(visitorSaw()).toBe(false);
    expect(metaLine()).not.toMatch(/\b15\b/);
    expect(ageReads).toEqual(["guardian"]);
  });

  it("whose own answer is on record never sees the age, not even on the first commit, once the guardian signs out", async () => {
    // A shared device: the profile was opened signed out, then the guardian signed in and saw the age.
    auth = { user: null, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    const { rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    // Negative control: the check sees the age while it is on screen.
    const guardianSaw = watchShown("· 15 ·");
    auth = { user: { id: "guardian" }, loading: false };
    rerenderPage();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(guardianSaw()).toBe(true);
    // The guardian signs out. The visitor's answer is on record, so the page shows the profile at once: that commit,
    // and every one after, carries no age.
    const visitorSaw = watchShown("· 15 ·");
    auth = { user: null, loading: false };
    rerenderPage();
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(visitorSaw()).toBe(false);
    expect(metaLine()).not.toMatch(/\b15\b/);
    expect(ageReads).toEqual(["guardian"]);
  });

  it("never sees the availability the guardian saw, on any commit, once the guardian signs out", async () => {
    // Under RLS a guardian sees their child's posts; a signed-out visitor sees none.
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client, rerenderPage } = renderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    // The guardian signs out on this device; the visitor's own availability read is slow, and answers no row. From the
    // sign-out until the page has committed that answer, no commit shows the guardian's card.
    const read = later();
    availabilityAnswer = read.promise;
    const visitorSaw = watchShown("Weeknights after six");
    auth = { user: null, loading: false };
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    const key = ["player-availability", USER_ID, "anon"];
    await waitFor(() => expect(availabilityReads).toEqual(["guardian", "anon"]));
    expect(client.getQueryState(key)?.status).toBe("pending");
    const answerCommitted = watchShown(() => client.getQueryState(key)?.status === "success");
    await act(async () => read.answer({ data: null, error: null }));
    await tick();
    expect(answerCommitted()).toBe(true);
    expect(visitorSaw()).toBe(false);
    expect(screen.queryByText("Open availability")).toBeNull();
  });
});

describe("the reads beside the profile", () => {
  it("an availability read that never answers does not hold up the profile", async () => {
    vi.useFakeTimers();
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = never();
    renderPage();
    await advance(0);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    await advance(DEADLINE_MS * 3);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByText("Open availability")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an age read that fails or never answers shows no age and does not hold up the profile", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    // A backstop, as for the availability: an answer that carried an error is not shown, even with data.
    ageAnswer = () => ({ data: [{ id: USER_ID, age: 15 }], error: { message: "boom" } });
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(metaLine()).not.toMatch(/\b15\b/);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    cleanup();
    vi.useFakeTimers();
    ageAnswer = () => never();
    renderPage();
    await advance(DEADLINE_MS * 3);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(metaLine()).not.toMatch(/\b15\b/);
  });

  it("shows the age this viewer may see (negative control: the guardian sees it)", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
  });
});

// The reads per viewer (sessions, sign-ins, profile switches) are tested in player-profile-per-viewer.test.tsx.

// The players route sets no remountDeps, so the router keeps this page mounted when only $userId changes (a link from
// one player's profile to another's): here the id changes and the page is rendered again, never unmounted.
describe("another player's profile in the same page", () => {
  const OTHER_ID = "00000000-0000-4000-8000-0000000000b2";

  it("after the first timed out and Try again was pressed: the skeleton, with a deadline of its own", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    // From here on the card is not put on screen, not even for one frame, until the other player's own deadline.
    const cardShown = watchShown(COULD_NOT_LOAD);
    routeUserId = OTHER_ID;
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(3);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("after the first timed out, with no Try again: the skeleton, with a deadline of its own", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    const cardShown = watchShown(COULD_NOT_LOAD);
    routeUserId = OTHER_ID;
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("back to the first, after its Try again, through the second: the skeleton, with a deadline of its own", async () => {
    vi.useFakeTimers();
    profileAnswer = never();
    const { rerenderPage } = renderPage();
    await advance(DEADLINE_MS);
    fireEvent.click(tryAgainButton());
    await advance(0);
    expect(tryAgainButton().disabled).toBe(true);
    expect(profileReads).toBe(2);
    // A link to the second player's profile, in the same page.
    routeUserId = OTHER_ID;
    rerenderPage();
    await advance(DEADLINE_MS / 2);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(profileReads).toBe(3);
    // Back to the first (the browser's back button): their read is sent again, and waits its own time. The card is not
    // put on screen, not even for one frame, until that read's own deadline.
    const cardShown = watchShown(COULD_NOT_LOAD);
    routeUserId = USER_ID;
    rerenderPage();
    await advance(0);
    expect(profileReads).toBe(4);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    await advance(DEADLINE_MS - 1);
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(cardShown()).toBe(false);
    await advance(1);
    expect(screen.getByText(COULD_NOT_LOAD)).toBeTruthy();
    expect(tryAgainButton().disabled).toBe(false);
  });

  it("Try again cancels only this player's read, not this viewer's read of another player still out", async () => {
    // The viewer saw the second player's profile; then, in the same page, the first's read fails.
    routeUserId = OTHER_ID;
    profileAnswer = { data: { ...PROFILE, id: OTHER_ID, display_name: "Sam Second" }, error: null };
    const { client, rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Sam Second/ });
    profileAnswer = FAILED;
    routeUserId = USER_ID;
    rerenderPage();
    await screen.findByText(COULD_NOT_LOAD);
    // The second player's cached read is sent again in the background (a profile switch refetches every cached read,
    // src/lib/account-profiles.ts), with this viewer's session, and is still out.
    profileAnswer = never();
    await act(async () => {
      void client.refetchQueries({ queryKey: ["player-profile", OTHER_ID, "viewer"], exact: true });
    });
    await tick();
    expect(profileReads).toBe(3);
    expect(profileSignals[2]?.aborted).toBe(false);
    // Try again: the first player's read is sent again, and its answer shown; the second's is left alone.
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(tryAgainButton());
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    expect(profileReads).toBe(4);
    expect(profileSignals[2]?.aborted).toBe(false);
    expect(client.getQueryState(["player-profile", OTHER_ID, "viewer"])?.fetchStatus).toBe(
      "fetching",
    );
  });

  it("after the first's availability and age answered: the second's are read, and the first's never shown for them", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    // A link to an adult player. Their profile answers; their availability and age reads are slow. While those are
    // out, and after they answer, no commit shows the first player's availability, nor the teen's age.
    const availabilityRead = later();
    const ageRead = later();
    profileAnswer = { data: { ...PROFILE, id: OTHER_ID, display_name: "Sam Second" }, error: null };
    availabilityAnswer = availabilityRead.promise;
    ageAnswer = () => ageRead.promise;
    const firstAgeShown = watchShown("· 15 ·");
    const firstAvailabilityShown = watchShown("Weeknights after six");
    routeUserId = OTHER_ID;
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Sam Second/ });
    await act(async () => {
      availabilityRead.answer({
        data: { ...AVAILABILITY, id: "a2", user_id: OTHER_ID, note: "Sunday mornings" },
        error: null,
      });
      ageRead.answer({ data: [{ id: OTHER_ID, age: 34 }], error: null });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(firstAgeShown()).toBe(false);
    expect(firstAvailabilityShown()).toBe(false);
    // The second player's own are read and shown.
    expect(availabilityReads).toEqual(["guardian", "guardian"]);
    expect(ageReads).toEqual(["guardian", "guardian"]);
    expect(screen.getByText("Sunday mornings")).toBeTruthy();
    expect(metaLine()).toMatch(/· 34 ·/);
  });
});
