// @vitest-environment jsdom
import { Profiler, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The player profile route's reads per viewer (its other tests are in player-profile-unavailable.test.tsx). Under RLS
// the answer depends on who asks: no read goes out before the session is known, each read (the profile, the
// availability, the age) is cached under the viewer it is for, and the page shows each viewer only the answers under
// their own key. Each read is refused unless the client held that viewer's session just before it was sent and again
// when it answered; a session that changes and changes back while the read is out is not seen. A refused read is a
// failed read: its key keeps its own earlier answer.
const USER_ID = "00000000-0000-4000-8000-0000000000a1";
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ userId: USER_ID }),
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
// Who each availability and age read was sent as (the session the client held when it went out), in order.
let availabilityReads: string[] = [];
let ageReads: string[] = [];
// The abort signal each availability and age read was sent with, in order.
let sideSignals: { availability: AbortSignal[]; age: AbortSignal[] } = {
  availability: [],
  age: [],
};
// Called each time React commits the page (its Profiler), with the screen as committed.
let onCommit: (() => void) | null = null;
// Who is signed in, as useAuth says it: `loading` while the session is not known yet.
let auth: { user: { id: string } | null; loading: boolean } = {
  user: { id: "viewer" },
  loading: false,
};
// The session the client holds now, which each read goes out with: the signed-in viewer's, unless a test sets
// `signedInElsewhere` (a sign-in in another tab that useAuth has not heard of yet) or `sessionError` (the stored session
// cannot be loaded: getSession answers no session and the error, and a read sent then goes out signed out).
let signedInElsewhere: { id: string } | null | undefined;
let sessionError: { name: string; message: string } | null = null;
const sessionUser = () =>
  sessionError ? null : signedInElsewhere !== undefined ? signedInElsewhere : auth.user;
const sentAs = () => sessionUser()?.id ?? "anon";

function query(answer: () => Answer, onSignal?: (s: AbortSignal) => void) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "limit"]) chain[m] = () => chain;
  chain.abortSignal = (s: AbortSignal) => {
    onSignal?.(s);
    return chain;
  };
  chain.maybeSingle = () => Promise.resolve(answer());
  return chain;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "profiles") profileReads += 1;
      if (table === "player_availabilities") availabilityReads.push(sentAs());
      return query(
        () =>
          table === "profiles"
            ? profileAnswer
            : table === "player_availabilities"
              ? availabilityAnswer
              : { data: null, error: null },
        table === "player_availabilities" ? (s) => sideSignals.availability.push(s) : undefined,
      );
    },
    rpc: (name: string, args: unknown) => {
      const viewer = sentAs();
      if (name === "profile_ages") ageReads.push(viewer);
      // Only profile_ages with { _ids: [this player's id] } is answered as the function would; any other call gets
      // PGRST202 here.
      const known =
        name === "profile_ages" && JSON.stringify(args) === JSON.stringify({ _ids: [USER_ID] });
      const p = Promise.resolve(known ? ageAnswer(viewer) : NO_SUCH_FUNCTION);
      return Object.assign(p, {
        abortSignal: (s: AbortSignal) => {
          if (name === "profile_ages") sideSignals.age.push(s);
          return p;
        },
      });
    },
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      getSession: () => {
        const user = sessionUser();
        return Promise.resolve({ data: { session: user ? { user } : null }, error: sessionError });
      },
    },
  },
}));
vi.mock("sonner", () => ({ toast: { error: () => {} } }));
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
  profileAnswer = { data: null, error: null };
  availabilityAnswer = { data: null, error: null };
  ageAnswer = ageAnswerFor;
  profileReads = 0;
  availabilityReads = [];
  ageReads = [];
  sideSignals = { availability: [], age: [] };
  auth = { user: { id: "viewer" }, loading: false };
  signedInElsewhere = undefined;
  sessionError = null;
  onCommit = null;
  window.localStorage.clear();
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
const READS = ["player-profile", "player-availability", "player-age"];

