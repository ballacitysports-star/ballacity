// @vitest-environment jsdom
/**
 * The Parent Center's teen reel review. "No reels yet." comes only from an answer with no reels: a failed read, a
 * refusal or a read paused offline never says it. A failure shows an error with "Try again" (never the server's own
 * text); a read paused offline shows the spinner. A list already on screen stays when a later refresh fails. A failed
 * delete says so in the server's delete words (any other failure in the generic words), never "Reel deleted", and the
 * reel stays listed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const listReels = vi.fn();
const deleteReel = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("@tanstack/react-start", () => {
  // The real teen-reels.functions loads for its words; its server functions are replaced below.
  const builder = {
    middleware: () => builder,
    inputValidator: () => builder,
    handler: () => () => undefined,
  };
  return { useServerFn: (fn: unknown) => fn, createServerFn: () => builder };
});
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/teen-reels.functions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teen-reels.functions")>()),
  listTeenReels: (a: unknown) => listReels(a),
  getTeenReelPlayback: async () => ({ found: false }),
  setTeenReelTeam: vi.fn(),
  deleteTeenReel: (a: unknown) => deleteReel(a),
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}));

import { TeenReelReview } from "./TeenReelReview";
import { TEEN_REEL_DELETE_FAILED } from "@/lib/teen-reels.functions";

const CHILD = "22222222-2222-4222-8222-222222222222";
const KEY = ["teen-reels", CHILD];
const NO_REELS = "No reels yet.";
const TITLE = "Couldn't load the reels.";
const TEMPORARY = "It's usually temporary — try again in a moment.";

const reel = () => ({
  id: "r1",
  title: "Fast break",
  status: "completed",
  isDraft: false,
  onHold: false,
  createdAt: "2026-12-01T10:00:00Z",
  state: "guardian",
  teamId: null,
  teamName: null,
  approvedAt: null,
});
const answer = (reels = [reel()]) => ({ reels, teams: [{ teamId: "t1", name: "Hawks" }] });

function renderReview() {
  const qc = new QueryClient();
  const view = render(
    <QueryClientProvider client={qc}>
      <TeenReelReview childUserId={CHILD} childName="Sam" />
    </QueryClientProvider>,
  );
  return { qc, spinner: () => view.container.querySelector(".animate-spin") };
}

/** Lets React Query tell the panel, which it does on a later task. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0));
  });

/** The one alert on screen: the title, the generic description, a Try again button and no raw text. */
async function expectReadFailed(raw: string) {
  const alert = await screen.findByRole("alert");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(alert.textContent).toContain(TITLE);
  expect(alert.textContent).toContain(TEMPORARY);
  expect(alert.textContent).not.toContain(raw);
  expect(alert.className).toContain("py-5");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(screen.queryByText(NO_REELS)).toBeNull();
  expect(screen.queryByText(raw)).toBeNull();
}

beforeEach(() => {
  listReels.mockReset();
  deleteReel.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
});

describe("TeenReelReview: the list", () => {
  it("lists the reels when the read answers", async () => {
    listReels.mockResolvedValue(answer());
    renderReview();
    expect(await screen.findByText("Fast break")).toBeTruthy();
    expect(screen.queryByText(NO_REELS)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it('says "No reels yet." only when the read answers with none', async () => {
    listReels.mockResolvedValue(answer([]));
    renderReview();
    expect(await screen.findByText(NO_REELS)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the spinner, not an empty list, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const { qc, spinner } = renderReview();
    await settle();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(listReels).not.toHaveBeenCalled();
    expect(spinner()).toBeTruthy();
    expect(screen.queryByText(NO_REELS)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again when the read fails, not an empty list", async () => {
    listReels.mockRejectedValue(new Error("permission denied for table highlight_reels"));
    const { spinner } = renderReview();
    await expectReadFailed("permission denied for table highlight_reels");
    expect(spinner()).toBeNull();
  });

  it('shows an error, not "No reels yet.", when the server refuses', async () => {
    listReels.mockRejectedValue(new Error("Only a verified parent or guardian can do this."));
    renderReview();
    await expectReadFailed("Only a verified parent or guardian can do this.");
  });

  it("never shows the network's own words", async () => {
    listReels.mockRejectedValue(new TypeError("Failed to fetch"));
    renderReview();
    await expectReadFailed("Failed to fetch");
  });

  it("reads again on Try again, showing the spinner meanwhile, then the reels", async () => {
    let resolve!: (v: unknown) => void;
    listReels
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const { spinner } = renderReview();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await settle();
    expect(spinner()).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NO_REELS)).toBeNull();
    await act(async () => resolve(answer()));
    expect(await screen.findByText("Fast break")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listReels).toHaveBeenCalledTimes(2);
  });

  it("keeps the reels, with no alert, when a later refresh fails", async () => {
    listReels.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("boom"));
    const { qc } = renderReview();
    expect(await screen.findByText("Fast break")).toBeTruthy();
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listReels).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("Fast break")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NO_REELS)).toBeNull();
  });
});

describe("TeenReelReview: deleting a reel", () => {
  it('shows the server\'s delete words, never "Reel deleted", and keeps the reel listed', async () => {
    listReels.mockResolvedValue(answer());
    // What deleteTeenReel throws when a file or the row can't be removed.
    deleteReel.mockRejectedValue(new Error(TEEN_REEL_DELETE_FAILED));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderReview();
    fireEvent.click(await screen.findByText("Fast break"));
    fireEvent.click(screen.getByRole("button", { name: "Delete reel" }));
    await settle();
    expect(deleteReel).toHaveBeenCalledWith({ data: { childUserId: CHILD, reelId: "r1" } });
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("Couldn't delete the video. Please try again.");
    expect(screen.getByText("Fast break")).toBeTruthy();
    // Nothing was deleted, so the list is not read again.
    expect(listReels).toHaveBeenCalledTimes(1);
  });

  it("shows the generic words, never the raw text, when the delete fails some other way", async () => {
    listReels.mockResolvedValue(answer());
    deleteReel.mockRejectedValue(new Error("Gateway timeout at storage-node-7 (secret-value)"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderReview();
    fireEvent.click(await screen.findByText("Fast break"));
    fireEvent.click(screen.getByRole("button", { name: "Delete reel" }));
    await settle();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("Couldn't save this. Please try again.");
    expect(screen.getByText("Fast break")).toBeTruthy();
  });

  it("says Reel deleted and reads the list again when the delete answers", async () => {
    listReels.mockResolvedValueOnce(answer()).mockResolvedValue(answer([]));
    deleteReel.mockResolvedValue({ deleted: true });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderReview();
    fireEvent.click(await screen.findByText("Fast break"));
    fireEvent.click(screen.getByRole("button", { name: "Delete reel" }));
    expect(await screen.findByText(NO_REELS)).toBeTruthy();
    expect(toastSuccess).toHaveBeenCalledWith("Reel deleted");
    expect(toastError).not.toHaveBeenCalled();
  });
});
