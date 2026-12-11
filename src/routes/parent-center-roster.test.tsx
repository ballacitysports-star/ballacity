// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_CHILD_CONTROLS } from "@/lib/child-policy";
import type { GuardianChild } from "@/lib/child-safety.functions";

/**
 * The Parent Center's roster (/parent). A failed listMyChildren read used to show "No children yet", so a guardian
 * was told they had no children on a transient failure, and the E2E cleanup took it for an empty roster. The page now
 * shows an error with a retry, keeps every child's actions out of reach while the read is failing, and says "No
 * children yet" only for a read that answered with none. Rendered with the real roster hooks; only the server
 * functions and the page's other sections are stubbed.
 */
const env = vi.hoisted(() => ({ listMyChildren: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/child-safety.functions", () => ({
  listMyChildren: () => env.listMyChildren(),
  listMyParentRequests: vi.fn(async () => []),
  getChildFootprint: vi.fn(async () => null),
  createParentRequest: vi.fn(),
  getChildConsentTrail: vi.fn(async () => []),
  getMyChildStatus: vi.fn(async () => null),
  listFamilyActivity: vi.fn(async () => []),
  listMyAgeChangeEvents: vi.fn(async () => []),
  requestParentalConsent: vi.fn(),
  revokeChildConsent: vi.fn(),
  revokeGuardianLink: vi.fn(),
  updateChildControls: vi.fn(),
}));
vi.mock("@/lib/reels.functions", () => ({
  getFamilyPostsEnabled: vi.fn(async () => ({ enabled: false })),
}));
vi.mock("@/lib/public-xp.functions", () => ({
  getChildPublicXp: vi.fn(async () => ({ enabled: false })),
  setChildPublicXp: vi.fn(),
}));
vi.mock("@/lib/family-clips.functions", () => ({
  getChildFamilySharing: vi.fn(async () => null),
  getChildFamilyView: vi.fn(async () => null),
  setChildFamilySharing: vi.fn(),
  setChildFamilyView: vi.fn(),
}));
vi.mock("@/lib/use-managed-children", () => ({
  useDeleteManagedChild: () => ({ mutate: vi.fn(), isPending: false }),
  useSwitchToManagedChild: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "g1" }, loading: false }),
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/components/child/ChildrenActivitySection", () => ({
  ChildrenActivitySection: () => null,
}));
vi.mock("@/components/child/TeenReelReview", () => ({ TeenReelReview: () => null }));
vi.mock("@/components/reels/AnalyticsCoachShare", () => ({ AnalyticsCoachShare: () => null }));
vi.mock("@/components/child/GuardianVideoUploadDialog", () => ({
  GuardianVideoUploadDialog: () => null,
}));
vi.mock("@/components/child/ConsentTrail", () => ({ ConsentTrail: () => null }));
vi.mock("@/components/child/AddMinorPanel", () => ({ AddMinorPanel: () => null }));
vi.mock("@/components/child/FamilyActivityLog", () => ({ FamilyActivityLog: () => null }));
vi.mock("@/components/child/FamilyApprovalsPanel", () => ({ FamilyApprovalsPanel: () => null }));
vi.mock("@/components/child/GuardianApprovalsDashboard", () => ({
  GuardianApprovalsDashboard: () => null,
}));
vi.mock("@/components/child/GuardianProfileCard", () => ({ GuardianProfileCard: () => null }));
vi.mock("@/components/child/ManagedHandoverCard", () => ({ ManagedHandoverCard: () => null }));
vi.mock("@/components/child/UnfinishedChildProfilesPrompt", () => ({
  UnfinishedChildProfilesPrompt: () => null,
}));
vi.mock("@/components/follow/FollowRequestsPanel", () => ({ FollowRequestsPanel: () => null }));
vi.mock("@/components/ProfileSwitcher", () => ({ ProfileSwitcher: () => null }));

import { Route } from "@/routes/parent.index";

const ParentCenter = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const NO_CHILDREN = "No children yet";
const ROSTER_ERROR = "Couldn't load your children.";
const ROSTER_HINT = "Check your connection, then try again.";
const SWITCH = { name: "Switch to Sam's profile" };
const DELETE = { name: "Delete Sam's profile" };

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
  controls: DEFAULT_CHILD_CONTROLS,
  managed: true,
};

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ParentCenter />
    </QueryClientProvider>,
  );
}

