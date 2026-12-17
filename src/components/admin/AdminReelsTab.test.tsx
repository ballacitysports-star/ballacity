// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FEATURE_ERROR_MESSAGES, USER_ERROR_MESSAGES } from "@/lib/user-error";

/**
 * The Reels tab of the /admin page (src/routes/admin.index.tsx): Resume and Restart on a failed reel. A retry the
 * server refuses or fails shows an error toast in fixed words, never a success, and the list reloads so the reel
 * shows as it is now. A reel held for review reads as the hold sentence.
 */

const REEL_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const failedReel = {
  id: REEL_ID,
  user_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  title: "Sunday run",
  video_path: "dddddddd-dddd-4ddd-8ddd-dddddddddddd/1700000000000-clip.mp4",
  status: "failed",
  attempts: 0,
  error_message: null,
  failed_at: null,
  environment: "production",
  created_at: "2026-12-01T10:00:00Z",
  processing_step: null,
  step_progress: null,
  last_step_at: null,
};

const listReels = vi.fn(async (_: unknown) => ({ reels: [failedReel] }));
const retryReel = vi.fn(async (_: unknown): Promise<unknown> => ({ ok: true, resumed: true }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/admin.functions", () => ({
  adminCheck: async () => ({ isAdmin: true, userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
  adminListUsers: async () => ({ users: [] }),
  adminSetRole: async () => ({ ok: true }),
  adminListReels: (a: unknown) => listReels(a),
  adminRetryReel: (a: unknown) => retryReel(a),
  adminRunReelWorker: async () => ({ ok: true }),
  adminListPayments: async () => ({ purchases: [], subscriptions: [] }),
  adminListReviews: async () => ({ reviews: [] }),
  adminDeleteReview: async () => ({ ok: true }),
  adminListGames: async () => ({ games: [] }),
}));
vi.mock("@/lib/legal-consent.functions", () => ({ getLegalConsentStats: async () => [] }));
vi.mock("@/lib/legal-consent", () => ({ usePublishedLegalDocuments: () => ({ published: [] }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: { user: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } } },
      }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { Route } from "@/routes/admin.index";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  retryReel.mockReset();
  retryReel.mockResolvedValue({ ok: true, resumed: true });
});

/** Opens /admin (the Reels tab is the first) and returns the failed reel's button. */
async function reelButton(name: "Resume" | "Restart") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  // The page's first render can be slow under load (the first test pays for it).
  return (await screen.findByRole("button", { name }, { timeout: 5000 })) as HTMLButtonElement;
}

describe("/admin Reels tab: Resume and Restart", () => {
  it("a reel held for review reads as the hold sentence, not a success, and the list reloads", async () => {
    retryReel.mockRejectedValueOnce(new Error(FEATURE_ERROR_MESSAGES.reelRetryHeld));
    fireEvent.click(await reelButton("Resume"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This reel is on hold and can't be retried."),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(retryReel).toHaveBeenCalledWith({ data: { id: REEL_ID, restart: undefined } });
    await waitFor(() => expect(listReels).toHaveBeenCalledTimes(2));
  });

  it("a reel removed meanwhile reads as not found, not a success", async () => {
    retryReel.mockRejectedValueOnce(new Error(USER_ERROR_MESSAGES.NOT_FOUND));
    fireEvent.click(await reelButton("Restart"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "We couldn't find that. It may have been removed or already changed.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(listReels).toHaveBeenCalledTimes(2));
  });

  it("any other failure reads as the tab's own words, never the server's text", async () => {
    for (const failure of [
      new Error("Couldn't restart this reel. Please try again."),
      new Error('relation "highlight_reels" does not exist'),
    ]) {
      retryReel.mockRejectedValueOnce(failure);
      fireEvent.click(await reelButton("Resume"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(toast.error).toHaveBeenCalledWith("Couldn't restart this reel.");
      expect(toast.success).not.toHaveBeenCalled();
      cleanup();
      vi.clearAllMocks();
    }
  });

  it("negative control: a queued retry says so, with no error", async () => {
    fireEvent.click(await reelButton("Resume"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Resumed from last step"));

    retryReel.mockResolvedValueOnce({ ok: true, resumed: false });
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Reel restarted from scratch"));
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(listReels).toHaveBeenCalledTimes(3));
  });
});
