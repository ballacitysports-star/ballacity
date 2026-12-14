// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { DEFAULT_CHILD_CONTROLS } from "@/lib/child-policy";
import type { GuardianChild } from "@/lib/child-safety.functions";

/**
 * The Parent Center's family sharing and public XP switches (/parent: FamilyPostLink, PublicXpToggle). They used to be
 * drawn straight from the reads, under "Off until you turn it on.", so a read that failed, was still loading or was held
 * offline showed private links, team sharing and public XP as OFF (and the child's own view as ON) whatever was stored.
 * A switch is now drawn only from an answer: until then the card says Loading…, and a failed read offers Try again.
 * Turning a sharing switch off saves OFF before stopping what it shared; if the stop fails, the guardian is told so
 * (never "Couldn't save"), the switch is re-read, and Try again sends OFF again.
 * Rendered with the real page; only the server functions and the page's other sections are stubbed.
 */
const env = vi.hoisted(() => ({
  listMyChildren: vi.fn(),
  postsEnabled: vi.fn(),
  getSharing: vi.fn(),
  getView: vi.fn(),
  setSharing: vi.fn(),
  setView: vi.fn(),
  getXp: vi.fn(),
  setXp: vi.fn(),
}));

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
  getFamilyPostsEnabled: () => env.postsEnabled(),
}));
vi.mock("@/lib/public-xp.functions", () => ({
  getChildPublicXp: (arg: unknown) => env.getXp(arg),
  setChildPublicXp: (arg: unknown) => env.setXp(arg),
}));
vi.mock("@/lib/family-clips.functions", () => ({
  getChildFamilySharing: (arg: unknown) => env.getSharing(arg),
  getChildFamilyView: (arg: unknown) => env.getView(arg),
  setChildFamilySharing: (arg: unknown) => env.setSharing(arg),
  setChildFamilyView: (arg: unknown) => env.setView(arg),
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

const VIEW = "Sam Rivera can watch family clips";
const LINKS = "Allow private links for Sam Rivera";
const TEAM = "Allow sharing with a team for Sam Rivera";
const XP = "Show Sam Rivera's level and XP publicly";
const SHARING_ERROR = "Couldn't load these sharing settings.";
const XP_ERROR = "Couldn't load this setting.";
const SAVE_FAILED = "Couldn't save this setting. Please try again.";
const OFF_UNFINISHED =
  "Sharing is off, but some shared items couldn't be stopped. Please try again.";

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ParentCenter />
    </QueryClientProvider>,
  );
}

const sw = (name: string) => screen.queryByRole("switch", { name });
const checked = (name: string) => screen.getByRole("switch", { name }).getAttribute("aria-checked");
/** The family clips card, found by its heading once the card is on screen. */
const clipsCard = async () =>
  (await screen.findByText("Add a clip of Sam Rivera")).parentElement as HTMLElement;
/** The public XP card. */
const xpCard = async () =>
  (await screen.findByText(/Show Sam Rivera.s level and XP publicly/)).closest(
    ".rounded-xl",
  ) as HTMLElement;
const never = () => new Promise<never>(() => {});

beforeEach(() => {
  for (const f of Object.values(env)) f.mockReset();
  env.listMyChildren.mockResolvedValue([sam]);
  env.postsEnabled.mockResolvedValue({ enabled: true });
  env.getSharing.mockResolvedValue({ links: false, team: false });
  env.getView.mockResolvedValue({ enabled: true });
  env.getXp.mockResolvedValue({ enabled: false });
  env.setSharing.mockResolvedValue({ ok: true });
  env.setView.mockResolvedValue({ enabled: false });
  env.setXp.mockResolvedValue({ enabled: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  onlineManager.setOnline(true);
});

describe("Parent Center family sharing switches", () => {
  it("draws no switch before the reads answer, and says Loading…", async () => {
    env.getSharing.mockImplementation(never);
    env.getView.mockImplementation(never);
    show();
    const card = await clipsCard();
    expect(within(card).getByText("Loading…")).toBeTruthy();
    expect(sw(VIEW)).toBeNull();
    expect(sw(LINKS)).toBeNull();
    expect(sw(TEAM)).toBeNull();
    expect(within(card).queryByText(/Off until you turn it on\./)).toBeNull();
  });

  it("draws no switch while React Query holds the reads offline, and the stored state once back", async () => {
    env.getSharing.mockResolvedValue({ links: true, team: true });
    show();
    await clipsCard();
    await act(async () => onlineManager.setOnline(false));
    await act(async () => {
      await qc.resetQueries({ queryKey: ["child-family-sharing"] });
      // React Query hands the new state to the page on a timer.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(qc.getQueryState(["child-family-sharing", "c1"])?.fetchStatus).toBe("paused");
    expect(sw(LINKS)).toBeNull();
    expect(sw(TEAM)).toBeNull();
    expect(screen.queryByText(SHARING_ERROR)).toBeNull();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("switch", { name: LINKS })).toBeTruthy();
    expect(checked(LINKS)).toBe("true");
    expect(checked(TEAM)).toBe("true");
  });

  it("offers Try again, never OFF, when the sharing read fails, and draws what is stored once it answers", async () => {
    env.getSharing.mockRejectedValueOnce(new Error("Couldn't load your sharing settings."));
    env.getSharing.mockResolvedValueOnce({ links: true, team: false });
    show();

    const card = await clipsCard();
    const alert = await within(card).findByRole("alert");
    expect(within(alert).getByText(SHARING_ERROR)).toBeTruthy();
    expect(sw(VIEW)).toBeNull();
    expect(sw(LINKS)).toBeNull();
    expect(sw(TEAM)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("switch", { name: LINKS })).toBeTruthy();
    expect(checked(LINKS)).toBe("true");
    expect(checked(TEAM)).toBe("false");
    expect(checked(VIEW)).toBe("true");
    expect(screen.queryByText(SHARING_ERROR)).toBeNull();
    expect(env.getSharing).toHaveBeenCalledTimes(2);
  });

  it("offers Try again, never ON, when the child's own view read fails, and draws what is stored once it answers", async () => {
    env.getView.mockRejectedValueOnce(new Error("Couldn't load your sharing settings."));
    env.getView.mockResolvedValueOnce({ enabled: false });
    show();

    const card = await clipsCard();
    const alert = await within(card).findByRole("alert");
    expect(within(alert).getByText(SHARING_ERROR)).toBeTruthy();
    expect(sw(VIEW)).toBeNull();
    expect(sw(LINKS)).toBeNull();
    expect(sw(TEAM)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("switch", { name: VIEW })).toBeTruthy();
    expect(checked(VIEW)).toBe("false");
    expect(checked(LINKS)).toBe("false");
    expect(checked(TEAM)).toBe("false");
    expect(screen.queryByText(SHARING_ERROR)).toBeNull();
    expect(env.getView).toHaveBeenCalledTimes(2);
  });

  it("draws what is stored when the reads answer, as before", async () => {
    env.getSharing.mockResolvedValue({ links: false, team: true });
    env.getView.mockResolvedValue({ enabled: false });
    show();
    expect(await screen.findByRole("switch", { name: TEAM })).toBeTruthy();
    expect(checked(VIEW)).toBe("false");
    expect(checked(LINKS)).toBe("false");
    expect(checked(TEAM)).toBe("true");
    expect(screen.getAllByText(/Off until you turn it on\./)).toHaveLength(3);
  });

  it("keeps the switches when a later refresh fails", async () => {
    env.getSharing.mockResolvedValueOnce({ links: true, team: false });
    show();
    expect(await screen.findByRole("switch", { name: LINKS })).toBeTruthy();

    env.getSharing.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["child-family-sharing"] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(qc.getQueryState(["child-family-sharing", "c1"])?.status).toBe("error");
    expect(checked(LINKS)).toBe("true");
    expect(screen.queryByText(SHARING_ERROR)).toBeNull();
  });

  it("says a failed save failed, never 'Turned off'", async () => {
    env.getSharing.mockResolvedValue({ links: true, team: false });
    env.setSharing.mockRejectedValue(new Error(SAVE_FAILED));
    show();
    fireEvent.click(await screen.findByRole("switch", { name: LINKS }));
    await act(async () => {});
    expect(env.setSharing).toHaveBeenCalledWith({
      data: { childUserId: "c1", kind: "link", enabled: false },
    });
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says OFF is saved but the stop did not finish, never 'couldn't save', and shows what is stored", async () => {
    env.getSharing.mockResolvedValueOnce({ links: true, team: false });
    env.getSharing.mockResolvedValue({ links: false, team: false });
    env.setSharing.mockRejectedValueOnce(new Error(OFF_UNFINISHED));
    show();
    fireEvent.click(await screen.findByRole("switch", { name: LINKS }));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(OFF_UNFINISHED, {
      duration: Infinity,
      action: { label: "Try again", onClick: expect.any(Function) },
    });
    expect(toast.error).not.toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    // Re-read after the failure: the switch shows the stored OFF, not the ON it showed before.
    await waitFor(() => expect(checked(LINKS)).toBe("false"));
    expect(env.getSharing).toHaveBeenCalledTimes(2);

    // Try again sends OFF again; it never turns sharing back on to retry.
    const [, options] = vi.mocked(toast.error).mock.calls[0] as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    await act(async () => options.action.onClick());
    expect(env.setSharing).toHaveBeenCalledTimes(2);
    expect(env.setSharing).toHaveBeenLastCalledWith({
      data: { childUserId: "c1", kind: "link", enabled: false },
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Turned off, and anything already shared this way has been stopped",
    );
  });

  it("re-reads after a save that failed outright, and still shows what is stored", async () => {
    env.getSharing.mockResolvedValue({ links: true, team: false });
    env.setSharing.mockRejectedValue(new Error(SAVE_FAILED));
    show();
    fireEvent.click(await screen.findByRole("switch", { name: LINKS }));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    await waitFor(() => expect(env.getSharing).toHaveBeenCalledTimes(2));
    expect(checked(LINKS)).toBe("true");
  });

  it("says a save that worked was saved, as before, and re-reads so the switch shows the stored OFF", async () => {
    env.getSharing.mockResolvedValueOnce({ links: true, team: false });
    env.getSharing.mockResolvedValue({ links: false, team: false });
    show();
    fireEvent.click(await screen.findByRole("switch", { name: LINKS }));
    await act(async () => {});
    expect(toast.success).toHaveBeenCalledWith(
      "Turned off, and anything already shared this way has been stopped",
    );
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(checked(LINKS)).toBe("false"));
    expect(env.getSharing).toHaveBeenCalledTimes(2);
  });

  it("says a failed turn-on failed, with no Try again: the unfinished words only follow a saved OFF", async () => {
    env.getSharing.mockResolvedValue({ links: false, team: false });
    env.setSharing.mockRejectedValue(new Error(OFF_UNFINISHED));
    show();
    fireEvent.click(await screen.findByRole("switch", { name: LINKS }));
    await act(async () => {});
    expect(env.setSharing).toHaveBeenCalledWith({
      data: { childUserId: "c1", kind: "link", enabled: true },
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("Parent Center public XP switch", () => {
  it("draws no switch before the read answers, and says Loading…", async () => {
    env.getXp.mockImplementation(never);
    show();
    const card = await xpCard();
    expect(within(card).getByText("Loading…")).toBeTruthy();
    expect(sw(XP)).toBeNull();
  });

  it("offers Try again, never OFF, when the read fails, and draws what is stored once it answers", async () => {
    env.getXp.mockRejectedValueOnce(new Error("Couldn't load this setting."));
    env.getXp.mockResolvedValueOnce({ enabled: true });
    show();

    const card = await xpCard();
    const alert = await within(card).findByRole("alert");
    expect(within(alert).getByText(XP_ERROR)).toBeTruthy();
    expect(sw(XP)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("switch", { name: XP })).toBeTruthy();
    expect(checked(XP)).toBe("true");
    expect(screen.queryByText(XP_ERROR)).toBeNull();
  });

  it("draws no switch while React Query holds the read offline, and the stored state once back", async () => {
    env.getXp.mockResolvedValue({ enabled: true });
    show();
    expect(await screen.findByRole("switch", { name: XP })).toBeTruthy();
    await act(async () => onlineManager.setOnline(false));
    await act(async () => {
      await qc.resetQueries({ queryKey: ["child-public-xp"] });
      // React Query hands the new state to the page on a timer.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(qc.getQueryState(["child-public-xp", "c1"])?.fetchStatus).toBe("paused");
    const card = await xpCard();
    expect(within(card).getByText("Loading…")).toBeTruthy();
    expect(sw(XP)).toBeNull();
    expect(within(card).queryByRole("alert")).toBeNull();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("switch", { name: XP })).toBeTruthy();
    expect(checked(XP)).toBe("true");
  });

  it("keeps the switch when a later refresh fails", async () => {
    env.getXp.mockResolvedValueOnce({ enabled: true });
    show();
    expect(await screen.findByRole("switch", { name: XP })).toBeTruthy();

    env.getXp.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["child-public-xp"] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(qc.getQueryState(["child-public-xp", "c1"])?.status).toBe("error");
    expect(checked(XP)).toBe("true");
    expect(screen.queryByText(XP_ERROR)).toBeNull();
  });

  it("draws what is stored when the read answers, and says a save worked, as before", async () => {
    show();
    expect(await screen.findByRole("switch", { name: XP })).toBeTruthy();
    expect(checked(XP)).toBe("false");
    fireEvent.click(screen.getByRole("switch", { name: XP }));
    await act(async () => {});
    expect(env.setXp).toHaveBeenCalledWith({ data: { childUserId: "c1", enabled: true } });
    expect(toast.success).toHaveBeenCalledWith("Level and XP are now public");
  });

  it("says a failed save failed, never 'now public'", async () => {
    env.setXp.mockRejectedValue(new Error(SAVE_FAILED));
    show();
    fireEvent.click(await screen.findByRole("switch", { name: XP }));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
