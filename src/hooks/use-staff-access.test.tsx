// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { NO_STAFF_ACCESS, type StaffAccess } from "@/lib/staff";

/**
 * Contract: a failed staff read is not a "no". `failed` says the latest read failed (the first read or a refresh) and
 * `retry` reads again, joining a read already running. A failed first read gives no access; a failed refresh keeps this
 * account's last answer (links only; each dashboard checks again). With no answer yet, offline included, `loading`
 * stays true. The read is keyed by the account and retried once.
 */

const h = vi.hoisted(() => ({
  user: { id: "staff-1" } as { id: string } | null,
  authLoading: false,
  fetch: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: h.user, loading: h.authLoading }),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/staff.functions", () => ({ getMyStaffAccess: () => h.fetch() }));

import { useStaffAccess } from "./use-staff-access";

const KEY = ["staff-access", "staff-1"];
const SUPERADMIN: StaffAccess = { isSuperadmin: true, isAdmin: false, isModerator: false };
const failure = () => new Error("is_superadmin failed");

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function show() {
  // The hook's own retry: 1 applies; the client only makes the retry's delay quick.
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  return renderHook(() => useStaffAccess(), { wrapper });
}

/** A read that answers when told to. */
function pendingRead() {
  let resolve!: (v: StaffAccess) => void;
  const promise = new Promise<StaffAccess>((r) => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  client?.clear();
  onlineManager.setOnline(true);
  h.user = { id: "staff-1" };
  h.authLoading = false;
  h.fetch.mockReset();
});

describe("useStaffAccess", () => {
  it("is loading with no access until the read answers, then holds the tiers", async () => {
    const read = pendingRead();
    h.fetch.mockReturnValueOnce(read.promise);
    const { result } = show();
    expect(result.current).toMatchObject({ access: NO_STAFF_ACCESS, loading: true, failed: false });

    await act(async () => read.resolve(SUPERADMIN));
    await waitFor(() => expect(result.current.access).toEqual(SUPERADMIN));
    expect(result.current).toMatchObject({ loading: false, failed: false, retrying: false });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(KEY)?.status).toBe("success");
  });

  it("says a failed first read failed, after one retry, with no access; Try again reads again", async () => {
    h.fetch.mockRejectedValueOnce(failure()).mockRejectedValueOnce(failure());
    const { result } = show();

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current).toMatchObject({
      access: NO_STAFF_ACCESS,
      loading: false,
      retrying: false,
    });
    expect(h.fetch).toHaveBeenCalledTimes(2);

    const read = pendingRead();
    h.fetch.mockReturnValueOnce(read.promise);
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.retrying).toBe(true));
    expect(result.current.access).toEqual(NO_STAFF_ACCESS);
    expect(h.fetch).toHaveBeenCalledTimes(3);

    await act(async () => read.resolve(SUPERADMIN));
    await waitFor(() => expect(result.current.access).toEqual(SUPERADMIN));
    expect(result.current).toMatchObject({ failed: false, loading: false, retrying: false });
  });

  it("keeps this account's last answer when a refresh fails, and says the read failed", async () => {
    h.fetch
      .mockResolvedValueOnce(SUPERADMIN)
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure());
    const { result } = show();
    await waitFor(() => expect(result.current.access).toEqual(SUPERADMIN));

    await act(async () => {
      await client.refetchQueries({ queryKey: KEY });
    });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current).toMatchObject({ access: SUPERADMIN, loading: false, retrying: false });
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(client.getQueryState(KEY)?.status).toBe("error");
  });

  it("joins a read already running on Try again after a failed refresh, and is retrying until it answers", async () => {
    h.fetch
      .mockResolvedValueOnce(SUPERADMIN)
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure());
    const { result } = show();
    await waitFor(() => expect(result.current.access).toEqual(SUPERADMIN));
    await act(async () => {
      await client.refetchQueries({ queryKey: KEY });
    });
    await waitFor(() => expect(result.current.failed).toBe(true));

    const read = pendingRead();
    h.fetch.mockReturnValueOnce(read.promise);
    act(() => {
      result.current.retry();
      result.current.retry();
    });
    await waitFor(() => expect(result.current.retrying).toBe(true));
    // One new read: a second Try again does not start the read over.
    expect(h.fetch).toHaveBeenCalledTimes(4);
    expect(result.current).toMatchObject({ failed: true, access: SUPERADMIN });

    await act(async () => read.resolve(SUPERADMIN));
    await waitFor(() => expect(result.current.failed).toBe(false));
    expect(result.current).toMatchObject({ access: SUPERADMIN, retrying: false });
    expect(h.fetch).toHaveBeenCalledTimes(4);
  });

  it("stays loading, not failed and not a no, while the read waits offline", async () => {
    onlineManager.setOnline(false);
    h.fetch.mockResolvedValue(SUPERADMIN);
    const { result } = show();

    await waitFor(() => expect(client.getQueryState(KEY)?.fetchStatus).toBe("paused"));
    expect(result.current).toMatchObject({
      access: NO_STAFF_ACCESS,
      loading: true,
      failed: false,
    });
    expect(h.fetch).not.toHaveBeenCalled();

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.access).toEqual(SUPERADMIN));
    expect(result.current.loading).toBe(false);
  });

  it("asks nothing when signed out: no access, not loading, not failed", () => {
    h.user = null;
    const { result } = show();
    expect(result.current).toMatchObject({
      access: NO_STAFF_ACCESS,
      loading: false,
      failed: false,
      retrying: false,
    });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("is loading while the session is still being read", () => {
    h.user = null;
    h.authLoading = true;
    const { result } = show();
    expect(result.current).toMatchObject({ access: NO_STAFF_ACCESS, loading: true, failed: false });
    expect(h.fetch).not.toHaveBeenCalled();
  });
});
