// @vitest-environment jsdom
/**
 * The Profile tab's guardian check (ProfileGuardianGate, with the real useIsGuardianAccount; only Supabase, the
 * signed-in user and navigation are stubbed). The check used to wait on three reads (profiles, managed_accounts,
 * guardian_links) with no deadline, and took a failed read for "not a guardian", so a stalled read left a member on a
 * bare spinner for as long as it hung, and a failed one could show a parent the player profile. Each read now has a
 * deadline, a failed or timed-out read fails the check, and the tab then shows an error with Try again: never the
 * player profile and never the /parent redirect on an unknown answer. Real answers are unchanged.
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

type Table = "profiles" | "managed_accounts" | "guardian_links";
type Result = { data: unknown; count: number | null; error: { message: string } | null };
/** How a read behaves: an answer, a failure, a wait that ends only when its request is aborted (as PostgREST's
 * client does), or a wait that never ends at all (a stall before the request goes out). */
type Behaviour = Result | "hang" | "stall";

const env = vi.hoisted(() => ({
  user: { id: "u1", user_metadata: {} as Record<string, unknown> },
  navigate: vi.fn(),
  updateUser: vi.fn(),
  behaviours: {} as Record<string, Array<unknown>>,
  calls: {} as Record<string, number>,
  signals: {} as Record<string, AbortSignal[]>,
  filters: {} as Record<string, string[]>,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => env.navigate }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => {
  const run = (table: string, signal: AbortSignal | undefined): Promise<unknown> => {
    env.calls[table] = (env.calls[table] ?? 0) + 1;
    const queue = env.behaviours[table] ?? [];
    const b = (queue.length > 1 ? queue.shift() : queue[0]) as Behaviour | undefined;
    if (b === undefined) throw new Error(`no behaviour for ${table}`);
    if (b === "stall") return new Promise(() => {});
    if (b === "hang") {
      return new Promise((resolve) => {
        const aborted = () =>
          resolve({
            data: null,
            count: null,
            error: { message: "AbortError: signal is aborted without reason" },
          });
        if (signal?.aborted) aborted();
        else signal?.addEventListener("abort", aborted, { once: true });
      });
    }
    return Promise.resolve(b);
  };
  const from = (table: string) => {
    let signal: AbortSignal | undefined;
    const filters: string[] = [];
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.eq = (col: string, v: unknown) => (filters.push(`${col}=${String(v)}`), b);
    b.neq = (col: string, v: unknown) => (filters.push(`${col}!=${String(v)}`), b);
    b.maybeSingle = () => b;
    b.abortSignal = (s: AbortSignal) => {
      signal = s;
      (env.signals[table] ??= []).push(s);
      return b;
    };
    b.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => {
      env.filters[table] = filters;
      return run(table, signal).then(ok, bad);
    };
    return b;
  };
  return { supabase: { from, auth: { updateUser: (a: unknown) => env.updateUser(a) } } };
});

import { ProfileGuardianGate } from "./ProfileGuardianGate";
import { GUARDIAN_ACCOUNT_READ_DEADLINE_MS } from "@/components/child/GuardianProfileCard";

const KEY = ["is-guardian-account", "u1"];
const TITLE = "Couldn't load your profile.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";
const RAW = "permission denied for table";
const TABLES: Table[] = ["profiles", "managed_accounts", "guardian_links"];

const ok = (t: Table, yes = false): Result =>
  t === "profiles"
    ? { data: { account_type: yes ? "parent" : "player" }, count: null, error: null }
    : { data: null, count: yes ? 1 : 0, error: null };
const failed: Result = { data: null, count: null, error: { message: `${RAW} guardian_links` } };

/** Every read answers "no" unless told otherwise. */
function reads(overrides: Partial<Record<Table, Behaviour[]>> = {}) {
  for (const t of TABLES) env.behaviours[t] = overrides[t] ?? [ok(t)];
}

let qc: QueryClient;
let container: HTMLElement;
function show(child: ReactNode = <h2>Upcoming</h2>) {
  // The app's own client (src/router.tsx) has no defaults; the hook sets its own retry.
  qc = new QueryClient();
  ({ container } = render(
    <QueryClientProvider client={qc}>
      <ProfileGuardianGate>{child}</ProfileGuardianGate>
    </QueryClientProvider>,
  ));
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const spinner = () => container.querySelector(".animate-spin");
const profileShown = () => screen.queryByRole("heading", { name: "Upcoming" }) !== null;

/** Neither the profile nor the redirect: the tab is waiting. */
function expectWaiting() {
  expect(spinner()).not.toBeNull();
  expect(profileShown()).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(env.navigate).not.toHaveBeenCalled();
}

/** Neither the profile nor the redirect: the tab says the check failed and offers Try again. */
function expectFailed() {
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain(TITLE);
  // The usual sentence itself, not ErrorState's default (which contains it).
  expect(within(alert).getByText(DESCRIPTION)).toBeTruthy();
  expect(alert.textContent).not.toContain("This didn't load.");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(document.body.textContent).not.toContain(RAW);
  expect(document.body.textContent).not.toContain("AbortError");
  expect(profileShown()).toBe(false);
  expect(spinner()).toBeNull();
  expect(env.navigate).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers();
  // React Query tells the component on a later task by default, which a fake clock counts as a millisecond later;
  // a microtask keeps the deadlines below exact to the millisecond.
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  env.user = { id: "u1", user_metadata: {} };
  env.navigate.mockReset();
  env.updateUser.mockReset();
  env.behaviours = {};
  env.calls = {};
  env.signals = {};
  env.filters = {};
  try {
    window.localStorage.clear();
  } catch {
    /* ignore */
  }
});
afterEach(() => {
  cleanup();
  qc?.clear();
  onlineManager.setOnline(true);
  notifyManager.setScheduler(defaultScheduler);
  vi.useRealTimers();
});

describe("ProfileGuardianGate", () => {
  it("shows the profile, with no redirect, once every read says no", async () => {
    reads();
    show();
    expectWaiting();
    await advance(0);
    expect(profileShown()).toBe(true);
    expect(spinner()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
    // The same three reads as before, each for this member only and each with an abort signal of its own.
    expect(env.filters).toEqual({
      profiles: ["id=u1"],
      managed_accounts: ["managed_by=u1"],
      guardian_links: ["parent_user_id=u1", "status!=revoked"],
    });
    for (const t of TABLES) {
      expect(env.calls[t]).toBe(1);
      expect(env.signals[t]).toHaveLength(1);
      expect(env.signals[t]![0]!.aborted).toBe(false);
    }
  });

  it.each([
    ["answers no", {}, 0, 1],
    ["fails", { guardian_links: [failed] }, 1000, 2],
  ] as Array<[string, Partial<Record<Table, Behaviour[]>>, number, number]>)(
    "leaves no abort listener behind, on React Query's signal or the check's own, once the check %s",
    async (_, overrides, wait, attempts) => {
      const add = vi.spyOn(AbortSignal.prototype, "addEventListener");
      const remove = vi.spyOn(AbortSignal.prototype, "removeEventListener");
      try {
        reads(overrides);
        show();
        await advance(wait);
        if (attempts === 1) expect(profileShown()).toBe(true);
        else expectFailed();
        expect(env.calls.guardian_links).toBe(attempts);
        // Listeners for "abort" on any signal but the reads' own (which the stubbed client never listens to here).
        const perRead = new Set<unknown>(TABLES.flatMap((t) => env.signals[t] ?? []));
        const abortListeners = (spy: typeof add) =>
          spy.mock.calls.flatMap((call, i) => {
            const target = spy.mock.contexts[i];
            return call[0] === "abort" && !perRead.has(target) ? [{ target, fn: call[1] }] : [];
          });
        const added = abortListeners(add);
        const removed = abortListeners(remove);
        // Each attempt adds one on React Query's signal (cancelling the check cancels its reads), and one per read on
        // the attempt's own signal.
        const perTarget = new Map<unknown, number>();
        for (const { target } of added) perTarget.set(target, (perTarget.get(target) ?? 0) + 1);
        const counts = [...perTarget.values()];
        expect(counts.filter((n) => n === TABLES.length)).toHaveLength(attempts);
        expect(counts.reduce((a, b) => a + b, 0)).toBe(attempts * (TABLES.length + 1));
        const leftOver = added.filter(
          ({ target, fn }) => !removed.some((r) => r.target === target && r.fn === fn),
        );
        expect(leftOver).toHaveLength(0);
      } finally {
        add.mockRestore();
        remove.mockRestore();
      }
    },
  );

  it.each(TABLES)("sends a guardian to /parent, never the profile, when %s says yes", async (t) => {
    reads({ [t]: [ok(t, true)] });
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(profileShown()).toBe(false);
    expect(spinner()).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends a member who chose Parent / Guardian at sign-up to /parent without a read", async () => {
    env.user = { id: "u1", user_metadata: { is_guardian: true } };
    reads();
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(profileShown()).toBe(false);
    expect(env.calls).toEqual({});
  });

  it("saves a pending Parent / Guardian choice, then forgets it on this device, and goes to /parent", async () => {
    window.localStorage.setItem("ballacity.pending_guardian", "1");
    env.updateUser.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    reads();
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(profileShown()).toBe(false);
    expect(env.updateUser).toHaveBeenCalledWith({ data: { is_guardian: true } });
    expect(window.localStorage.getItem("ballacity.pending_guardian")).toBeNull();
    expect(env.calls).toEqual({});
  });

  it("sends a pending Parent / Guardian choice to /parent even when saving it never answers, and keeps it to save next time", async () => {
    window.localStorage.setItem("ballacity.pending_guardian", "1");
    env.updateUser.mockReturnValue(new Promise(() => {}));
    reads();
    show();
    await advance(GUARDIAN_ACCOUNT_READ_DEADLINE_MS - 1);
    expectWaiting();
    await advance(1);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(profileShown()).toBe(false);
    expect(env.updateUser).toHaveBeenCalledWith({ data: { is_guardian: true } });
    expect(window.localStorage.getItem("ballacity.pending_guardian")).toBe("1");
  });

  it("keeps a pending Parent / Guardian choice to save next time when saving it fails, and goes to /parent", async () => {
    window.localStorage.setItem("ballacity.pending_guardian", "1");
    env.updateUser.mockResolvedValue({ data: { user: null }, error: { message: "network" } });
    reads();
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledWith({ to: "/parent", replace: true });
    expect(profileShown()).toBe(false);
    expect(window.localStorage.getItem("ballacity.pending_guardian")).toBe("1");
  });

  it.each(TABLES)(
    "shows an error with Try again, not the profile or the redirect, when the %s read fails",
    async (t) => {
      reads({ [t]: [failed] });
      show();
      await advance(0);
      // One more try for a dropped request, then the error.
      expectWaiting();
      expect(env.calls[t]).toBe(1);
      await advance(1000);
      expect(env.calls[t]).toBe(2);
      expectFailed();
      expect(qc.getQueryState(KEY)?.status).toBe("error");
    },
  );

  it.each([
    ["managed_accounts", { data: null, count: null, error: null }],
    ["guardian_links", { data: null, count: null, error: null }],
    ["managed_accounts", { data: null, count: 0, error: { message: `${RAW} managed_accounts` } }],
    ["guardian_links", { data: null, count: 0, error: { message: `${RAW} guardian_links` } }],
    ["profiles", { data: { account_type: "player" }, count: null, error: { message: RAW } }],
  ] as Array<[Table, Result]>)(
    "fails the check, not a no, when %s answers %j (no count, or an error beside an answer)",
    async (t, result) => {
      reads({ [t]: [result] });
      show();
      await advance(1000 - 1);
      expectWaiting();
      await advance(1);
      expect(env.calls[t]).toBe(2);
      expectFailed();
    },
  );

  it("takes a missing profile row for a no (not a parent's), the other reads saying no", async () => {
    reads({ profiles: [{ data: null, count: null, error: null }] });
    show();
    await advance(0);
    expect(profileShown()).toBe(true);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("ends the other reads as soon as one fails, and fails without waiting for them", async () => {
    reads({ profiles: [failed], guardian_links: ["hang"] });
    show();
    await advance(0);
    // The hanging read's request is cancelled at once, not at its deadline.
    expect(env.signals.guardian_links![0]!.aborted).toBe(true);
    expectWaiting();
    await advance(1000);
    expect(env.signals.guardian_links![1]!.aborted).toBe(true);
    expectFailed();
  });

  it("cancels the reads in flight when nobody is waiting for the answer any more", async () => {
    reads({ guardian_links: ["hang"] });
    show();
    await advance(10);
    expect(env.signals.guardian_links![0]!.aborted).toBe(false);
    cleanup();
    await advance(0);
    expect(env.signals.guardian_links![0]!.aborted).toBe(true);
  });

  it.each(TABLES)(
    "shows an error with Try again, not the profile or the redirect, when the %s read hangs past its deadline",
    async (t) => {
      reads({ [t]: ["hang"] });
      show();
      await advance(GUARDIAN_ACCOUNT_READ_DEADLINE_MS - 1);
      expectWaiting();
      expect(env.signals[t]![0]!.aborted).toBe(false);
      await advance(1);
      // The deadline cancels the request itself, not only the wait.
      expect(env.signals[t]![0]!.aborted).toBe(true);
      expectWaiting();
      await advance(1000);
      expect(env.calls[t]).toBe(2);
      await advance(GUARDIAN_ACCOUNT_READ_DEADLINE_MS - 1);
      expectWaiting();
      await advance(1);
      expect(env.signals[t]![1]!.aborted).toBe(true);
      expectFailed();
    },
  );

  it("fails at the deadline even when a read stalls before its request goes out", async () => {
    reads({ guardian_links: ["stall"] });
    show();
    await advance(GUARDIAN_ACCOUNT_READ_DEADLINE_MS - 1);
    expectWaiting();
    await advance(1 + 1000 + GUARDIAN_ACCOUNT_READ_DEADLINE_MS);
    expectFailed();
  });

  it("keeps waiting, with neither the profile nor the redirect, while it is held offline", async () => {
    onlineManager.setOnline(false);
    reads();
    show();
    await advance(10 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS);
    expectWaiting();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(env.calls).toEqual({});

    await act(async () => {
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(profileShown()).toBe(true);
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("asks again on Try again, waiting meanwhile, then shows the answer", async () => {
    reads({ managed_accounts: [failed, failed, "hang", ok("managed_accounts")] });
    show();
    await advance(1000);
    expectFailed();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await advance(0);
    expectWaiting();
    expect(env.calls.managed_accounts).toBe(3);
    // This try hangs too: one more after its deadline, which answers no.
    await advance(GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000);
    expect(env.calls.managed_accounts).toBe(4);
    expect(profileShown()).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("keeps the profile on screen, with no alert or redirect, when a later refresh fails", async () => {
    reads({ guardian_links: [ok("guardian_links"), failed] });
    show();
    await advance(0);
    expect(profileShown()).toBe(true);
    await act(async () => {
      const refreshed = qc.refetchQueries({ queryKey: KEY });
      await vi.advanceTimersByTimeAsync(1000);
      await refreshed;
    });
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(env.calls.guardian_links).toBe(3);
    expect(profileShown()).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("keeps a guardian away from the profile when a later refresh fails", async () => {
    reads({ guardian_links: [ok("guardian_links", true), "hang"] });
    show();
    await advance(0);
    expect(env.navigate).toHaveBeenCalledTimes(1);
    await act(async () => {
      const refreshed = qc.refetchQueries({ queryKey: KEY });
      await vi.advanceTimersByTimeAsync(2 * GUARDIAN_ACCOUNT_READ_DEADLINE_MS + 1000);
      await refreshed;
    });
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(profileShown()).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(spinner()).not.toBeNull();
  });
});
