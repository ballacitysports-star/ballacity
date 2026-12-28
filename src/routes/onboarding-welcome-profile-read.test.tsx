// @vitest-environment jsdom
/**
 * Profile setup, rendered with the real store, autosave and save: no form until the saved profile is read (an empty
 * one would be saved over it), and this device keeps a copy only of what the server accepted.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Basics = { name: string; bio: string };
const env = vi.hoisted(() => ({
  user: { id: "me", email: "sam.local@example.test", user_metadata: {} },
  row: null as Record<string, unknown> | null,
  readError: null as unknown,
  writeError: null as unknown,
  writes: [] as Record<string, unknown>[],
  basics: null as null | { value: Basics; onChange: (patch: Partial<Basics>) => void },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/lib/player-stats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/player-stats")>()),
  usePlayerActivityStats: () => ({ data: undefined }),
}));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false }),
}));
vi.mock("@/lib/account-type", () => ({
  useAccountType: () => ({ accountType: "player", loading: false, refetch: vi.fn() }),
}));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({
  ProfileBasicsFields: (props: NonNullable<typeof env.basics>) => {
    env.basics = props;
    return null;
  },
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: env.readError ? null : env.row, error: env.readError }),
        upsert: async (value: Record<string, unknown>) => {
          env.writes.push(value);
          return { error: env.writeError };
        },
      };
      return query;
    },
    rpc: async () => ({ data: null, error: null }),
    auth: { getSession: async () => ({ data: { session: null }, error: null }) },
  },
}));

import { Route } from "@/routes/onboarding.welcome";

const Welcome = (Route as unknown as { options: { component: () => ReactNode } }).options.component;
const KEY = "openrun.profile.v2.me";

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Welcome />
    </QueryClientProvider>,
  );
  await advance(0);
}
async function change(patch: Partial<Basics>) {
  act(() => env.basics!.onChange(patch));
  await advance(1000);
}
const storedCopy = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");

beforeEach(async () => {
  // Loaded once with real timers, so a save never waits on a module.
  await import("@/lib/profile-payload");
  vi.useFakeTimers();
  window.localStorage.clear();
  Object.assign(env, { row: null, readError: null, writeError: null, writes: [], basics: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("profile setup and the saved profile", () => {
  it("shows no form when the saved profile could not be loaded, and Try again fills it", async () => {
    env.readError = { message: "permission denied for table profiles" };
    await open();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your profile.");
    expect(document.body.textContent).not.toContain("permission denied");
    expect(env.basics).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();

    env.readError = null;
    env.row = { display_name: "Saved Name", bio: "Saved bio" };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(5000);
    expect(env.basics!.value).toMatchObject({ name: "Saved Name", bio: "Saved bio" });
    expect(env.writes).toEqual([]);
  });

  it("opens for a member without a row, and keeps a copy once the save is accepted", async () => {
    await open();
    expect(env.basics!.value.name).toBe("sam.local");
    await change({ name: "Sam" });
    expect(env.writes).toHaveLength(1);
    expect(env.writes[0]).toMatchObject({ id: "me", display_name: "Sam" });
    expect(storedCopy()).toMatchObject({ name: "Sam", username: "@sam.local" });
  });

  it("leaves no copy on this device after a refused save", async () => {
    env.writeError = { message: "minor_handle_unsafe" };
    await open();
    await change({ name: "Sam" });
    expect(env.writes).toHaveLength(1);
    expect(storedCopy()).toBeNull();
  });
});
