// @vitest-environment jsdom
/**
 * /availability is the athlete's page; in Parent Mode it sends a guardian back to Home. Parent Mode rests on the
 * guardian check, whose reads now have a deadline: a check that failed or hung used to read as "not Parent Mode" once
 * the deadline passed, which showed a guardian the athlete's page and opened posting. A check with no answer now
 * shows an error with Try again: neither the page, nor the redirect, nor posting, whether or not the visit came to
 * post. So does a yes while the active profile is not known (the profile list did not load); while the list is still
 * loading after a yes, the page waits. A team, trainer or gym profile, or a managed child's session, is never Parent
 * Mode, so there the page shows as it does after a yes.
 * Rendered from the route with the real useParentMode and useIsGuardianAccount; Supabase, the user, the profile list,
 * the posting check, navigation and the page's own sheets and lists are stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

type Links = "hang" | { count: number | null; error: { message: string } | null };
const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: { compose: "" } as { compose: string },
  links: [] as Links[],
  linksCalls: 0,
  managed: false,
  active: { id: "player", kind: "player" } as { id: string; kind: string } | null,
  profilesLoading: false,
  askProfilesAgain: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => env.search,
  }),
  useNavigate: () => env.navigate,
  useLocation: () => ({ pathname: "/availability", searchStr: "" }),
  Navigate: ({ to }: { to: string }) => <p>Redirect to {to}</p>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { id: "u1", user_metadata: {}, app_metadata: env.managed ? { managed: true } : {} },
    loading: false,
  }),
}));
vi.mock("@/components/RequireAuth", () => ({
  withRequireAuth: (C: () => ReactNode) => C,
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({
    active: env.active,
    loading: env.profilesLoading,
    refetch: env.askProfilesAgain,
  }),
}));
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => ({
    canPost: true,
    canStartQuickPost: true,
    reason: null,
    missing: { name: false, sportLevel: false },
    loading: false,
  }),
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));
vi.mock("@/components/players/MineView", () => ({
  MineView: () => <section aria-label="Your posts, invitations and requests" />,
}));
vi.mock("@/components/availability/AvailabilityRequiredNotice", () => ({
  AvailabilityRequiredNotice: () => null,
}));
vi.mock("@/components/availability/QuickAvailabilitySheet", () => ({
  QuickAvailabilitySheet: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="I'm available sheet" /> : null,
}));
vi.mock("@/components/availability/PostAvailabilityDialog", () => ({
  PostAvailabilityDialog: () => <div role="dialog" aria-label="Full availability form" />,
}));
vi.mock("@/integrations/supabase/client", () => {
  const answer = (table: string, signal: AbortSignal | undefined): Promise<unknown> => {
    if (table === "profiles") {
      return Promise.resolve({ data: { account_type: "player" }, error: null });
    }
    if (table === "managed_accounts") return Promise.resolve({ data: null, count: 0, error: null });
    env.linksCalls += 1;
    const b = env.links.length > 1 ? env.links.shift()! : env.links[0]!;
    if (b !== "hang") return Promise.resolve({ data: null, ...b });
    return new Promise((resolve) =>
      signal?.addEventListener("abort", () =>
        resolve({ data: null, count: null, error: { message: "AbortError: aborted" } }),
      ),
    );
  };
  const from = (table: string) => {
    let signal: AbortSignal | undefined;
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "maybeSingle"]) b[m] = () => b;
    b.abortSignal = (s: AbortSignal) => ((signal = s), b);
    b.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      answer(table, signal).then(ok, bad);
    return b;
  };
  return { supabase: { from, auth: { updateUser: vi.fn() } } };
});

import { Route } from "@/routes/availability";
import { GUARDIAN_ACCOUNT_READ_DEADLINE_MS } from "@/components/child/GuardianProfileCard";

const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

const TITLE = "Couldn't load this page.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";
const KEY = ["is-guardian-account", "u1"];
const NO = { count: 0, error: null };
const YES = { count: 1, error: null };
const FAILED = { count: null, error: { message: "permission denied for table guardian_links" } };

let qc: QueryClient;
let view: ReturnType<typeof render>;
const tree = () => (
  <QueryClientProvider client={qc}>
    <Page />
  </QueryClientProvider>
);
function show() {
  qc = new QueryClient();
  view = render(tree());
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
const pageShown = () =>
  screen.queryByRole("region", { name: "Your posts, invitations and requests" }) !== null;
const sheetOpen = () => screen.queryByRole("dialog") !== null;
const redirected = () => screen.queryByText("Redirect to /feed") !== null;

/** Still asking: the page's skeleton, nothing else. */
function expectWaiting() {
  expect(document.querySelector('main[aria-busy="true"]')).not.toBeNull();
  expect(pageShown()).toBe(false);
  expect(sheetOpen()).toBe(false);
  expect(redirected()).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(env.navigate).not.toHaveBeenCalled();
}

/** No answer: an error with Try again; not the page, the redirect or posting, and the compose flag untouched. */
function expectUnknown() {
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain(TITLE);
  // The usual sentence itself, not ErrorState's default (which contains it).
  expect(within(alert).getByText(DESCRIPTION)).toBeTruthy();
  expect(alert.textContent).not.toContain("This didn't load.");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(document.body.textContent).not.toContain("permission denied");
  expect(document.body.textContent).not.toContain("AbortError");
  expect(pageShown()).toBe(false);
  expect(sheetOpen()).toBe(false);
  expect(redirected()).toBe(false);
  expect(env.navigate).not.toHaveBeenCalled();
}

