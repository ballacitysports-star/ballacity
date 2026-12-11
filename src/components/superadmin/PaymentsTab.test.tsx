// @vitest-environment jsdom
/**
 * The Payments tab's lists come from one read. While it loads or after it fails, the payment health card (which reads
 * its own data) still renders, and a failed read says so and offers "Try again" instead of "Loading…" for good. Lists
 * already on screen stay there when a later refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
const loadPayments = vi.fn();
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListPayments: (a: unknown) => loadPayments(a),
  superadminSetSubmissionStatus: vi.fn(),
  superadminTogglePaymentMethod: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/superadmin/PaymentHealthCard", () => ({
  PaymentHealthCard: () => <div>Payment health</div>,
}));

import { PaymentsTab } from "./PaymentsTab";

const payments = () => ({
  submissions: [],
  methods: [],
  settings: [],
  purchases: [],
  subscriptions: [],
  events: [],
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <PaymentsTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  loadPayments.mockReset();
});

describe("PaymentsTab", () => {
  it("renders the payment health card while the lists load", () => {
    loadPayments.mockReturnValue(new Promise(() => {}));
    renderTab();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByText("Payment health")).toBeTruthy();
    expect(screen.queryByText("Payment submissions")).toBeNull();
  });

  it("shows an error with Try again when the read fails, and keeps the health card", async () => {
    loadPayments.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load payments.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    // ErrorState's full-page padding gives way to the compact one; the alert spans both columns like the lists.
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(alert.className).toContain("lg:col-span-2");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Payment health")).toBeTruthy();
    expect(screen.queryByText("Payment submissions")).toBeNull();
  });

  it("loads the lists again on Try again, showing their loading state meanwhile", async () => {
    let answer!: (v: unknown) => void;
    loadPayments
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(payments());
    expect(await screen.findByText("Payment submissions")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("None yet.")).toBeTruthy();
    expect(screen.getByText("Payment health")).toBeTruthy();
    expect(loadPayments).toHaveBeenCalledTimes(2);
  });

  it("keeps the lists on screen, with no alert, when a later refresh fails", async () => {
    loadPayments.mockResolvedValueOnce(payments()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("Payment submissions")).toBeTruthy();
    // A refresh (window focus, or the invalidation after an action), run now. It fails, and the query holds the
    // earlier answer. React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-payments"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadPayments).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-payments"])?.status).toBe("error");
    expect(screen.getByText("Payment submissions")).toBeTruthy();
    expect(screen.getByText("None yet.")).toBeTruthy();
    expect(screen.getByText("Payment health")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