/** Every roster control a guardian could act on: a child's card, and the open child's switch and delete. */
function expectNoRosterActions() {
  expect(document.querySelector('[id^="child-tab-"]')).toBeNull();
  expect(screen.queryByRole("button", SWITCH)).toBeNull();
  expect(screen.queryByRole("button", DELETE)).toBeNull();
}

beforeEach(() => {
  env.listMyChildren.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  onlineManager.setOnline(true);
});

describe("Parent Center roster", () => {
  it("shows an error with a retry, not 'No children yet', when the roster read fails", async () => {
    env.listMyChildren.mockRejectedValue(new Error("network down"));
    show();

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(ROSTER_ERROR)).toBeTruthy();
    expect(within(alert).getByText(ROSTER_HINT)).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(NO_CHILDREN)).toBeNull();
    expectNoRosterActions();
  });

  it("reads the roster again on 'Try again', says it is loading meanwhile, and shows the child once it answers", async () => {
    env.listMyChildren.mockRejectedValueOnce(new Error("network down"));
    let answer: (v: GuardianChild[]) => void = () => {};
    env.listMyChildren.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    show();

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    // With no earlier list held, the retry puts the read back to pending, so the page shows "Loading…" (not a
    // disabled "Retrying…", which needs an earlier list) and still no child's actions.
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(ROSTER_ERROR)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retrying…" })).toBeNull();
    expectNoRosterActions();

    await act(async () => answer([sam]));
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
    expect(document.querySelector("#child-tab-c1")).not.toBeNull();
    expect(screen.queryByText(ROSTER_ERROR)).toBeNull();
    expect(env.listMyChildren).toHaveBeenCalledTimes(2);
  });

  it("says 'No children yet' only for a read that answered with none", async () => {
    env.listMyChildren.mockResolvedValue([]);
    show();

    expect(await screen.findByText(NO_CHILDREN)).toBeTruthy();
    expect(screen.queryByText(ROSTER_ERROR)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says it is loading, not 'No children yet', while the read has not answered", async () => {
    env.listMyChildren.mockReturnValue(new Promise(() => {}));
    show();

    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(NO_CHILDREN)).toBeNull();
    expect(screen.queryByText(ROSTER_ERROR)).toBeNull();
    expectNoRosterActions();
  });

  it("says it is loading, not 'No children yet', while React Query holds the read offline", async () => {
    // Offline, React Query does not run the read: it holds it with no data and no error, and isLoading is false.
    onlineManager.setOnline(false);
    env.listMyChildren.mockResolvedValue([sam]);
    show();

    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(qc.getQueryState(["guardian-children", "g1"])?.fetchStatus).toBe("paused");
    expect(screen.queryByText(NO_CHILDREN)).toBeNull();
    expect(env.listMyChildren).not.toHaveBeenCalled();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
  });

  it("takes every child's actions away when a later read fails, even with the earlier list still held", async () => {
    env.listMyChildren.mockResolvedValueOnce([sam]);
    show();
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
    expect(screen.getByRole("button", DELETE)).toBeTruthy();

    env.listMyChildren.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["guardian-children"] }).catch(() => {});
    });

    // The earlier list is still in the cache: the error, not that list, is what the page shows.
    expect(qc.getQueryState(["guardian-children", "g1"])?.status).toBe("error");
    expect(qc.getQueryData(["guardian-children", "g1"])).toEqual([sam]);
    expect(await screen.findByText(ROSTER_ERROR)).toBeTruthy();
    expect(screen.queryByText(NO_CHILDREN)).toBeNull();
    expectNoRosterActions();
  });

  it("keeps the retry disabled while it runs, with the earlier list still held", async () => {
    env.listMyChildren.mockResolvedValueOnce([sam]);
    show();
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
    env.listMyChildren.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["guardian-children"] }).catch(() => {});
    });

    let answer: (v: GuardianChild[]) => void = () => {};
    env.listMyChildren.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    const retrying = await screen.findByRole("button", { name: "Retrying…" });
    expect((retrying as HTMLButtonElement).disabled).toBe(true);
    expectNoRosterActions();

    await act(async () => answer([sam]));
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
    expect(screen.queryByText(ROSTER_ERROR)).toBeNull();
  });
});
