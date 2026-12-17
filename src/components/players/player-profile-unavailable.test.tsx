// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

// The player profile route, rendered on its own. Under RLS a nonexistent player and one
// the viewer may not see (private, or age-restricted) both come back as no row, so each
// must land on the same screen and the page never says which. (Blocks are not enforced
// by the profiles read rule today, so they are not part of this promise.) A failed read
// is not that answer: it says it couldn't load, with Try again, and a read with no answer
// yet (offline included) keeps the skeleton. The answer is per viewer: no read goes out
// before the session is known, and one viewer's answer is never shown to the next.
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ userId: "u1" }),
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
let profileAnswer: QueryAnswer | Promise<QueryAnswer> = { data: null, error: null };
let availabilityAnswer: QueryAnswer = { data: null, error: null };
let profileReads = 0;

function query(answer: () => QueryAnswer | Promise<QueryAnswer>) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "limit"]) chain[m] = () => chain;
  chain.maybeSingle = () => Promise.resolve(answer());
  return chain;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "profiles") profileReads += 1;
      return query(() =>
        table === "profiles"
          ? profileAnswer
          : table === "player_availabilities"
            ? availabilityAnswer
            : { data: null, error: null },
      );
    },
    rpc: () => Promise.resolve({ data: [], error: null }),
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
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
vi.mock("@/lib/user-prefs-store", () => ({
  useProfileOverrides: () => ({}),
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
const PROFILE = {
  id: "u1",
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
  user_id: "u1",
  sports: ["Soccer"],
  skill_level: "Intermediate",
  looking_for: null,
  status: "open",
  city: "Austin",
  travel_radius_km: null,
  note: "Weeknights after six",
  created_at: "2026-12-01T00:00:00Z",
};

afterEach(() => {
  cleanup();
  toastError.mockReset();
  profileAnswer = { data: null, error: null };
  availabilityAnswer = { data: null, error: null };
  profileReads = 0;
  auth = { user: { id: "viewer" }, loading: false };
  onlineManager.setOnline(true);
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={client}>
      <PlayerProfilePage />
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
});

describe("player profile reads", () => {
  it("says it couldn't load, with Try again, when the read fails: never 'private or unavailable'", async () => {
    profileAnswer = { data: null, error: { message: "TypeError: Failed to fetch" } };
    renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    // Try again reads again; the answer it gets is shown.
    profileAnswer = { data: PROFILE, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(2);
  });

  it("keeps the error up with Try again disabled while Try again's read is out", async () => {
    profileAnswer = { data: null, error: { message: "TypeError: Failed to fetch" } };
    renderPage();
    await screen.findByText(COULD_NOT_LOAD);
    const tryAgain = screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
    expect(tryAgain.disabled).toBe(false);
    let answer!: (a: QueryAnswer) => void;
    profileAnswer = new Promise<QueryAnswer>((r) => (answer = r));
    fireEvent.click(tryAgain);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
    expect(profileReads).toBe(2);
    await act(async () => answer({ data: PROFILE, error: null }));
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the skeleton while there is no answer (offline), and shows the answer once it comes", async () => {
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
    expect(screen.getByText("Open availability")).toBeTruthy();
    expect(screen.getByText("Weeknights after six")).toBeTruthy();
    expect(screen.queryByTestId("player-profile-loading")).toBeNull();
  });

  it("keeps the profile on screen when a later refresh fails: no error, no 'unavailable'", async () => {
    profileAnswer = { data: PROFILE, error: null };
    const { client } = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // The next read fails (a refocus, a reconnect or another screen asking for it again).
    profileAnswer = { data: null, error: { message: "TypeError: Failed to fetch" } };
    await act(() => client.invalidateQueries({ queryKey: ["player-profile"] }));
    // The page hears of the failed read on the next tick.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(profileReads).toBe(2);
    expect(client.getQueryState(["player-profile", "u1", "viewer"])?.status).toBe("error");
    expect(screen.getByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(COULD_NOT_LOAD)).toBeNull();
    expect(screen.queryByText(PRIVATE)).toBeNull();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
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
  });
});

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
    auth = { user: { id: "viewer" }, loading: false };
    rerenderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    expect(profileReads).toBe(1);
  });

  it("never shows one viewer's answer to the next one signed in: their own read decides", async () => {
    profileAnswer = { data: PROFILE, error: null };
    const { rerenderPage } = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: /Pat Player/ })).toBeTruthy();
    // Someone else signs in on this device; their read has not answered yet.
    let answer!: (a: QueryAnswer) => void;
    profileAnswer = new Promise<QueryAnswer>((r) => (answer = r));
    auth = { user: { id: "someone-else" }, loading: false };
    rerenderPage();
    expect(screen.getByTestId("player-profile-loading")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: /Pat Player/ })).toBeNull();
    // Under RLS they may not see this profile: no row.
    await act(async () => answer({ data: null, error: null }));
    await screen.findByText(PRIVATE);
    expect(screen.queryByText(/Pat Player/)).toBeNull();
    expect(profileReads).toBe(2);
  });
});
