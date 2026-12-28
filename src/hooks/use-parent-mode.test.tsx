// @vitest-environment jsdom
/**
 * Parent Mode (useParentMode) rests on the guardian check, whose reads now have a deadline and whose failures are
 * errors rather than "not a guardian". While the check is still asking (offline included) it is `loading`; once it
 * failed (an error, or no answer within its deadline) it is `isError`, Parent Mode not known, with `refetch` to ask
 * again; a page that must not guess (/availability) shows an error then rather than the athlete's page. isParentMode
 * is false until the answer is yes. A Parent Mode already known stays while a later refresh fails. A team, trainer or
 * gym profile, or a managed child's session, is never Parent Mode, so there a failed check is not an error; with the
 * player profile, or no active profile known, it is. A yes while no active profile is known (the profile list did not
 * load) is not known either: an error, with `refetch` asking for the profile list again. Real useIsGuardianAccount;
 * Supabase, the user and the profile list are stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

type Links = "hang" | { count: number | null; error: { message: string } | null };
const env = vi.hoisted(() => ({
  links: [] as Links[],
  managed: false,
  active: null as { id: string; kind: string } | null,
  profilesLoading: false,
  askProfilesAgain: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { id: "u1", user_metadata: {}, app_metadata: env.managed ? { managed: true } : {} },
    loading: false,
  }),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({
    active: env.active,
    loading: env.profilesLoading,
    refetch: env.askProfilesAgain,
  }),
}));
vi.mock("@/integrations/supabase/client", () => {
  const answer = (table: string, signal: AbortSignal | undefined): Promise<unknown> => {
    if (table === "profiles") {
      return Promise.resolve({ data: { account_type: "player" }, error: null });
    }
    if (table === "managed_accounts") return Promise.resolve({ data: null, count: 0, error: null });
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

import { useParentMode } from "./use-parent-mode";
import { GUARDIAN_ACCOUNT_READ_DEADLINE_MS } from "@/components/child/GuardianProfileCard";

const KEY = ["is-guardian-account", "u1"];
const YES = { count: 1, error: null };
const FAILED = { count: null, error: { message: "boom" } };

let qc: QueryClient;
function mount() {
  qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result, rerender } = renderHook(() => useParentMode(), { wrapper });
  return {
    rerender,
    get current() {
      const { isParentMode, loading, isError } = result.current;
      return { isParentMode, loading, isError };
    },
    refetch: () => result.current.refetch(),
    /** Whether Me is known to list this member's own games under Upcoming. */
    get upcomingOnMe() {
      return result.current.upcomingOnMe;
    },
  };
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  env.links = [];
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

