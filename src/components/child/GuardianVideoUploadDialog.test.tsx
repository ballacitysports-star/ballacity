// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_CHILD_CONTROLS } from "@/lib/child-policy";
import type { GuardianChild } from "@/lib/child-safety.functions";

/**
 * "Upload a clip for your child" is built from the guardian's roster. While that read is failing the roster may be an
 * earlier list (React Query keeps it after a failed refetch) and the Parent Center shows an error card instead of the
 * children, so the upload is not offered either.
 */
const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  roster: { children: [] as unknown[], isError: false },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => env.navigate }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/reels.functions", () => ({
  getFamilyPostsEnabled: vi.fn(async () => ({ enabled: true })),
}));
vi.mock("@/lib/child-safety", () => ({ useMyChildren: () => env.roster }));

import { GuardianVideoUploadDialog } from "./GuardianVideoUploadDialog";

const sam: GuardianChild = {
  childUserId: "c1",
  displayName: "Sam Rivera",
  username: null,
  avatarUrl: null,
  cohort: "child_under_13",
  ageReviewRequired: false,
  relationship: "parent",
  linkedAt: "2026-01-01T00:00:00Z",
  upcomingGames: 0,
  nextGame: null,
  teamCount: 0,
  consent: { status: "approved" } as GuardianChild["consent"],
  controls: { ...DEFAULT_CHILD_CONTROLS, aiAnalysis: true },
  managed: true,
};

const UPLOAD = { name: "Upload a clip for your child" };

function show(props: { childUserId?: string } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={qc}>
      <GuardianVideoUploadDialog {...props} />
    </QueryClientProvider>
  );
  const view = render(ui());
  return { qc, rerender: () => view.rerender(ui()) };
}

beforeEach(() => {
  env.roster = { children: [sam], isError: false };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("GuardianVideoUploadDialog", () => {
  it("offers the upload for a loaded roster and sends the guardian to /reels with the child", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", UPLOAD));

    expect(
      screen.getByText(
        "Private to you and your child. It never appears on the highlights feed, a profile or to other members.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose a video" }));
    expect(env.navigate).toHaveBeenCalledWith({
      to: "/reels",
      search: { game: "", title: "", upload: "1", child: "c1" },
    });
  });

  it("offers nothing while the roster read is failing, even with an earlier list held", async () => {
    env.roster = { children: [sam], isError: true };
    const onActivity = show();
    const onCard = show({ childUserId: "c1" });

    // Family clips are on once this read answers, so only the roster can be what hides the button.
    await waitFor(() => {
      expect(onActivity.qc.getQueryData(["family-posts-enabled"])).toEqual({ enabled: true });
      expect(onCard.qc.getQueryData(["family-posts-enabled"])).toEqual({ enabled: true });
    });
    expect(screen.queryByRole("button", UPLOAD)).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload a clip for Sam Rivera" })).toBeNull();
  });

  it("closes an open dialog when the roster read fails, and does not reopen it once the roster loads", async () => {
    const { rerender } = show();
    fireEvent.click(await screen.findByRole("button", UPLOAD));
    expect(screen.getByRole("button", { name: "Choose a video" })).toBeTruthy();

    env.roster = { children: [sam], isError: true };
    rerender();
    expect(screen.queryByRole("button", UPLOAD)).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose a video" })).toBeNull();

    env.roster = { children: [sam], isError: false };
    rerender();
    expect(await screen.findByRole("button", UPLOAD)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose a video" })).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });
});
