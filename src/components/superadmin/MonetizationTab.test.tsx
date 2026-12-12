// @vitest-environment jsdom
/**
 * Revenue figures come only from an answer. A failed read shows a fixed sentence with "Try again", never the error's
 * text or code. A read still waiting (even offline) shows Loading, and figures already on screen stay, with no error
 * beside them, when a later refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const loadAnalytics = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/monetization/analytics.functions", () => ({
  monetizationAnalytics: (a: unknown) => loadAnalytics(a),
}));
vi.mock("@/components/superadmin/MonetizationSettingsPanel", () => ({
  MonetizationSettingsPanel: () => null,
}));

import { MonetizationTab } from "./MonetizationTab";

const KEY = ["monetization-analytics", "sandbox"];

const answer = (
  byProduct: Record<string, { name: string; active: number; mrrCents: number }> = {},
) => ({
  environment: "sandbox",
  generatedAt: "2026-12-01T10:00:00Z",
  subscriptions: {
    active: 3,
    newLast30d: 1,
    cancelledLast30d: 1,
    pastDue: 0,
    churnRate: 0.25,
    mrrCents: 14700,
    tierMix: {},
    byProduct,
  },
  transactions: {
    count: 2,
    revenueCents: 2000,
    revenueLast30dCents: 1000,
    refunds: 0,
    failures: 0,
  },
  totals: {
    revenueLast30dCents: 15700,
    subscriptionShareCents: 14700,
    transactionShareCents: 1000,
  },
  reach: {
    players: 40,
    payingUsers: 4,
    conversionRate: 0.1,
    hostsWithPaymentMethods: 2,
    paidGames: 5,
  },
  directHostPaymentsNote: "Direct host payments are settled between host and player.",
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MonetizationTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  loadAnalytics.mockReset();
});

describe("MonetizationTab revenue", () => {
  it("shows the revenue figures it gets back", async () => {
    loadAnalytics.mockResolvedValue(
      answer({ team: { name: "Team plan", active: 3, mrrCents: 14700 } }),
    );
    renderTab();
    expect(await screen.findByText("Revenue (last 30 days)")).toBeTruthy();
    expect(screen.getByText("$157.00")).toBeTruthy();
    expect(screen.getByText("Team plan")).toBeTruthy();
    expect(loadAnalytics).toHaveBeenCalledWith({ data: { environment: "sandbox" } });
  });

  it("says No active subscriptions yet. when the read answers with none", async () => {
    loadAnalytics.mockResolvedValue(answer());
    renderTab();
    expect(await screen.findByText("No active subscriptions yet.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a fixed error with Try again when the read fails, never its text or code", async () => {
    loadAnalytics.mockRejectedValue(new Error("SUPERADMIN_ONLY"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load revenue.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("SUPERADMIN_ONLY");
    expect(document.body.textContent).not.toContain("You don't have access to that.");
    expect(screen.queryByText("Loading revenue…")).toBeNull();
    expect(screen.queryByText("Revenue (last 30 days)")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the figures", async () => {
    let resolve!: (v: unknown) => void;
    loadAnalytics
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading revenue…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(answer());
    expect(await screen.findByText("Revenue (last 30 days)")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadAnalytics).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not a blank, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderTab();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(loadAnalytics).not.toHaveBeenCalled();
    expect(screen.getByText("Loading revenue…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("No active subscriptions yet.")).toBeNull();
  });

  it("shows Loading for Live picked while offline", async () => {
    loadAnalytics.mockResolvedValue(answer());
    const qc = renderTab();
    expect(await screen.findByText("Revenue (last 30 days)")).toBeTruthy();
    onlineManager.setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "Live" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(["monetization-analytics", "live"])?.fetchStatus).toBe("paused");
    expect(loadAnalytics).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Loading revenue…")).toBeTruthy();
    expect(screen.queryByText("Revenue (last 30 days)")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the figures on screen, with no error beside them, when a later refresh fails", async () => {
    loadAnalytics
      .mockResolvedValueOnce(answer())
      .mockRejectedValueOnce(new Error("SUPERADMIN_ONLY"));
    const qc = renderTab();
    expect(await screen.findByText("Revenue (last 30 days)")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadAnalytics).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("Revenue (last 30 days)")).toBeTruthy();
    expect(screen.getByText("$157.00")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Couldn't load revenue/)).toBeNull();
    expect(document.body.textContent).not.toContain("SUPERADMIN_ONLY");
  });
});
