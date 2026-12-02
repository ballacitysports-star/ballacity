// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host's answer to a join request, from the request row and from the pending chip, refreshes the "Removed from
 * this game" list (["game-removals", gameId]) once the answer is saved. Approving a removed player's ask lifts the
 * removal record (on a paid game she is approved but not on the roster, so the list's roster key does not change);
 * a decline cancels her pending invitation, which the list labels its row from; and after Decline and block the host's
 * block drops the row, so the refresh for that one comes after the block has resolved (blockPlayer reports its own
 * failure and never throws; the refresh sits in a finally all the same). A failed answer leaves the list alone.
 */
const env = vi.hoisted(() => ({
  reviewJoinRequest: vi.fn(async (): Promise<void> => undefined),
  notifyJoinReview: vi.fn(async (): Promise<void> => undefined),
  blockPlayer: vi.fn(async (): Promise<void> => undefined),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("framer-motion", () => ({
  motion: {
    button: ({ children, initial, animate, transition, ...rest }: Record<string, unknown>) => {
      void initial;
      void animate;
      void transition;
      return <button {...(rest as object)}>{children as React.ReactNode}</button>;
    },
    div: ({ children, initial, animate, ...rest }: Record<string, unknown>) => {
      void initial;
      void animate;
      return <div {...(rest as object)}>{children as React.ReactNode}</div>;
    },
  },
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/use-my-age", () => ({ fetchProfileAges: async () => ({}) }));
vi.mock("@/lib/managed-profile-names", () => ({
  fetchProfileNameBits: async () => ({
    display_name: "Pat",
    avatar_initials: "PA",
    avatar_url: null,
  }),
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => <span /> }));
vi.mock("@/lib/payments", () => ({ reviewJoinRequest: env.reviewJoinRequest }));
vi.mock("@/components/game-detail/game-player-actions", () => ({
  blockConfirmText: (name: string) => `Block ${name}?`,
  blockPlayer: env.blockPlayer,
  notifyJoinReview: env.notifyJoinReview,
}));

import { HostPendingChip, HostRequestRow } from "./HostRequestRows";

const req = {
  id: "r1",
  game_id: "g1",
  player_id: "p1",
  host_id: "h1",
  status: "pending",
  message: null,
  reviewer_notes: null,
  created_at: "2026-11-20T10:00:00Z",
  reviewed_at: null,
} as never;

const removalsKey = { queryKey: ["game-removals", "g1"] };
let qc: QueryClient;

function renderIt(kind: "row" | "chip", onOptimistic = vi.fn(() => vi.fn())) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(qc, "invalidateQueries");
  render(
    <QueryClientProvider client={qc}>
      {kind === "row" ? (
        <HostRequestRow req={req} gameTitle="Sunday Run" onOptimistic={onOptimistic} />
      ) : (
        <HostPendingChip req={req} gameTitle="Sunday Run" onOptimistic={onOptimistic} index={0} />
      )}
    </QueryClientProvider>,
  );
  return onOptimistic;
}

/** The chip shows its buttons once tapped; the row shows them at once. */
async function open(kind: "row" | "chip") {
  if (kind === "chip") {
    fireEvent.click(await screen.findByRole("button", { name: "Review Pat's pickup request" }));
  }
  await screen.findByText("Pat");
}

const button = (kind: "row" | "chip", action: "approve" | "decline" | "block") =>
  kind === "row"
    ? screen.getByRole("button", {
        name: {
          approve: "Approve Pat",
          decline: "Decline Pat",
          block: "Block Pat from your games",
        }[action],
      })
    : screen.getByRole("button", {
        name: { approve: /^approve$/i, decline: /^decline$/i, block: /decline & block/i }[action],
      });

const refreshIndex = () =>
  vi
    .mocked(qc.invalidateQueries)
    .mock.calls.map((c, i) => (JSON.stringify(c[0]) === JSON.stringify(removalsKey) ? i : -1))
    .filter((i) => i >= 0);

beforeEach(() => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.spyOn(window, "prompt").mockReturnValue("");
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe.each(["row", "chip"] as const)(
  "HostRequestRows (%s): the removed list follows the answer",
  (kind) => {
    it("Approve refreshes the removed list once the approval is saved", async () => {
      renderIt(kind);
      await open(kind);
      fireEvent.click(button(kind, "approve"));
      await waitFor(() => expect(qc.invalidateQueries).toHaveBeenCalledWith(removalsKey));
      expect(env.reviewJoinRequest).toHaveBeenCalledWith("r1", "approved", undefined);
      expect(env.reviewJoinRequest.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(qc.invalidateQueries).mock.invocationCallOrder[refreshIndex()[0]],
      );
    });

    it("Decline refreshes the removed list once the decline is saved", async () => {
      renderIt(kind);
      await open(kind);
      fireEvent.click(button(kind, "decline"));
      await waitFor(() => expect(qc.invalidateQueries).toHaveBeenCalledWith(removalsKey));
      expect(env.reviewJoinRequest).toHaveBeenCalledWith("r1", "rejected", undefined);
    });

    it("Decline and block refreshes the removed list after the block", async () => {
      renderIt(kind);
      await open(kind);
      fireEvent.click(button(kind, "block"));
      await waitFor(() => expect(env.blockPlayer).toHaveBeenCalledWith("p1", "Pat"));
      await waitFor(() => {
        const after = refreshIndex().map(
          (i) => vi.mocked(qc.invalidateQueries).mock.invocationCallOrder[i],
        );
        expect(after.some((o) => o > env.blockPlayer.mock.invocationCallOrder[0])).toBe(true);
      });
    });

    it("Decline and block waits for the block to finish before the last refresh", async () => {
      let finishBlock: () => void = () => undefined;
      env.blockPlayer.mockImplementationOnce(
        () => new Promise<void>((resolve) => (finishBlock = resolve)),
      );
      renderIt(kind);
      await open(kind);
      fireEvent.click(button(kind, "block"));
      await waitFor(() => expect(env.blockPlayer).toHaveBeenCalledWith("p1", "Pat"));
      // The decline's own refresh may have run; none may come after the block started until the block is done.
      const startedAt = env.blockPlayer.mock.invocationCallOrder[0]!;
      const after = () =>
        refreshIndex()
          .map((i) => vi.mocked(qc.invalidateQueries).mock.invocationCallOrder[i]!)
          .filter((o) => o > startedAt);
      await new Promise((r) => setTimeout(r, 20));
      expect(after()).toHaveLength(0);
      finishBlock();
      await waitFor(() => expect(after().length).toBeGreaterThan(0));
    });

    it("a failed answer leaves the removed list alone", async () => {
      env.reviewJoinRequest.mockRejectedValueOnce(new Error("something broke"));
      const rollback = vi.fn();
      renderIt(
        kind,
        vi.fn(() => rollback),
      );
      await open(kind);
      fireEvent.click(button(kind, "approve"));
      await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(qc.invalidateQueries).not.toHaveBeenCalledWith(removalsKey);
    });

    it("a failed decline behind Block neither blocks nor refreshes the removed list", async () => {
      env.reviewJoinRequest.mockRejectedValueOnce(new Error("something broke"));
      renderIt(kind);
      await open(kind);
      fireEvent.click(button(kind, "block"));
      await waitFor(() => expect(env.toast.error).toHaveBeenCalled());
      expect(env.blockPlayer).not.toHaveBeenCalled();
      expect(qc.invalidateQueries).not.toHaveBeenCalledWith(removalsKey);
    });
  },
);
