// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import type { PaymentHealth } from "@/lib/payment-health";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
const loadHealth = vi.fn();
vi.mock("@/lib/superadmin.functions", () => ({
  superadminPaymentHealth: (a: unknown) => loadHealth(a),
}));

import { PaymentHealthCard } from "./PaymentHealthCard";

const KEY = ["superadmin-payment-health", 90];

const health = (over: Partial<PaymentHealth> = {}): PaymentHealth => ({
  days: 90,
  since: "2026-07-24T00:00:00Z",
  submissions: {
    total: 6,
    verified: 3,
    pending: 1,
    rejected: 0,
    cancelled: 2,
    disputed: 1,
    dispute_rate_pct: 16.7,
    verified_dollars: 40,
  },
  by_type: [{ payment_type: "venmo", submissions: 5, verified: 2, disputed: 1 }],
  refunds: {
    owed_now_count: 2,
    owed_now_dollars: 20,
    owed_overdue_count: 1,
    owed_overdue_dollars: 10,
    sent_in_window: 4,
    kept_in_window: 0,
  },
  host_cancellations: {
    games_that_took_payment: 4,
    games_cancelled_after_payment: 2,
    players_affected: 2,
    dollars_affected: 20,
    rate_pct: 50,
  },
  repeat_hosts: [
    {
      host_id: "11111111-aaaa-bbbb-cccc-dddddddddddd",
      display_name: "Alex Host",
      cancelled_games: 2,
      disputes: 0,
      overdue_refunds: 1,
      problems: 3,
    },
  ],
  ...over,
});

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PaymentHealthCard />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  loadHealth.mockReset();
});

describe("PaymentHealthCard", () => {
  it("shows the headline rates, refunds owed and repeat hosts", async () => {
    loadHealth.mockResolvedValue(health());
    renderCard();
    expect(await screen.findByText("50%")).toBeTruthy();
    expect(screen.getByText(/2 of 4 paid games/)).toBeTruthy();
    expect(screen.getByText("16.7%")).toBeTruthy();
    expect(screen.getByText(/1 over 3 days \(\$10\.00\)/)).toBeTruthy();
    expect(screen.getByText("Alex Host")).toBeTruthy();
    expect(screen.getByText(/5 submitted · 2 verified · 1 disputed/)).toBeTruthy();
    expect(loadHealth).toHaveBeenCalledWith({ data: { days: 90 } });
  });

  it("shows a dash instead of a rate when nothing was paid", async () => {
    loadHealth.mockResolvedValue(
      health({
        host_cancellations: {
          games_that_took_payment: 0,
          games_cancelled_after_payment: 0,
          players_affected: 0,
          dollars_affected: 0,
          rate_pct: null,
        },
        submissions: { ...health().submissions, total: 0, disputed: 0, dispute_rate_pct: null },
        by_type: [],
        repeat_hosts: [],
      }),
    );
    renderCard();
    expect((await screen.findAllByText("—")).length).toBe(2);
    expect(screen.getByText("No payments in this window.")).toBeTruthy();
    expect(screen.getByText("None with two or more problems.")).toBeTruthy();
  });

  it("reloads for the window the admin picks", async () => {
    loadHealth.mockResolvedValue(health());
    renderCard();
    await screen.findByText("50%");
    fireEvent.click(screen.getByRole("button", { name: "365d" }));
    await waitFor(() => expect(loadHealth).toHaveBeenCalledWith({ data: { days: 365 } }));
  });

  it("says so, with Try again, when the numbers can't be loaded", async () => {
    loadHealth.mockRejectedValue(new Error("nope"));
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load payment health.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("nope");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText("No payments in this window.")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the numbers", async () => {
    let resolve!: (v: unknown) => void;
    loadHealth
      .mockRejectedValueOnce(new Error("nope"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(health());
    expect(await screen.findByText("50%")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadHealth).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an error, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderCard();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(loadHealth).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Couldn't load payment health.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows Loading for a window picked while offline", async () => {
    loadHealth.mockResolvedValue(health());
    const qc = renderCard();
    await screen.findByText("50%");
    onlineManager.setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "365d" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(["superadmin-payment-health", 365])?.fetchStatus).toBe("paused");
    expect(loadHealth).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Couldn't load payment health.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the numbers on screen, with no alert, when a later refresh fails", async () => {
    loadHealth.mockResolvedValueOnce(health()).mockRejectedValueOnce(new Error("nope"));
    const qc = renderCard();
    expect(await screen.findByText("50%")).toBeTruthy();
    // React Query tells the card on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadHealth).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("50%")).toBeTruthy();
    expect(screen.getByText("Alex Host")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Couldn't load payment health.")).toBeNull();
    expect(document.body.textContent).not.toContain("nope");
  });
});
