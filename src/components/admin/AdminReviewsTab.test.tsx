// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The Reviews tab of the /admin page (src/routes/admin.index.tsx): the Delete button. A delete that fails says so in
 * plain words, never "Deleted" and never the database's text; a review removed meanwhile says so; the list reloads
 * either way (findings F2, W9).
 */

const REVIEW_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const flagged = {
  id: REVIEW_ID,
  reviewer_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  reviewee_name: "Coach Al",
  rating: 1,
  title: "Rude",
  body: "Some text",
  flagged: true,
  created_at: "2026-12-01T10:00:00Z",
};

const listReviews = vi.fn(async (_: unknown) => ({ reviews: [flagged] }));
const deleteReview = vi.fn(async (_: unknown): Promise<unknown> => ({ ok: true }));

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
  adminListReels: async () => ({ reels: [] }),
  adminRetryReel: async () => ({ ok: true }),
  adminRunReelWorker: async () => ({ ok: true }),
  adminListPayments: async () => ({ purchases: [], subscriptions: [] }),
  adminListReviews: (a: unknown) => listReviews(a),
  adminDeleteReview: (a: unknown) => deleteReview(a),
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
  listReviews.mockReset();
  deleteReview.mockReset();
});

/** Opens the Reviews tab and returns the review's Delete button. */
async function openReviewsTab() {
  listReviews.mockResolvedValue({ reviews: [flagged] });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Reviews" }));
  return screen.findByRole("button", { name: "Delete" });
}

describe("/admin Reviews tab Delete", () => {
  it("shows a failed delete in plain words, not 'Deleted' or the database's text, and reloads the list", async () => {
    deleteReview.mockRejectedValueOnce(new Error("Couldn't delete this review."));
    fireEvent.click(await openReviewsTab());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't delete this review."));
    expect(toast.success).not.toHaveBeenCalled();
    expect(deleteReview).toHaveBeenCalledWith({ data: { id: REVIEW_ID } });
    await waitFor(() => expect(listReviews).toHaveBeenCalledTimes(2));
  });

  it("never shows raw database text", async () => {
    deleteReview.mockRejectedValueOnce(
      new Error('update or delete on table "reviews" violates foreign key constraint'),
    );
    fireEvent.click(await openReviewsTab());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't delete this review."));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says a review removed meanwhile was already removed, and reloads the list", async () => {
    deleteReview.mockRejectedValueOnce(new Error("This review was already removed."));
    fireEvent.click(await openReviewsTab());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This review was already removed."),
    );
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(listReviews).toHaveBeenCalledTimes(2));
  });

  it("says Deleted and reloads the list when the delete worked, as before", async () => {
    deleteReview.mockResolvedValueOnce({ ok: true });
    fireEvent.click(await openReviewsTab());

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Deleted"));
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(listReviews).toHaveBeenCalledTimes(2));
  });
});