describe("player profile reads per viewer", () => {
  it("sends no read while the session is not known yet, and keeps the skeleton", async () => {
    auth = { user: null, loading: true };
    profileAnswer = { data: PROFILE, error: null };
    const { rerenderPage } = renderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(profileReads).toBe(0);
    expect(availabilityReads).toEqual([]);
    expect(ageReads).toEqual([]);
    auth = { user: { id: "viewer" }, loading: false };
    rerenderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(1);
    expect(availabilityReads).toEqual(["viewer"]);
    expect(ageReads).toEqual(["viewer"]);
  });

  it("never shows one viewer's answer to the next one signed in: their own read decides", async () => {
    profileAnswer = { data: PROFILE, error: null };
    const { rerenderPage } = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // Someone else signs in on this device; their read has not answered yet.
    const read = later();
    profileAnswer = read.promise;
    auth = { user: { id: "someone-else" }, loading: false };
    rerenderPage();
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: /Pat Player/ })).toBeNull();
    // Under RLS they may not see this profile: no row.
    await act(async () => read.answer({ data: null, error: null }));
    await screen.findByText(PRIVATE);
    expect(screen.queryByText(/Pat Player/)).toBeNull();
    expect(profileReads).toBe(2);
  });

  it("shows the profile as it is stored, not the copy this browser keeps for a member who used it", async () => {
    const copy = {
      name: "Old Name",
      username: "@old",
      city: "Boston",
      bio: "Old bio",
      avatarUrl: "https://img.test/old.png",
      coverUrl: "https://img.test/old-cover.png",
      sports: [{ name: "Tennis", level: null }],
    };
    window.localStorage.setItem(`openrun.profile.v2.${USER_ID}`, JSON.stringify(copy));
    profileAnswer = { data: PROFILE, error: null };
    renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(metaLine()).toMatch(/^@pat · Austin/);
    expect(screen.queryByText(/Old bio/)).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/img\.test|Tennis/);
  });

  it("never shows one viewer's age to the next: the guardian signs out, the age goes with them", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    const { client, rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    // The guardian signs out and another member signs in on this device (here or in another tab). A members-visible
    // teen's profile is shown to them; the teen's age is not (profile_ages). Their own age read is slow: while it is
    // out, and after the page has committed its answer, no commit shows the guardian's age.
    const ageRead = later();
    ageAnswer = (viewer) => (viewer === "someone-else" ? ageRead.promise : ageAnswerFor(viewer));
    const nextSaw = watchShown("· 15 ·");
    auth = { user: { id: "someone-else" }, loading: false };
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Their profile is on screen and their age read is still out.
    expect(ageReads).toEqual(["guardian", "someone-else"]);
    const ageKey = ["player-age", USER_ID, "someone-else"];
    expect(client.getQueryState(ageKey)?.status).toBe("pending");
    // It answers: no row. The page hears of the answer on a later tick; the watch runs until the page has committed it.
    const answerCommitted = watchShown(() => client.getQueryState(ageKey)?.status === "success");
    await act(async () => ageRead.answer({ data: [], error: null }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(answerCommitted()).toBe(true);
    expect(nextSaw()).toBe(false);
    // Their own answer is on screen: no age between the username and the city.
    expect(metaLine()).toMatch(/^@pat · Austin · /);
    expect(metaLine()).not.toMatch(/\b15\b/);
    expect(ageReads).toEqual(["guardian", "someone-else"]);
  });

  it("never shows one viewer's availability to the next", async () => {
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client, rerenderPage } = renderPage();
    expect(await screen.findByText("Open availability")).toBeTruthy();
    // Someone else signs in; their availability read is slow, and answers no row. From the switch until the page has
    // committed that answer, no commit shows the last viewer's card.
    const read = later();
    availabilityAnswer = read.promise;
    const nextSaw = watchShown("Weeknights after six");
    auth = { user: { id: "someone-else" }, loading: false };
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    expect(screen.queryByText("Open availability")).toBeNull();
    expect(availabilityReads).toEqual(["viewer", "someone-else"]);
    const availabilityKey = ["player-availability", USER_ID, "someone-else"];
    expect(client.getQueryState(availabilityKey)?.status).toBe("pending");
    // The page hears of the answer on a later tick; the watch runs until the page has committed it.
    const answerCommitted = watchShown(
      () => client.getQueryState(availabilityKey)?.status === "success",
    );
    await act(async () => read.answer({ data: null, error: null }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(answerCommitted()).toBe(true);
    expect(nextSaw()).toBe(false);
    expect(screen.queryByText("Open availability")).toBeNull();
  });

  it("a refetch of every cached read under another session sends none of this page's: the member back never sees the guardian's", async () => {
    // A private teen: the member gets no row; the guardian gets the profile, the availability and the age.
    auth = { user: { id: "member" }, loading: false };
    profileAnswer = { data: null, error: null };
    const first = renderPage();
    const { client } = first;
    await screen.findByText(PRIVATE);
    await waitFor(() => expect(ageReads).toEqual(["member"]));
    first.unmount();
    // The guardian signs in on this device and switches profile: useSwitchProfile refetches every cached read, this
    // page's for the member among them, with the guardian's session (src/lib/account-profiles.ts).
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    await act(() => client.invalidateQueries({ refetchType: "all" }));
    // The guardian signs out. Signed out, a refetch of every cached read sends none of the member's either.
    auth = { user: null, loading: false };
    await act(() => client.invalidateQueries({ refetchType: "all" }));
    await tick();
    // None of the member's reads was sent as anyone else: their keys keep their own answers.
    expect(profileReads).toBe(1);
    expect(availabilityReads).toEqual(["member"]);
    expect(ageReads).toEqual(["member"]);
    for (const key of ["player-profile", "player-availability", "player-age"])
      expect(client.getQueryData([key, USER_ID, "member"]), key).toBeNull();
    // The member is back: their own answer at once, and their reads are sent again (slow, and no row again). No commit
    // shows the guardian's profile, availability or age, before or after the member's own answer.
    const read = later();
    profileAnswer = read.promise;
    availabilityAnswer = { data: null, error: null };
    auth = { user: { id: "member" }, loading: false };
    const saw = watchShown(() =>
      /Pat Player|Weeknights after six|· 15 ·/.test(document.body.textContent ?? ""),
    );
    renderPage(client);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    await tick();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["member", "member"]);
    expect(ageReads).toEqual(["member", "member"]);
    await act(async () => read.answer({ data: null, error: null }));
    await tick();
    expect(saw()).toBe(false);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
  });

  it("a member back on the same page, after the guardian's sign-in and profile switch reloaded every read, keeps their own answers", async () => {
    // A members-visible teen: the member sees the profile, and neither the availability nor the age.
    auth = { user: { id: "member" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    const { client, rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(ageReads).toEqual(["member"]));
    await tick();
    // The guardian signs in on this device. On a new identity the app reloads every read in use (__root.tsx), before
    // this page has rendered for the guardian: the member's, with the guardian's session.
    auth = { user: { id: "guardian" }, loading: false };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    await act(() => client.invalidateQueries());
    rerenderPage();
    // The guardian sees the age and the availability, and switches profile.
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    await act(() => client.invalidateQueries({ refetchType: "all" }));
    await tick();
    // The guardian's own reads were sent again; the member's were never sent as the guardian.
    expect(profileReads).toBe(3);
    expect(availabilityReads).toEqual(["member", "guardian", "guardian"]);
    expect(ageReads).toEqual(["member", "guardian", "guardian"]);
    expect(client.getQueryData(["player-age", USER_ID, "member"])).toBeNull();
    expect(client.getQueryData(["player-availability", USER_ID, "member"])).toBeNull();
    // The guardian signs out and the member signs back in. Their own answers show at once and are read again; the
    // re-reads fail. No commit shows the guardian's age or availability.
    profileAnswer = FAILED;
    availabilityAnswer = FAILED;
    ageAnswer = (viewer) => (viewer === "member" ? FAILED : ageAnswerFor(viewer));
    const memberSaw = watchShown(() =>
      /Weeknights after six|· 15 ·/.test(document.body.textContent ?? ""),
    );
    auth = { user: { id: "member" }, loading: false };
    rerenderPage();
    expect(metaLine()).toMatch(/^@pat · Austin · /);
    await waitFor(() =>
      expect(client.getQueryState(["player-age", USER_ID, "member"])?.status).toBe("error"),
    );
    await tick();
    expect(ageReads).toEqual(["member", "guardian", "guardian", "member"]);
    expect(availabilityReads).toEqual(["member", "guardian", "guardian", "member"]);
    expect(memberSaw()).toBe(false);
    expect(metaLine()).toMatch(/^@pat · Austin · /);
    expect(screen.queryByText("Open availability")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("with the client's session in step with the signed-in viewer, no read is refused: a mount, a sign-in, a sign-out", async () => {
    auth = { user: null, loading: true };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client, rerenderPage } = renderPage();
    // The session is known: no one is signed in.
    auth = { user: null, loading: false };
    rerenderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    // The guardian signs in on this device, then signs out.
    auth = { user: { id: "guardian" }, loading: false };
    rerenderPage();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    auth = { user: null, loading: false };
    rerenderPage();
    await waitFor(() => expect(profileReads).toBe(3));
    await tick();
    // Each read went out as the viewer it was for, and answered: none was refused.
    expect(availabilityReads).toEqual(["anon", "guardian", "anon"]);
    expect(ageReads).toEqual(["guardian"]);
    for (const [key, viewer] of [
      ["player-profile", "anon"],
      ["player-availability", "anon"],
      ["player-profile", "guardian"],
      ["player-availability", "guardian"],
      ["player-age", "guardian"],
    ])
      expect(client.getQueryState([key, USER_ID, viewer])?.status, `${key} ${viewer}`).toBe(
        "success",
      );
    const failed = client
      .getQueryCache()
      .findAll({ predicate: (q) => q.state.errorUpdateCount > 0 });
    expect(failed.map((q) => q.queryKey)).toEqual([]);
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a viewer switch stops the last viewer's availability and age reads still out", async () => {
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = never();
    ageAnswer = () => never();
    const { rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    expect(sideSignals.availability).toHaveLength(1);
    expect(sideSignals.age).toHaveLength(1);
    expect(sideSignals.availability[0].aborted).toBe(false);
    expect(sideSignals.age[0].aborted).toBe(false);
    auth = { user: { id: "someone-else" }, loading: false };
    rerenderPage();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sideSignals.availability[0].aborted).toBe(true);
    expect(sideSignals.age[0].aborted).toBe(true);
    // The next viewer's own reads are out, and not stopped.
    expect(availabilityReads).toEqual(["viewer", "someone-else"]);
    expect(ageReads).toEqual(["viewer", "someone-else"]);
    expect(sideSignals.availability[1]?.aborted).toBe(false);
    expect(sideSignals.age[1]?.aborted).toBe(false);
  });
});

describe("a signed-out visitor's reads, reloaded under a member's session", () => {
  it("a visitor who got no row never sees the member's profile, on any commit, after the member signs in and out", async () => {
    // A members-visible teen: a signed-out visitor gets no row; a member gets the profile.
    auth = { user: null, loading: false };
    profileAnswer = { data: null, error: null };
    const { client, rerenderPage } = renderPage();
    await screen.findByText(PRIVATE);
    await tick();
    // A member signs in on this device. On a new identity the app reloads every read in use (__root.tsx), before this
    // page has rendered for the member: the visitor's, with the member's session.
    auth = { user: { id: "member" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    await act(() => client.invalidateQueries());
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await tick();
    // The member signs out; the visitor's own re-read is slow, and answers no row. From the sign-out until that answer
    // is in, no commit shows the member's profile.
    const read = later();
    profileAnswer = read.promise;
    const visitorSaw = watchShown("Pat Player");
    auth = { user: null, loading: false };
    rerenderPage();
    await tick();
    const key = ["player-profile", USER_ID, "anon"];
    await act(async () => read.answer({ data: null, error: null }));
    await tick();
    // The answer is in.
    expect(client.getQueryState(key)?.status).toBe("success");
    expect(visitorSaw()).toBe(false);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    // The visitor's reads were not sent as the member: the visitor's, the member's own, and the visitor's again.
    expect(profileReads).toBe(3);
    expect(availabilityReads).toEqual(["anon", "member", "anon"]);
    expect(client.getQueryData(key)).toBeNull();
  });

  it("a visitor never sees the availability only members see, on any commit, after a member signs in and out", async () => {
    // A public profile; its open availability is shown to members, not to a signed-out visitor.
    auth = { user: null, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: null, error: null };
    const { client, rerenderPage } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(availabilityReads).toEqual(["anon"]));
    await tick();
    // A member signs in: the visitor's reads in use are reloaded with the member's session (__root.tsx).
    auth = { user: { id: "member" }, loading: false };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    await act(() => client.invalidateQueries());
    rerenderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await tick();
    // The member signs out; the visitor's own re-read is slow, and answers no row. From the sign-out until that answer
    // is in, no commit shows the member's card.
    const read = later();
    availabilityAnswer = read.promise;
    const visitorSaw = watchShown("Weeknights after six");
    auth = { user: null, loading: false };
    rerenderPage();
    await tick();
    const key = ["player-availability", USER_ID, "anon"];
    await act(async () => read.answer({ data: null, error: null }));
    await tick();
    // The answer is in (no row, as before: no commit need follow it).
    expect(client.getQueryState(key)?.status).toBe("success");
    expect(visitorSaw()).toBe(false);
    expect(screen.queryByText("Open availability")).toBeNull();
    // The visitor's reads were not sent as the member: the visitor's, the member's own, and the visitor's again.
    expect(availabilityReads).toEqual(["anon", "member", "anon"]);
    expect(profileReads).toBe(3);
    expect(client.getQueryData(key)).toBeNull();
  });
});

describe("a refused read", () => {
  it("keeps the viewer's own availability and age: the guardian back after a member's sign-in sees theirs on every commit", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client, rerenderPage } = renderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    await tick();
    // A member signs in: the reads in use (the guardian's) are reloaded with the member's session, and refused.
    auth = { user: { id: "member" }, loading: false };
    availabilityAnswer = { data: null, error: null };
    await act(() => client.invalidateQueries());
    rerenderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await tick();
    // The guardian is back, and their re-reads are slow. Their own earlier answers show on the first commit and on
    // every one after, while the re-reads are out.
    profileAnswer = never();
    availabilityAnswer = never();
    ageAnswer = () => never();
    const missing = watchShown(() => {
      const text = document.body.textContent ?? "";
      return !text.includes("Weeknights after six") || !text.includes("· 15 ·");
    });
    auth = { user: { id: "guardian" }, loading: false };
    rerenderPage();
    await tick();
    expect(availabilityReads).toEqual(["guardian", "member", "guardian"]);
    expect(ageReads).toEqual(["guardian", "member", "guardian"]);
    expect(missing()).toBe(false);
    expect(metaLine()).toMatch(/· 15 ·/);
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
  });

  it("a read whose session changed while it was out is refused: its answer is not stored under the viewer it was for", async () => {
    // A private teen: a member gets no row, no availability and no age; the guardian gets all three.
    auth = { user: { id: "member" }, loading: false };
    profileAnswer = { data: null, error: null };
    const { client } = renderPage();
    await screen.findByText(PRIVATE);
    await waitFor(() => expect(ageReads).toEqual(["member"]));
    await tick();
    // The member's reads are sent again (a refocus), as the member, and are slow.
    const profileRead = later();
    const availabilityRead = later();
    const ageRead = later();
    profileAnswer = profileRead.promise;
    availabilityAnswer = availabilityRead.promise;
    ageAnswer = () => ageRead.promise;
    await act(async () => {
      void client.invalidateQueries();
    });
    await tick();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["member", "member"]);
    expect(ageReads).toEqual(["member", "member"]);
    // While they are out, the guardian signs in elsewhere: the client now holds the guardian's session, and useAuth has
    // not heard yet. With an async auth storage supabase-js reads the session again as it sends, so a read checked as
    // the member can go out as the guardian; these answer as the guardian's would. All three are refused when they
    // answer: from the change until the refusals are in, no commit shows the guardian's answers.
    signedInElsewhere = { id: "guardian" };
    const memberSaw = watchShown(() =>
      /Pat Player|Weeknights after six|· 15 ·/.test(document.body.textContent ?? ""),
    );
    await act(async () => {
      profileRead.answer({ data: PROFILE, error: null });
      availabilityRead.answer({ data: AVAILABILITY, error: null });
      ageRead.answer({ data: [{ id: USER_ID, age: 15 }], error: null });
    });
    await tick();
    expect(memberSaw()).toBe(false);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    // The refusals are in, and none is stored under the member's keys: each keeps the member's own earlier answer.
    for (const key of READS) {
      expect(client.getQueryState([key, USER_ID, "member"])?.status, key).toBe("error");
      expect(client.getQueryData([key, USER_ID, "member"]), key).toBeNull();
    }
  });

  it("a signed-out visitor's profile read that answers after a member signs in elsewhere is refused: no commit shows the member's profile", async () => {
    // A members-visible teen: a signed-out visitor gets no row; a member gets the profile.
    auth = { user: null, loading: false };
    profileAnswer = { data: null, error: null };
    const { client } = renderPage();
    await screen.findByText(PRIVATE);
    await tick();
    const key = ["player-profile", USER_ID, "anon"];
    expect(client.getQueryState(key)?.status).toBe("success");
    expect(client.getQueryData(key)).toBeNull();
    // The visitor's reads are sent again (a refocus), signed out, and the profile read is slow.
    const profileRead = later();
    profileAnswer = profileRead.promise;
    await act(async () => {
      void client.invalidateQueries();
    });
    await tick();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["anon", "anon"]);
    // While it is out, a member signs in elsewhere (useAuth has not heard yet), and it answers as the member's would. It
    // is refused: from the sign-in until the refusal is in, no commit shows the member's profile.
    signedInElsewhere = { id: "member" };
    const visitorSaw = watchShown("Pat Player");
    await act(async () => profileRead.answer({ data: PROFILE, error: null }));
    await tick();
    expect(visitorSaw()).toBe(false);
    expect(screen.getByText(PRIVATE)).toBeTruthy();
    // The refusal is in, and the visitor's key keeps its own earlier answer (no row).
    expect(client.getQueryState(key)?.status).toBe("error");
    expect(client.getQueryData(key)).toBeNull();
  });

  it("a signed-out visitor's availability read that answers after a member signs in elsewhere is refused: no commit shows the member's card", async () => {
    // A public profile; its open availability is shown to members, not to a signed-out visitor.
    auth = { user: null, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: null, error: null };
    const { client } = renderPage();
    await screen.findByRole("heading", { level: 1, name: /Pat Player/ });
    await waitFor(() => expect(availabilityReads).toEqual(["anon"]));
    await tick();
    const key = ["player-availability", USER_ID, "anon"];
    expect(client.getQueryState(key)?.status).toBe("success");
    expect(client.getQueryData(key)).toBeNull();
    // The visitor's reads are sent again (a refocus), signed out, and the availability read is slow.
    const availabilityRead = later();
    availabilityAnswer = availabilityRead.promise;
    await act(async () => {
      void client.invalidateQueries();
    });
    await tick();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["anon", "anon"]);
    // While it is out, a member signs in elsewhere (useAuth has not heard yet), and it answers as the member's would. It
    // is refused: from the sign-in until the refusal is in, no commit shows the member's card.
    signedInElsewhere = { id: "member" };
    const visitorSaw = watchShown("Weeknights after six");
    await act(async () => availabilityRead.answer({ data: AVAILABILITY, error: null }));
    await tick();
    expect(visitorSaw()).toBe(false);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByText("Open availability")).toBeNull();
    // The refusal is in, and the visitor's key keeps its own earlier answer (no row, as before: it changes nothing on
    // screen, so no commit need follow it; the watch above catches an accepted answer, which would show the card).
    expect(client.getQueryState(key)?.status).toBe("error");
    expect(client.getQueryData(key)).toBeNull();
  });

  it("a read whose session changed while it was out keeps the viewer's own earlier answers, on every commit", async () => {
    // A private teen: the guardian gets the profile, the availability and the age; a member gets none.
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client } = renderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    await tick();
    // The guardian's reads are sent again (a refocus), as the guardian, and are slow.
    const profileRead = later();
    const availabilityRead = later();
    const ageRead = later();
    profileAnswer = profileRead.promise;
    availabilityAnswer = availabilityRead.promise;
    ageAnswer = () => ageRead.promise;
    await act(async () => {
      void client.invalidateQueries();
    });
    await tick();
    expect(availabilityReads).toEqual(["guardian", "guardian"]);
    expect(ageReads).toEqual(["guardian", "guardian"]);
    // A member signs in elsewhere while they are out, and they answer as the member's would. All three are refused:
    // from the change until the refusals are in, every commit shows the guardian's own answers.
    signedInElsewhere = { id: "member" };
    const missing = watchShown(() => {
      const text = document.body.textContent ?? "";
      return !text.includes("Weeknights after six") || !text.includes("· 15 ·");
    });
    await act(async () => {
      profileRead.answer({ data: null, error: null });
      availabilityRead.answer({ data: null, error: null });
      ageRead.answer({ data: [], error: null });
    });
    await tick();
    expect(missing()).toBe(false);
    expect(metaLine()).toMatch(/· 15 ·/);
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
    // The refusals are in.
    for (const key of READS)
      expect(client.getQueryState([key, USER_ID, "guardian"])?.status, key).toBe("error");
  });

  it("a member's reads that answer after the session went away (a sign-out elsewhere) are refused: every commit shows the member's own answers", async () => {
    // A members-visible profile with an open availability: a member gets both; a signed-out visitor gets neither.
    auth = { user: { id: "member" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    const { client } = renderPage();
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await tick();
    // The member's reads are sent again (a refocus), as the member, and the profile and availability reads are slow.
    const profileRead = later();
    const availabilityRead = later();
    profileAnswer = profileRead.promise;
    availabilityAnswer = availabilityRead.promise;
    await act(async () => {
      void client.invalidateQueries();
    });
    await tick();
    expect(profileReads).toBe(2);
    expect(availabilityReads).toEqual(["member", "member"]);
    // While they are out, the member signs out elsewhere (useAuth has not heard yet), and they answer as a signed-out
    // visitor's would: no row. Both are refused: from the sign-out until the refusals are in, every commit shows the
    // member's own answers.
    signedInElsewhere = null;
    const missing = watchShown(() => {
      const text = document.body.textContent ?? "";
      return !text.includes("Pat Player") || !text.includes("Weeknights after six");
    });
    await act(async () => {
      profileRead.answer({ data: null, error: null });
      availabilityRead.answer({ data: null, error: null });
    });
    await tick();
    expect(missing()).toBe(false);
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
    // The refusals are in.
    for (const key of ["player-profile", "player-availability"])
      expect(client.getQueryState([key, USER_ID, "member"])?.status, key).toBe("error");
  });

  it("when the client cannot load its session, a read keyed to a member is refused and not sent: the page says it couldn't load", async () => {
    auth = { user: { id: "guardian" }, loading: false };
    profileAnswer = { data: PROFILE, error: null };
    availabilityAnswer = { data: AVAILABILITY, error: null };
    // supabase-js answers getSession so when the stored session cannot be loaded or refreshed; a read sent then goes
    // out signed out, and its answer would be stored under the guardian's key.
    sessionError = { name: "AuthSessionMissingError", message: "Auth session missing!" };
    const { client } = renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    await tick();
    expect(profileReads).toBe(0);
    expect(availabilityReads).toEqual([]);
    expect(ageReads).toEqual([]);
    for (const key of READS)
      expect(client.getQueryState([key, USER_ID, "guardian"])?.status, key).toBe("error");
    // Once the session loads again, Try again reads all three as the guardian, and their answers show.
    sessionError = null;
    fireEvent.click(tryAgainButton());
    expect(await screen.findByText("Weeknights after six")).toBeTruthy();
    await waitFor(() => expect(metaLine()).toMatch(/· 15 ·/));
    expect(profileReads).toBe(1);
    expect(availabilityReads).toEqual(["guardian"]);
    expect(ageReads).toEqual(["guardian"]);
  });
});
