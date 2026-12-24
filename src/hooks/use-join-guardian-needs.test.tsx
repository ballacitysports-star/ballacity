// @vitest-environment jsdom
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host's request list reads which requests need a parent too (join-guardian.server). A failed read used to fall
 * back to an empty answer, so every request looked like one that needs no parent: no "Needs parent OK" badge and no
 * "the spot is held until their parent approves too" note. The read's failure is now `failed` (the page shows an error
 * with Try again above the requests); a failed later refresh keeps the answer it had.
 */
const h = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/join-guardian.functions", () => ({ getJoinGuardianNeeds: h.read }));

import { useJoinGuardianNeeds } from "./use-join-guardian-needs";

type Row = { id: string; status: string; guardian_approved_at: string | null };
const requests: Row[] = [
  { id: "r-kid", status: "pending", guardian_approved_at: null },
  { id: "r-adult", status: "pending", guardian_approved_at: null },
];
const answer = [
  { requestId: "r-kid", needsGuardian: true, guardianApproved: false },
  { requestId: "r-adult", needsGuardian: false, guardianApproved: false },
];
const FAILED = new Error("Couldn't check guardian approvals. Please try again.");

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function render(isHost = true) {
  return renderHook(() => useJoinGuardianNeeds("g1", requests, isHost), { wrapper });
}

beforeEach(() => {
  h.read.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe("useJoinGuardianNeeds", () => {
  it("answers each request's guardian need by id", async () => {
    h.read.mockResolvedValue(answer);
    const { result } = render();
    await waitFor(() => expect(result.current.byRequest.size).toBe(2));
    expect(h.read).toHaveBeenCalledWith({ data: { gameId: "g1" } });
    expect(result.current.byRequest.get("r-kid")).toEqual(answer[0]);
    expect(result.current.failed).toBe(false);
  });

  it("reports a failed read as failed, not as requests that need no parent, and Try again asks again", async () => {
    h.read.mockRejectedValue(FAILED);
    const { result } = render();
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.byRequest.size).toBe(0);
    h.read.mockResolvedValue(answer);
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.failed).toBe(false));
    expect(result.current.byRequest.get("r-kid")?.needsGuardian).toBe(true);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("keeps the failure up, busy, while Try again's read is out", async () => {
    h.read.mockRejectedValue(FAILED);
    const { result } = render();
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.fetching).toBe(false);
    let answerRead!: (a: typeof answer) => void;
    h.read.mockReturnValue(new Promise((r) => (answerRead = r)));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.fetching).toBe(true));
    // No answer yet: still said, never shown as requests that need no parent.
    expect(result.current.failed).toBe(true);
    expect(result.current.byRequest.size).toBe(0);
    await act(async () => answerRead(answer));
    await waitFor(() => expect(result.current.fetching).toBe(false));
    expect(result.current.failed).toBe(false);
    expect(result.current.byRequest.get("r-kid")?.needsGuardian).toBe(true);
  });

  it("is not failed while the read is out", async () => {
    h.read.mockReturnValue(new Promise(() => {}));
    const { result } = render();
    await waitFor(() => expect(h.read).toHaveBeenCalledTimes(1));
    expect(result.current.failed).toBe(false);
    expect(result.current.fetching).toBe(true);
  });

  it("keeps the answer when a later refresh fails", async () => {
    h.read.mockResolvedValue(answer);
    const { result } = render();
    await waitFor(() => expect(result.current.byRequest.size).toBe(2));
    h.read.mockRejectedValue(FAILED);
    act(() => result.current.retry());
    // The refresh has failed: the query is in error, with the earlier answer still held.
    await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe("error"));
    expect(result.current.failed).toBe(false);
    expect(result.current.byRequest.get("r-kid")?.needsGuardian).toBe(true);
  });

  it("asks again when a parent approves, with the same requests and statuses", async () => {
    h.read.mockResolvedValue(answer);
    const { result, rerender } = renderHook(
      ({ rows }: { rows: Row[] }) => useJoinGuardianNeeds("g1", rows, true),
      { wrapper, initialProps: { rows: requests } },
    );
    await waitFor(() => expect(result.current.byRequest.size).toBe(2));
    expect(h.read).toHaveBeenCalledTimes(1);
    const approved = [
      { requestId: "r-kid", needsGuardian: true, guardianApproved: true },
      answer[1],
    ];
    h.read.mockResolvedValue(approved);
    rerender({
      rows: [{ ...requests[0], guardian_approved_at: "2026-12-14T10:00:00Z" }, requests[1]],
    });
    await waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.byRequest.get("r-kid")?.guardianApproved).toBe(true));
  });

  it("asks nothing while the game has no requests, and asks once the first one comes", async () => {
    h.read.mockResolvedValue(answer);
    const { result, rerender } = renderHook(
      ({ rows }: { rows: Row[] }) => useJoinGuardianNeeds("g1", rows, true),
      { wrapper, initialProps: { rows: [] as Row[] } },
    );
    // Time for a read to go out: none does.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(h.read).not.toHaveBeenCalled();
    expect(result.current.fetching).toBe(false);
    expect(result.current.failed).toBe(false);
    rerender({ rows: [requests[0]] });
    await waitFor(() => expect(h.read).toHaveBeenCalledTimes(1));
  });

  it("asks nothing for a viewer who is not the host", () => {
    const { result } = render(false);
    expect(h.read).not.toHaveBeenCalled();
    expect(result.current.failed).toBe(false);
  });
});