describe("useParentMode", () => {
  it("is Parent Mode for a guardian's player profile once the check says yes", async () => {
    env.links = [YES];
    const result = mount();
    expect(result.current).toEqual({ isParentMode: false, loading: true, isError: false });
    await advance(0);
    expect(result.current).toEqual({ isParentMode: true, loading: false, isError: false });
  });

  it("is not Parent Mode once the check says no", async () => {
    env.links = [{ count: 0, error: null }];
    const result = mount();
    await advance(0);
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
  });

  it("says the check failed (not known, not Parent Mode) when it fails; refetch asks again", async () => {
    env.links = [FAILED, FAILED, YES];
    const result = mount();
    await advance(1000 - 1);
    expect(result.current).toEqual({ isParentMode: false, loading: true, isError: false });
    await advance(1);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: true });
    await act(async () => {
      result.refetch();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toEqual({ isParentMode: true, loading: false, isError: false });
  });

  it("still says the check failed when the active profile is not known", async () => {
    env.active = null;
    env.links = [FAILED];
    const result = mount();
    await advance(1000);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: true });
  });

  it("says Parent Mode is not known after a yes when the active profile is not known; refetch asks for the profile list again", async () => {
    env.active = null;
    env.links = [YES];
    const result = mount();
    await advance(0);
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: true });
    act(() => result.refetch());
    expect(env.askProfilesAgain).toHaveBeenCalledTimes(1);
    // The list answers with the player profile.
    env.active = { id: "player", kind: "player" };
    result.rerender();
    expect(result.current).toEqual({ isParentMode: true, loading: false, isError: false });
    // With the active profile known, asking again asks the guardian check only.
    act(() => result.refetch());
    expect(env.askProfilesAgain).toHaveBeenCalledTimes(1);
  });

  it("is loading, not an error, after a yes while the profile list is still loading", async () => {
    env.active = null;
    env.profilesLoading = true;
    env.links = [YES];
    const result = mount();
    await advance(0);
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expect(result.current).toEqual({ isParentMode: false, loading: true, isError: false });
  });

  it("is not Parent Mode and not an error after a no when the active profile is not known", async () => {
    env.active = null;
    env.links = [{ count: 0, error: null }];
    const result = mount();
    await advance(0);
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
  });

  it("in a managed child's session, a yes with no active profile known is not an error", async () => {
    env.managed = true;
    env.active = null;
    env.links = [YES];
    const result = mount();
    await advance(0);
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
  });

  it.each(["team", "trainer", "gym"])(
    "with a %s profile active, Parent Mode never applies: a failed check reads the same as a yes",
    async (kind) => {
      env.active = { id: kind, kind };
      env.links = [FAILED, FAILED, YES];
      const result = mount();
      await advance(1000);
      expect(qc.getQueryState(KEY)?.status).toBe("error");
      expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
      await act(async () => {
        result.refetch();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(qc.getQueryState(KEY)?.data).toBe(true);
      expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
    },
  );

  it("in a managed child's session, Parent Mode never applies: a failed check reads the same as a yes", async () => {
    env.managed = true;
    env.links = [FAILED, FAILED, YES];
    const result = mount();
    await advance(1000);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
    await act(async () => {
      result.refetch();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(qc.getQueryState(KEY)?.data).toBe(true);
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: false });
  });

  it("says the check failed (not known, not Parent Mode) when it hangs past its deadline", async () => {
    env.links = ["hang"];
    const result = mount();
    await advance(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000 - 1);
    expect(result.current).toEqual({ isParentMode: false, loading: true, isError: false });
    await advance(1);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(result.current).toEqual({ isParentMode: false, loading: false, isError: true });
  });

  it("is loading, not decided, while the check is held offline", async () => {
    onlineManager.setOnline(false);
    env.links = [YES];
    const result = mount();
    await advance(60_000);
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(result.current).toEqual({ isParentMode: false, loading: true, isError: false });
    await act(async () => {
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toEqual({ isParentMode: true, loading: false, isError: false });
  });

  describe("upcomingOnMe: whether Me is known to list the member's own games", () => {
    const NO = { count: 0, error: null };

    it("is yes only once the guardian check has said no, for the player profile", async () => {
      env.links = [NO];
      const result = mount();
      // Still asking: not known, so nothing is promised yet.
      expect(result.upcomingOnMe).toBe(false);
      await advance(0);
      expect(result.upcomingOnMe).toBe(true);
    });

    it("is no for a guardian's account", async () => {
      env.links = [YES];
      const result = mount();
      await advance(0);
      expect(result.upcomingOnMe).toBe(false);
    });

    it("is no when the guardian check failed: a guardian's Me has no such list", async () => {
      env.links = [FAILED];
      const result = mount();
      await advance(1000);
      expect(result.current.isError).toBe(true);
      expect(result.upcomingOnMe).toBe(false);
    });

    it.each(["team", "trainer", "gym"])(
      "is no while a %s profile is in use: Me shows that profile",
      async (kind) => {
        env.active = { id: `${kind}:1`, kind };
        env.links = [NO];
        const result = mount();
        await advance(0);
        expect(result.upcomingOnMe).toBe(false);
      },
    );

    it("is no while the profile in use is not known", async () => {
      env.active = null;
      env.links = [NO];
      const result = mount();
      await advance(0);
      expect(result.upcomingOnMe).toBe(false);
    });
  });

  it("stays in Parent Mode when a later refresh fails", async () => {
    env.links = [YES, FAILED];
    const result = mount();
    await advance(0);
    expect(result.current.isParentMode).toBe(true);
    await act(async () => {
      const refreshed = qc.refetchQueries({ queryKey: KEY });
      await vi.advanceTimersByTimeAsync(1000);
      await refreshed;
    });
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(result.current).toEqual({ isParentMode: true, loading: false, isError: false });
  });
});
