// @vitest-environment jsdom
/**
 * The Profile tab (/profile) runs the guardian check before it shows anything: a guardian goes to the Parent Center,
 * anyone else sees their profile. The check used to have no deadline and took a failed read for "not a guardian", so
 * the tab could sit on a bare spinner for as long as a read hung. Rendered from the route itself with the real
 * ProfileGuardianGate and useIsGuardianAccount; Supabase, the signed-in user, navigation and the profile views are
 * stubbed. A team profile is active, so the view the tab would show is a stub that is easy to see (or not see); the
 * player profile is the same branch (checked against the source at the end).
 */
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  /** guardian_links' behaviour; the other two reads answer "no". */
  links: [] as Array<"hang" | { count: number | null; error: { message: string } | null }>,
  linksCalls: 0,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => env.navigate,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u1", user_metadata: {} }, loading: false }),
  getCurrentUser: () => null,
  signOut: vi.fn(),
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
  const subscription = { unsubscribe() {} };
  return {
    supabase: {
      from,
      auth: {
        onAuthStateChange: () => ({ data: { subscription } }),
        getSession: async () => ({ data: { session: null }, error: null }),
        updateUser: vi.fn(),
      },
    },
  };
});
vi.mock("@/components/public/PreviewGate", () => ({
  PreviewGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/lib/account-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-profiles")>()),
  useMyProfiles: () => ({
    active: { id: "team:t1", kind: "team", name: "Night Owls" },
    loading: false,
  }),
}));
vi.mock("@/components/profile/ActiveProfileView", () => ({
  ActiveProfileView: () => <h2>Night Owls profile</h2>,
}));
vi.mock("@/components/ProfileSwitcher", () => ({ ProfileSwitcher: () => null }));

import { Route } from "@/routes/_tabs.profile";
import { GUARDIAN_ACCOUNT_READ_DEADLINE_MS } from "@/components/child/GuardianProfileCard";

const ProfileTab = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const TITLE = "Couldn't load your profile.";
const VIEW = { name: "Night Owls profile" };
const NO = { count: 0, error: null };
const FAILED = { count: null, error: { message: "permission denied for table guardian_links" } };

let qc: QueryClient;
function show() {
  qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <ProfileTab />
    </QueryClientProvider>,
  );
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
const viewShown = () => screen.queryByRole("heading", VIEW) !== null;

beforeEach(() => {
  vi.useFakeTimers();
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  env.navigate.mockReset();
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

describe("/profile guardian check", () => {
  it("shows the profile once the check says no", async () => {
    env.links = [NO];
    show();
    expect(viewShown()).toBe(false);
    await advance(0);
    expect(viewShown()).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("sends a guardian to /parent, never the profile", async () => {
    env.links = [{ count: 2, error: null }];
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(viewShown()).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again, not the profile or the redirect, when a read fails", async () => {
    env.links = [FAILED];
    show();
    await advance(1000);
    expect(env.linksCalls).toBe(2);
    expect(screen.getByRole("alert").textContent).toContain(TITLE);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("permission denied");
    expect(viewShown()).toBe(false);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("shows the error, not a spinner without end, when a read hangs past its deadline", async () => {
    env.links = ["hang"];
    show();
    await advance(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000 - 1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(viewShown()).toBe(false);
    await advance(1);
    expect(screen.getByRole("alert").textContent).toContain(TITLE);
    expect(viewShown()).toBe(false);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("waits, with neither the profile nor the redirect, while the check is held offline", async () => {
    onlineManager.setOnline(false);
    env.links = [NO];
    show();
    await advance(60_000);
    expect(env.linksCalls).toBe(0);
    expect(viewShown()).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("puts both of the tab's views, the player profile included, behind the check", () => {
    const src = readFileSync("src/routes/_tabs.profile.tsx", "utf8");
    const body = src.slice(
      src.indexOf("function ProfileRoute()"),
      src.indexOf("function PlayerProfile()"),
    );
    expect(body).toMatch(
      /<ProfileGuardianGate>[\s\S]*<ActiveProfileView profile=\{active\} \/>[\s\S]*<PlayerProfile \/>[\s\S]*<\/ProfileGuardianGate>/,
    );
    // The page asks nothing of the guardian check itself: the gate is the only way in.
    expect(src).not.toContain("useIsGuardianAccount");
    expect(src.match(/to: "\/parent"/g)).toBeNull();
  });
});
