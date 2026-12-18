// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_AGE_POLICY } from "@/lib/child-policy";

/**
 * The comment box's placeholder, on the real useMyChildStatus().can("comments"). A failed status read refuses every
 * member, adults too, so the disabled box says the account status could not be checked, in the same sentence the
 * submit refusal uses, and not that a parent must approve. A child waiting on a guardian still reads the parent
 * approval placeholder.
 */

const h = vi.hoisted(() => ({
  status: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/lib/child-safety.functions", () => ({ getMyChildStatus: () => h.status() }));
vi.mock("@/lib/post-engagement.functions", () => ({
  REACTION_EMOJI: ["👍"],
  listComments: async () => [],
  listReactions: async () => [],
  listMyReactions: async () => [],
  createComment: async () => ({}),
  deleteComment: async () => ({}),
  updateComment: async () => ({}),
  toggleReaction: async () => ({}),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/integrations/supabase/client", () => {
  const channel = { on: () => channel, subscribe: () => channel };
  return { supabase: { channel: () => channel, removeChannel: () => {} } };
});

const { PostEngagement } = await import("./PostEngagement");

const STATUS_CHECK_FAILED = "Could not check your account status. Please try again.";
const PARENT_APPROVAL = "Parent approval needed to comment";
const OPEN = "Add a comment…";

function status(cohort: string, consent: unknown) {
  return {
    cohort,
    ageReviewRequired: false,
    jurisdiction: "US_FEDERAL",
    consent,
    controls: null,
    policy: DEFAULT_AGE_POLICY,
    hasBirthday: true,
  };
}

const pending = {
  status: "pending",
  method: "email_confirmation",
  parentEmail: "parent@example.test",
  requestedAt: "2026-12-01T00:00:00Z",
  approvedAt: null,
  revokedAt: null,
  reverifyAt: null,
};

function renderIt() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PostEngagement subjectType="team_post" subjectId="p1" />
    </QueryClientProvider>,
  );
}

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;

afterEach(() => {
  cleanup();
  h.status.mockReset();
});

describe("PostEngagement comment box placeholder", () => {
  it("says the account status could not be checked when the status read failed, for an adult too", async () => {
    h.status.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    renderIt();
    await waitFor(() => expect(box().placeholder).toBe(STATUS_CHECK_FAILED));
    expect(box().disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Post" })).toHaveProperty("disabled", true);
    expect(document.body.innerHTML).not.toContain(PARENT_APPROVAL);
    expect(document.body.innerHTML).not.toContain("canceling statement");
  });

  it("asks for parent approval for a child whose request is with their parent", async () => {
    h.status.mockResolvedValue(status("child_under_13", pending));
    renderIt();
    await waitFor(() => expect(h.status).toHaveBeenCalled());
    await waitFor(() => expect(box().placeholder).toBe(PARENT_APPROVAL));
    expect(box().disabled).toBe(true);
    expect(document.body.innerHTML).not.toContain(STATUS_CHECK_FAILED);
  });

  it("opens the box for an adult whose status was read", async () => {
    h.status.mockResolvedValue(status("adult", null));
    renderIt();
    await waitFor(() => expect(h.status).toHaveBeenCalled());
    await waitFor(() => expect(box().placeholder).toBe(OPEN));
    expect(box().disabled).toBe(false);
  });
});
