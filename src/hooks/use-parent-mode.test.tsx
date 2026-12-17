// @vitest-environment jsdom
/**
 * Parent Mode (useParentMode) rests on the guardian check, whose reads now have a deadline and whose failures are
 * errors rather than "not a guardian". While the check is still asking (offline included) it is `loading`; once it
 * failed (an error, or no answer within its deadline) it is `isError`, Parent Mode not known, with `refetch` to ask
 * again; a page that must not guess (/availability) shows an error then rather than the athlete's page. isParentMode
 * is false until the answer is yes. A Parent Mode already known stays while a later refresh fails. A team, trainer or
 * gym profile, or a managed child's session, is never Parent Mode, so there a failed check is not an error; with the
 * player profile, or no active profile known, it is. Real useIsGuardianAccount; Supabase, the user and the profile
 * list are stubbed.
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
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { id: "u1", user_metadata: {}, app_metadata: env.managed ? { managed: true } : {} },
    loading: false,
  }),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ active: env.active, loading: false }),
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
  const { result } = renderHook(() => useParentMode(), { wrapper });
  return {
    get current() {
      const { isParentMode, loading, isError } = result.current;
      return { isParentMode, loading, isError };
    },
    refetch: () => result.current.refetch(),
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