/** Parent Mode does not apply: the athlete's page and posting, with no error and no redirect. */
function expectPageNotError() {
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(TITLE)).toBeNull();
  expect(pageShown()).toBe(true);
  expect(sheetOpen()).toBe(true);
  expect(redirected()).toBe(false);
  expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  env.navigate.mockReset();
  env.search = { compose: "quick" };
  env.links = [];
  env.linksCalls = 0;
  env.managed = false;
  env.active = { id: "player", kind: "player" };
  env.profilesLoading = false;
  env.askProfilesAgain.mockReset();
});
afterEach(() => {
  cleanup();
  qc?.clear();
  onlineManager.setOnline(true);
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
});

describe("/availability guardian check", () => {
  it("shows the page and opens posting once the check says no", async () => {
    env.links = [NO];
    show();
    expectWaiting();
    await advance(0);
    expect(pageShown()).toBe(true);
    expect(sheetOpen()).toBe(true);
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
  });

  it("sends a guardian back to Home, without posting, once the check says yes", async () => {
    env.links = [YES];
    show();
    await advance(0);
    expect(redirected()).toBe(true);
    expect(pageShown()).toBe(false);
    expect(sheetOpen()).toBe(false);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("shows an error, not the athlete's page or posting, when the check hangs past its deadline", async () => {
    env.links = ["hang"];
    show();
    await advance(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000 - 1);
    expectWaiting();
    await advance(1);
    expectUnknown();
    // Long after, still no guess.
    await advance(60_000);
    expectUnknown();
  });

  it("shows an error when the check fails; Try again asks again and then acts on the answer", async () => {
    env.links = [FAILED, FAILED, NO];
    show();
    await advance(1000);
    expectUnknown();
    expect(env.linksCalls).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(0);
    expect(env.linksCalls).toBe(3);
    expect(pageShown()).toBe(true);
    expect(sheetOpen()).toBe(true);
  });

  it("shows an error, not the athlete's page or posting, when the check fails on an ordinary visit", async () => {
    env.search = { compose: "" };
    env.links = [FAILED];
    show();
    await advance(1000 - 1);
    expectWaiting();
    await advance(1);
    expectUnknown();
    expect(env.linksCalls).toBe(2);
  });

  it("shows an error, not the athlete's page or posting, when the check hangs past its deadline on an ordinary visit", async () => {
    env.search = { compose: "" };
    env.links = ["hang"];
    show();
    await advance(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000 - 1);
    expectWaiting();
    await advance(1);
    expectUnknown();
    await advance(60_000);
    expectUnknown();
  });

  it.each([
    ["an ordinary visit", ""],
    ["a visit to post", "quick"],
  ])(
    "on %s, a yes with no active profile known shows an error, not the athlete's page or posting; Try again asks for the profile list again",
    async (_visit, compose) => {
      env.search = { compose };
      env.active = null;
      env.links = [YES];
      show();
      await advance(0);
      expect(qc.getQueryState(KEY)?.data).toBe(true);
      expectUnknown();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(env.askProfilesAgain).toHaveBeenCalledTimes(1);
      await advance(0);
      // The list answers with the player profile: Parent Mode, so back to Home, still without posting.
      env.active = { id: "player", kind: "player" };
      view.rerender(tree());
      await advance(0);
      expect(redirected()).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(pageShown()).toBe(false);
      expect(sheetOpen()).toBe(false);
      expect(env.navigate).not.toHaveBeenCalled();
    },
  );

  it("waits, with neither the page nor posting, after a yes while the profile list is still loading", async () => {
    env.active = null;
    env.profilesLoading = true;
    env.links = [YES];
    show();
    await advance(0);
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expectWaiting();
    await advance(60_000);
    expectWaiting();
    // The list answers with the player profile: Parent Mode, so back to Home, still without posting.
    env.profilesLoading = false;
    env.active = { id: "player", kind: "player" };
    view.rerender(tree());
    await advance(0);
    expect(redirected()).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(pageShown()).toBe(false);
    expect(sheetOpen()).toBe(false);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it.each(["team", "trainer", "gym"])(
    "with a %s profile active, Parent Mode never applies: the page shows after a failed check, as after a yes",
    async (kind) => {
      env.active = { id: kind, kind };
      env.links = [FAILED, FAILED, YES];
      show();
      await advance(1000);
      expect(env.linksCalls).toBe(2);
      expect(qc.getQueryState(KEY)?.status).toBe("error");
      expectPageNotError();
      await act(async () => {
        await qc.refetchQueries({ queryKey: KEY });
      });
      expect(env.linksCalls).toBe(3);
      expect(qc.getQueryState(KEY)?.data).toBe(true);
      expectPageNotError();
    },
  );

  it("in a managed child's session, Parent Mode never applies: the page shows after a failed check, as after a yes", async () => {
    env.managed = true;
    env.links = [FAILED, FAILED, YES];
    show();
    await advance(1000);
    expect(env.linksCalls).toBe(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expectPageNotError();
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
    });
    expect(env.linksCalls).toBe(3);
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expectPageNotError();
  });

  it("waits, with neither the page nor the error, while the check is held offline", async () => {
    onlineManager.setOnline(false);
    env.links = [NO];
    show();
    await advance(60_000);
    expectWaiting();
  });
});
