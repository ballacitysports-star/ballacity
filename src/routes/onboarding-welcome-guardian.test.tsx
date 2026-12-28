// @vitest-environment jsdom
/**
 * The setup wizard (/onboarding/welcome) sends a parent to Add your child instead of the athlete setup. The guardian
 * check behind that used to take a failed read for "not a guardian", which opened the athlete setup for a parent;
 * its reads now have a deadline and a failure is an error, so a player setup with an unknown answer shows the page's
 * own "We couldn't load your account" with Try again. Only the player setup waits on the check: a team, trainer or gym
 * setup, and an account type that did not load, never do (offline included). Every setup needs the stored profile, so
 * offline a team's says the same. Rendered from the route with the real useIsGuardianAccount; Supabase, the user and the
 * account-type read are stubbed, and the setup frame (OnboardingShell) is a stub that shows its title, and its content
 * only when it has no step counter (the error page), so the wizard's steps stay out of this test.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

type Links = "hang" | { count: number | null; error: { message: string } | null };
const env = vi.hoisted(() => ({
  nav: vi.fn(),
  refetchType: vi.fn(),
  type: "player" as string | null,
  links: [] as Links[],
  linksCalls: 0,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => env.nav,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u1", user_metadata: {} }, loading: false }),
}));
vi.mock("@/lib/account-type", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-type")>()),
  useAccountType: () => ({ accountType: env.type, loading: false, refetch: env.refetchType }),
}));
vi.mock("@/hooks/use-autosave", () => ({ useAutosave: () => ({ status: "idle" }) }));
vi.mock("@/components/onboarding/OnboardingShell", () => ({
  OnboardingShell: (p: { title: ReactNode; step?: number; children: ReactNode }) => (
    <div>
      <h1>{p.title}</h1>
      {p.step === undefined ? p.children : null}
    </div>
  ),
}));
vi.mock("@/integrations/supabase/client", () => {
  const answer = (table: string, signal: AbortSignal | undefined): Promise<unknown> => {
    if (table === "profiles") {
      return Promise.resolve({
        data: { account_type: "player", display_name: "Sam", avatar_visibility: "public" },
        error: null,
      });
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
  const subscription = { unsubscribe() {} };
  return {
    supabase: {
      from,
      // The member's own date of birth.
      rpc: () => ({ abortSignal: async () => ({ data: null, error: null }) }),
      auth: {
        onAuthStateChange: () => ({ data: { subscription } }),
        getSession: async () => ({ data: { session: null }, error: null }),
        updateUser: vi.fn(),
      },
    },
  };
});

import { Route } from "@/routes/onboarding.welcome";
import { GUARDIAN_ACCOUNT_READ_DEADLINE_MS } from "@/components/child/GuardianProfileCard";

const Welcome = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

const FAILED_TITLE = { name: "We couldn't load your account" };
const WIZARD = { name: "Set up your profile" };
const NO = { count: 0, error: null };
const FAILED = { count: null, error: { message: "permission denied for table guardian_links" } };

let qc: QueryClient;
function show() {
  qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <Welcome />
    </QueryClientProvider>,
  );
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
const shown = (name: { name: string }) => screen.queryByRole("heading", name) !== null;
const sentToAddChild = () =>
  env.nav.mock.calls.some(([to]) => (to as { to?: string }).to === "/players/add");

/** Neither the athlete setup nor Add your child: the page says it could not tell, with Try again. */
function expectUnknown() {
  expect(shown(FAILED_TITLE)).toBe(true);
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(shown(WIZARD)).toBe(false);
  expect(sentToAddChild()).toBe(false);
  expect(document.body.textContent).not.toContain("permission denied");
}

beforeEach(() => {
  vi.useFakeTimers();
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  env.nav.mockReset();
  env.refetchType.mockReset();
  env.type = "player";
  env.links = [];
  env.linksCalls = 0;
});
afterEach(() => {
  cleanup();
  qc?.clear();
  onlineManager.setOnline(true);
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
});

describe("/onboarding/welcome guardian check", () => {
  it("opens the athlete setup once the check says no", async () => {
    env.links = [NO];
    show();
    expect(shown(WIZARD)).toBe(false);
    await advance(0);
    expect(shown(WIZARD)).toBe(true);
    expect(sentToAddChild()).toBe(false);
  });

  it("sends a parent to Add your child, never the athlete setup", async () => {
    env.links = [{ count: 1, error: null }];
    show();
    await advance(0);
    expect(env.nav).toHaveBeenCalledWith({
      to: "/players/add",
      search: { from: "onboarding" },
      replace: true,
    });
    expect(shown(WIZARD)).toBe(false);
  });

  it("says it could not load the account, not the athlete setup, when the check fails; Try again asks again", async () => {
    env.links = [FAILED, FAILED, NO];
    show();
    await advance(1000);
    expectUnknown();
    expect(env.linksCalls).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(0);
    expect(env.linksCalls).toBe(3);
    // The account type had answered: only the guardian check is asked again.
    expect(env.refetchType).not.toHaveBeenCalled();
    expect(shown(WIZARD)).toBe(true);
  });

  it("says it could not load the account when the check hangs past its deadline", async () => {
    env.links = ["hang"];
    show();
    await advance(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000 - 1);
    expect(screen.getByRole("status").textContent).toContain("Loading your account…");
    expect(shown(WIZARD)).toBe(false);
    await advance(1);
    expectUnknown();
  });

  it("waits while the check is held offline, with neither setup", async () => {
    onlineManager.setOnline(false);
    env.links = [NO];
    show();
    await advance(60_000);
    expect(screen.getByRole("status").textContent).toContain("Loading your account…");
    expect(shown(WIZARD)).toBe(false);
    expect(sentToAddChild()).toBe(false);
  });

  it("opens a team setup whatever the guardian check says: it only decides the player setup", async () => {
    env.type = "team";
    env.links = [FAILED];
    show();
    await advance(1000);
    expect(shown(WIZARD)).toBe(true);
    expect(shown(FAILED_TITLE)).toBe(false);
  });

  it("opens a team setup without waiting on the guardian check", async () => {
    env.type = "team";
    env.links = ["hang"];
    show();
    await advance(0);
    expect(shown(WIZARD)).toBe(true);
    await advance(60_000);
    expect(shown(WIZARD)).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says it could not load the account for a team setup while offline, and opens it by itself later", async () => {
    env.type = "team";
    onlineManager.setOnline(false);
    env.links = ["hang"];
    show();
    await advance(0);
    expectUnknown();
    await advance(60_000);
    expectUnknown();
    expect(env.linksCalls).toBe(0);
    onlineManager.setOnline(true);
    await advance(0);
    expect(shown(WIZARD)).toBe(true);
  });

  it("says it could not load the account, not a loader, when the type did not load while offline", async () => {
    env.type = null;
    onlineManager.setOnline(false);
    env.links = [NO];
    show();
    await advance(60_000);
    expectUnknown();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("asks both again on Try again when the type did not load and the guardian check failed", async () => {
    env.type = null;
    env.links = [FAILED, FAILED, NO];
    show();
    await advance(1000);
    expectUnknown();
    expect(env.linksCalls).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(env.refetchType).toHaveBeenCalledTimes(1);
    await advance(0);
    expect(env.linksCalls).toBe(3);
  });

  it("still asks the account type again when that is what failed", async () => {
    env.type = null;
    env.links = [NO];
    show();
    await advance(0);
    expect(shown(FAILED_TITLE)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(env.refetchType).toHaveBeenCalledTimes(1);
    await advance(0);
    expect(env.linksCalls).toBe(1);
  });
});
