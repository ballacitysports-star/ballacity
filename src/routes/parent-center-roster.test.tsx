// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const env = vi.hoisted(() => ({ listMyChildren: vi.fn(), getChildFootprint: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/child-safety.functions", () => ({
  listMyChildren: () => env.listMyChildren(),
  listMyParentRequests: vi.fn(async () => []),
  getChildFootprint: (a: unknown) => env.getChildFootprint(a),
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
/** `seed` fills the cache before the page renders, as an earlier visit would have. */
function show(seed?: (client: QueryClient) => void) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(qc);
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

const FOOTPRINT = { reels: 4, hiddenReels: 1, games: 2, conversations: 3, availabilities: 0 };

beforeEach(() => {
  env.listMyChildren.mockReset();
  env.getChildFootprint.mockReset();
  env.getChildFootprint.mockResolvedValue(FOOTPRINT);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  onlineManager.setOnline(true);
});

describe("Parent Center roster", () => {
  it("names the day of a child's next game as every other screen does, wherever the parent is", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T20:00:00Z"));
    try {
      // All day on Saturday, December 19, from midnight in New York: Friday evening in Los Angeles.
      const nextGame = { title: "Open run", at: "2026-12-19T05:00:00.000Z" };
      env.listMyChildren.mockResolvedValue([{ ...sam, upcomingGames: 1, nextGame }]);
      show();
      const panel = await screen.findByText(/Next up:/);
      expect(panel.textContent).toBe("Next up: Open run Saturday");
      expect(screen.getByText(/Next:/).textContent).toBe("Next: Open run Saturday");
    } finally {
      vi.useRealTimers();
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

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

/**
 * The open child's Videos, Games and Chats counts. A failed read used to hide them without a word. They now say
 * "Loading…" until an answer (offline too), show an error with "Try again" when the read failed with nothing to show,
 * and stay on screen when a later refresh fails. 0 is shown only when the read answered 0.
 */
describe("Parent Center: the child's activity counts", () => {
  const FOOTPRINT_ERROR = "Couldn't load this child's activity.";
  const FOOTPRINT_HINT = "It's usually temporary — try again in a moment.";
  const FOOTPRINT_KEY = ["child-footprint", "c1"];

  /** The open child's panel, once the roster has answered. */
  async function childPanel() {
    expect(await screen.findByRole("button", SWITCH)).toBeTruthy();
    return document.getElementById("child-panel-c1") as HTMLElement;
  }

  /** The three counts, label by label, as the page shows them. */
  function counts(panel: HTMLElement) {
    return ["Videos", "Games", "Chats"].map(
      (label) => within(panel).queryByText(label)?.previousElementSibling?.textContent ?? null,
    );
  }

  /**
   * The activity block: the element right after the Teams and Upcoming games summary. Other cards in the panel (the
   * public XP switch) say "Loading…" too, so the Loading checks compare this block's whole text.
   */
  function activity(panel: HTMLElement) {
    const summary = within(panel)
      .getByText(/Upcoming games/)
      .closest(".rounded-xl");
    return summary?.nextElementSibling as HTMLElement;
  }

  it("shows the counts once the read answers, with 0 only for an answer of 0", async () => {
    env.listMyChildren.mockResolvedValue([sam]);
    env.getChildFootprint.mockResolvedValue({ ...FOOTPRINT, games: 0 });
    show();
    const panel = await childPanel();
    await within(panel).findByText("Videos");
    expect(counts(panel)).toEqual(["4", "0", "3"]);
    expect(env.getChildFootprint).toHaveBeenCalledWith({ data: { childUserId: "c1" } });
    expect(within(panel).queryByRole("alert")).toBeNull();
    expect(activity(panel).textContent).not.toContain("Loading…");
  });

  it("says Loading…, not counts of 0, until the read answers", async () => {
    env.listMyChildren.mockResolvedValue([sam]);
    env.getChildFootprint.mockReturnValue(new Promise(() => {}));
    show();
    const panel = await childPanel();
    expect(activity(panel).textContent).toBe("Loading…");
    expect(counts(panel)).toEqual([null, null, null]);
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("says Loading…, not counts of 0, while React Query holds the read offline", async () => {
    onlineManager.setOnline(false);
    env.listMyChildren.mockResolvedValue([sam]);
    show((client) => client.setQueryData(["guardian-children", "g1"], [sam]));
    const panel = await childPanel();
    expect(activity(panel).textContent).toBe("Loading…");
    expect(qc.getQueryState(FOOTPRINT_KEY)?.fetchStatus).toBe("paused");
    expect(env.getChildFootprint).not.toHaveBeenCalled();
    expect(counts(panel)).toEqual([null, null, null]);

    act(() => onlineManager.setOnline(true));
    await within(panel).findByText("Videos");
    expect(counts(panel)).toEqual(["4", "2", "3"]);
  });

  it("shows an error with Try again, not hidden or 0 counts, when the read fails", async () => {
    env.listMyChildren.mockResolvedValue([sam]);
    env.getChildFootprint.mockRejectedValue(
      new Error("canceling statement due to statement timeout"),
    );
    show();
    const panel = await childPanel();
    const alert = await within(panel).findByRole("alert");
    expect(within(alert).getByText(FOOTPRINT_ERROR)).toBeTruthy();
    expect(within(alert).getByText(FOOTPRINT_HINT)).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(alert.className).toContain("py-5");
    expect(screen.queryByText(/canceling statement/)).toBeNull();
    expect(counts(panel)).toEqual([null, null, null]);
    expect(activity(panel).textContent).not.toContain("Loading…");
    // The rest of the child's panel is still there.
    expect(screen.getByRole("button", DELETE)).toBeTruthy();
  });

  it("reads again on Try again, saying Loading… meanwhile, then shows the counts", async () => {
    env.listMyChildren.mockResolvedValue([sam]);
    let answer: (v: typeof FOOTPRINT) => void = () => {};
    env.getChildFootprint
      .mockRejectedValueOnce(new Error("network down"))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    show();
    const panel = await childPanel();
    fireEvent.click(await within(panel).findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(activity(panel).textContent).toBe("Loading…"));
    expect(within(panel).queryByRole("alert")).toBeNull();

    await act(async () => answer(FOOTPRINT));
    await within(panel).findByText("Videos");
    expect(counts(panel)).toEqual(["4", "2", "3"]);
    expect(env.getChildFootprint).toHaveBeenCalledTimes(2);
  });

  it("keeps the counts on screen, with no alert, when a later refresh fails", async () => {
    env.listMyChildren.mockResolvedValue([sam]);
    env.getChildFootprint.mockResolvedValueOnce(FOOTPRINT).mockRejectedValue(new Error("boom"));
    show();
    const panel = await childPanel();
    await within(panel).findByText("Videos");
    // React Query tells the page on a later task (setTimeout 0).
    await act(async () => {
      await qc.refetchQueries({ queryKey: FOOTPRINT_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(FOOTPRINT_KEY)?.status).toBe("error");
    expect(counts(panel)).toEqual(["4", "2", "3"]);
    expect(within(panel).queryByRole("alert")).toBeNull();
  });
});
