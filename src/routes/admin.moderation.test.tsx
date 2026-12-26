// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The moderation queue (/admin/moderation): an action that fails still reloads the queue, since it may have changed
 * something before it failed (Remove content hid the post, but its report could not be marked resolved:
 * ACTION_NOT_RESOLVED). The card then shows the post, the account and "Restore keeps in place" as they are now, not as
 * they were before the action. The error is shown in our own words. A refused status change (Investigating, Escalate,
 * Resolve, Dismiss) reloads the queue too.
 */

const REPORT_ID = "11111111-1111-4111-8111-111111111111";
const report = {
  id: REPORT_ID,
  subjectType: "post",
  reason: "harassment",
  details: null,
  status: "new",
  createdAt: "2026-11-27T10:00:00Z",
  reviewedAt: null,
  resolutionNotes: null,
  reporter: { id: "reporter", name: "Reporter" },
  reported: { id: "author", name: "Coach Al", moderationState: "active", suspendedAt: null },
  gameId: null,
  gameTitle: null,
  conversationId: null,
  messageId: null,
  messageBody: null,
  messageDeleted: false,
  reelId: null,
  reelTitle: null,
  reelHidden: false,
  postId: "p-1",
  post: null,
  restoreKeeps: [],
  postReadFailed: false,
};

const listReports = vi.fn(async (_: unknown) => ({ reports: [report] }));
const applyAction = vi.fn(async (_: unknown): Promise<unknown> => ({ ok: true, summary: "x" }));
const setStatus = vi.fn(async (_: unknown): Promise<unknown> => ({ ok: true }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/moderation.functions", () => ({
  REPORT_SUBJECT_FILTERS: ["user", "game", "message", "reel", "post"],
  moderationCheck: async () => ({ isModerator: true, userId: "mod-1" }),
  listReports: (a: unknown) => listReports(a),
  setReportStatus: (a: unknown) => setStatus(a),
  applyModerationAction: (a: unknown) => applyAction(a),
  listModerationAudit: async () => ({ entries: [] }),
}));
vi.mock("@/components/layout/BackHeader", () => ({ BackHeader: () => null }));
vi.mock("@/components/admin/ReportedPostEvidence", () => ({ ReportedPostEvidence: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "mod-1" } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { toast } from "sonner";
import { ACTION_NOT_RESOLVED } from "@/lib/moderation-restore";
import { Route } from "@/routes/admin.moderation";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openQueue() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  return screen.findByRole("button", { name: "Remove content" });
}

describe("the moderation queue after an action", () => {
  it("reloads the queue when the action fails after changing something, and shows our own sentence (finding: a stale card)", async () => {
    applyAction.mockRejectedValueOnce(new Error(ACTION_NOT_RESOLVED));
    const remove = await openQueue();
    expect(listReports).toHaveBeenCalledTimes(1);
    fireEvent.click(remove);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ACTION_NOT_RESOLVED));
    await waitFor(() => expect(listReports).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reloads the queue after an action that succeeded, as before", async () => {
    applyAction.mockResolvedValueOnce({ ok: true, summary: "Post hidden" });
    const remove = await openQueue();
    fireEvent.click(remove);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Post hidden"));
    await waitFor(() => expect(listReports).toHaveBeenCalledTimes(2));
  });

  it("shows a Warn whose notice to the member went unsent as a warning, never a success (finding F3)", async () => {
    const said = "Warning recorded, but the member couldn't be notified.";
    applyAction.mockResolvedValueOnce({ ok: true, summary: said, notified: false });
    await openQueue();
    fireEvent.click(screen.getByRole("button", { name: "Warn" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(said));
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(listReports).toHaveBeenCalledTimes(2));
  });
});

describe("the moderation queue after a status change", () => {
  it("reloads the queue when the change is refused, and shows our own sentence", async () => {
    setStatus.mockRejectedValueOnce(new Error("Report not found"));
    await openQueue();
    expect(listReports).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Report not found"));
    await waitFor(() => expect(listReports).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reloads the queue after a change that worked, as before", async () => {
    await openQueue();
    fireEvent.click(screen.getByRole("button", { name: "Escalate" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Report updated"));
    expect(setStatus).toHaveBeenCalledWith({
      data: { reportId: REPORT_ID, status: "escalated", notes: "" },
    });
    await waitFor(() => expect(listReports).toHaveBeenCalledTimes(2));
  });
});
