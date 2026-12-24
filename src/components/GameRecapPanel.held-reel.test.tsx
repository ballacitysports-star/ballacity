// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RecapSummary } from "@/lib/recaps";

/**
 * The Profile tab's reel card (ReelManageRow): a reel held by the safety check stays off the
 * profile, so once hidden it is not offered "Show", and a refusal reads as fixed words.
 */
const server = vi.hoisted(() => ({ setReelHidden: vi.fn(), deleteReel: vi.fn() }));
vi.mock("@/lib/reels.functions", () => ({
  setReelHidden: (...a: unknown[]) => server.setReelHidden(...a),
  deleteReel: (...a: unknown[]) => server.deleteReel(...a),
}));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/InlineVideoPlayer", () => ({ InlineVideoPlayer: () => null }));
vi.mock("@/components/RecapShareButton", () => ({ RecapShareButton: () => null }));
vi.mock("@/hooks/use-parent-mode", () => ({ useParentMode: () => ({ isParentMode: false }) }));

import { ReelManageRow } from "./GameRecapPanel";

const HIDDEN_AT = "2026-12-01T11:00:00Z";

function reel(over: Partial<RecapSummary> = {}): RecapSummary {
  return {
    id: "r1",
    title: "Highlight",
    video_path: "u1/1700000000001-clean.mp4",
    playback_path: null,
    status: "completed",
    processing_step: null,
    step_progress: null,
    thumbnail_path: null,
    ai_title: null,
    ai_caption: null,
    ai_hashtags: null,
    error_message: null,
    created_at: "2026-12-01T10:00:00Z",
    completed_at: "2026-12-01T10:05:00Z",
    game_id: null,
    game_title: null,
    hidden_at: null,
    ...over,
  };
}

const showButton = () => screen.queryByRole("button", { name: "Show Highlight on profile" });
const hideButton = () => screen.queryByRole("button", { name: "Hide Highlight from profile" });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ReelManageRow: a held reel", () => {
  it("does not offer Show for a held reel that is hidden, and still offers Delete", () => {
    render(<ReelManageRow reel={reel({ status: "blocked", hidden_at: HIDDEN_AT })} />);
    expect(showButton()).toBeNull();
    expect(screen.queryByText("Show")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete Highlight" })).toBeTruthy();
  });

  it("still lets the owner hide a held reel that is on the profile", async () => {
    server.setReelHidden.mockResolvedValue({ hidden: true });
    render(<ReelManageRow reel={reel({ status: "blocked", hidden_at: null })} />);
    fireEvent.click(hideButton()!);
    await waitFor(() =>
      expect(server.setReelHidden).toHaveBeenCalledWith({ data: { reelId: "r1", hidden: true } }),
    );
  });

  it("negative control: a clean hidden reel offers Show and shows it again", async () => {
    server.setReelHidden.mockResolvedValue({ hidden: false });
    const onChanged = vi.fn();
    render(<ReelManageRow reel={reel({ hidden_at: HIDDEN_AT })} onChanged={onChanged} />);
    fireEvent.click(showButton()!);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(server.setReelHidden).toHaveBeenCalledWith({ data: { reelId: "r1", hidden: false } });
    expect(toasts.success).toHaveBeenCalledWith("Reel is visible on your profile again");
  });

  it("a refusal for a held reel reads as fixed words that don't ask to retry", async () => {
    server.setReelHidden.mockRejectedValue(new Error("This video can't be shown right now."));
    const onChanged = vi.fn();
    render(<ReelManageRow reel={reel({ hidden_at: HIDDEN_AT })} onChanged={onChanged} />);
    fireEvent.click(showButton()!);
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.error).toHaveBeenCalledWith("This video can't be shown right now.");
    expect(String(toasts.error.mock.calls[0][0])).not.toMatch(/try again/i);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("any other failure keeps the words that ask to try again", async () => {
    server.setReelHidden.mockRejectedValue(new Error("relation is down"));
    render(<ReelManageRow reel={reel({ hidden_at: HIDDEN_AT })} />);
    fireEvent.click(showButton()!);
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("Couldn't update this reel. Please try again."),
    );
  });
});
