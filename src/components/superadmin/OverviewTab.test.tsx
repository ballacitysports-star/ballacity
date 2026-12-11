// @vitest-environment jsdom
/**
 * The Overview's stats are one slow read of about two dozen counts. While it loads or after it fails, the cards that
 * read their own data (the pilot funnel, the scheduled jobs) still render, and a failed read says so and offers
 * "Try again" instead of "Loading…" for good. Stats already on screen stay there when a later refresh fails.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));
const loadOverview = vi.fn();
vi.mock("@/lib/superadmin.functions", () => ({
  superadminOverview: (a: unknown) => loadOverview(a),
}));
vi.mock("./FunnelCard", () => ({ FunnelCard: () => <div>Pilot funnel</div> }));
vi.mock("./ScheduledJobsCard", () => ({ ScheduledJobsCard: () => <div>Scheduled jobs</div> }));

import { OverviewTab } from "./OverviewTab";

const COUNT_KEYS = [
  "users",
  "suspended",
  "games",
  "upcoming",
  "teams",
  "gyms",
  "availability",
  "openAvailability",
  "reviews",
  "flaggedReviews",
  "reports",
  "openReports",
  "messages",
  "purchases",
  "subscriptions",
  "reels",
  "joinRequests",
  "pendingJoins",
  "payments",
  "pendingPayments",
] as const;

const overview = () => ({
  counts: Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])),
  byType: { player: 2 },
  recentAudit: [],
  signins: [],
  denials: [],
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OverviewTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  loadOverview.mockReset();
});

describe("OverviewTab", () => {
  it("renders the funnel and scheduled jobs cards while the stats load", () => {
    loadOverview.mockReturnValue(new Promise(() => {}));
    renderTab();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByText("Pilot funnel")).toBeTruthy();
    expect(screen.getByText("Scheduled jobs")).toBeTruthy();
    expect(screen.queryByText("Accounts")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again when the stats read fails, and keeps the cards", async () => {
    loadOverview.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the overview stats.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    // ErrorState's full-page padding gives way to the compact one, so the alert sits in the tab like a card.
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Pilot funnel")).toBeTruthy();
    expect(screen.getByText("Scheduled jobs")).toBeTruthy();
    expect(screen.queryByText("Accounts")).toBeNull();
  });

  it("loads the stats again on Try again, showing their loading state meanwhile", async () => {
    let answer!: (v: unknown) => void;
    loadOverview
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Pilot funnel")).toBeTruthy();
    answer(overview());
    expect(await screen.findByText("Accounts")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadOverview).toHaveBeenCalledTimes(2);
  });

  it("shows the stats and the cards built from them once the read answers", async () => {
    loadOverview.mockResolvedValue(overview());
    renderTab();
    expect(await screen.findByText("Accounts")).toBeTruthy();
    expect(screen.getByText("Accounts by profile type")).toBeTruthy();
    expect(screen.getByText("player: 2")).toBeTruthy();
    expect(screen.getByText("No actions yet.")).toBeTruthy();
    expect(screen.getByText("Pilot funnel")).toBeTruthy();
    expect(screen.getByText("Scheduled jobs")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the stats on screen, with no alert, when a later refresh fails", async () => {
    loadOverview.mockResolvedValueOnce(overview()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("Accounts")).toBeTruthy();
    // The 60 s refresh, run now. It fails, and the query holds the earlier answer. React Query tells the tab on a
    // later task (setTimeout 0), so that task runs inside act too, before anything is checked.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-overview"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadOverview).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-overview"])?.status).toBe("error");
    expect(screen.getByText("Accounts")).toBeTruthy();
    expect(screen.getByText("Accounts by profile type")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
