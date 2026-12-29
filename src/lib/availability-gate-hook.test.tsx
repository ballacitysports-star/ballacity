// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The posting check as the pages get it: `canStartQuickPost` is answered on the same loading as `canPost` (sign-in
 * and the account's profiles), not on the list of the member's posts, and `missing` keeps one identity while its
 * answer is the same.
 */
const env = vi.hoisted(() => ({
  user: { id: "me" } as { id: string } | null,
  authLoading: false,
  active: { kind: "player" } as { kind: string } | null,
  profilesLoading: false,
  profile: { name: "Sam", sports: [] as { level?: { tier?: string } | null }[] } as null | {
    name: string;
    sports: { level?: { tier?: string } | null }[];
  },
  /** The stored profile has answered. False: `profile` is this browser's copy alone. */
  profileLoaded: true,
  posts: null as null | Promise<unknown[]>,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.user, loading: env.authLoading }),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ active: env.active, loading: env.profilesLoading }),
}));
vi.mock("@/lib/user-prefs-store", () => ({
  useMyProfileState: () => ({ profile: env.profile, loaded: env.profileLoaded }),
}));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: () => env.posts ?? Promise.resolve([]),
}));

import { useAvailabilityGate } from "./availability-gate";

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  env.user = { id: "me" };
  env.authLoading = false;
  env.active = { kind: "player" };
  env.profilesLoading = false;
  env.profile = { name: "Sam", sports: [] };
  env.profileLoaded = true;
  env.posts = null;
});
afterEach(cleanup);

describe("useAvailabilityGate", () => {
  it("a named member with no level may not post, but may open the sheet that asks for one", async () => {
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canPost).toBe(false);
    expect(result.current.reason).toBe("incomplete_profile");
    expect(result.current.missing).toEqual({ name: false, sportLevel: true });
    expect(result.current.canStartQuickPost).toBe(true);
  });

  it("with a level: may post and may open the sheet", async () => {
    env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canPost).toBe(true);
    expect(result.current.canStartQuickPost).toBe(true);
    expect(result.current.missing).toEqual({ name: false, sportLevel: false });
  });

  it("neither answer is given while sign-in or the profiles are loading", () => {
    env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
    env.profilesLoading = true;
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.canPost).toBe(false);
    expect(result.current.canStartQuickPost).toBe(false);
    env.profilesLoading = false;
    env.authLoading = true;
    rerender();
    expect(result.current.canPost).toBe(false);
    expect(result.current.canStartQuickPost).toBe(false);
  });

  it("both answers come without waiting for the member's posts, which only `loading` waits for", async () => {
    env.posts = new Promise(() => {});
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.loading).toBe(true);
    expect(result.current.canStartQuickPost).toBe(true);
    expect(result.current.canPost).toBe(false);
  });

  it("`missing` is the same object from render to render while its answer is the same", async () => {
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    const first = result.current.missing;
    rerender();
    expect(result.current.missing).toBe(first);
    env.profile = { name: "", sports: [] };
    rerender();
    expect(result.current.missing).not.toBe(first);
    expect(result.current.missing).toEqual({ name: true, sportLevel: true });
  });

  it("the wrong profile and a signed-out visitor get neither", () => {
    env.active = { kind: "team" };
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.reason).toBe("wrong_profile");
    expect(result.current.canStartQuickPost).toBe(false);
    env.user = null;
    rerender();
    expect(result.current.reason).toBe("signed_out");
    expect(result.current.canStartQuickPost).toBe(false);
  });

  describe("profilePending: a no that rests on this browser's copy of the profile alone", () => {
    it("is said while the stored profile has not answered, and taken back when it has", () => {
      // A browser the member never saved their profile in: no sports here, though the stored profile has a level.
      env.profileLoaded = false;
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("incomplete_profile");
      expect(result.current.profilePending).toBe(true);
      // The sheet may open meanwhile: it looks the level up itself.
      expect(result.current.canStartQuickPost).toBe(true);
      env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
      env.profileLoaded = true;
      rerender();
      expect(result.current.canPost).toBe(true);
      expect(result.current.profilePending).toBe(false);
    });

    it("a stored profile that answered and still lacks a level is a settled no", () => {
      const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("incomplete_profile");
      expect(result.current.profilePending).toBe(false);
    });

    it("a copy that already holds a level is a yes at once, with nothing pending", () => {
      env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
      env.profileLoaded = false;
      const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.canPost).toBe(true);
      expect(result.current.profilePending).toBe(false);
    });

    it("no other no is ever pending: they do not rest on the profile", () => {
      env.profileLoaded = false;
      env.active = { kind: "team" };
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("wrong_profile");
      expect(result.current.profilePending).toBe(false);
      env.user = null;
      env.profile = null;
      rerender();
      expect(result.current.reason).toBe("signed_out");
      expect(result.current.profilePending).toBe(false);
    });
  });
});
