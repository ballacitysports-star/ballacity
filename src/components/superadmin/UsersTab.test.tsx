// @vitest-environment jsdom
/**
 * The account sheet in the Users tab reads the account on open. A failed read says so and offers "Try again" instead
 * of "Loading…" for good, and shows none of the account's actions.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const USER = "44444444-4444-4444-8444-444444444444";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
const loadDetail = vi.fn();
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListUsers: async () => ({
    total: 1,
    users: [
      {
        id: USER,
        display_name: "Sam Example",
        username: "sam",
        email: "sam@example.test",
        account_type: "player",
        city: null,
        suspended_at: null,
        roles: [],
      },
    ],
  }),
  superadminUserDetail: (a: unknown) => loadDetail(a),
  superadminSetRole: vi.fn(),
  superadminSuspendUser: vi.fn(),
  superadminUpdateProfile: vi.fn(),
  superadminForceSignOut: vi.fn(),
  superadminDeleteUser: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { UsersTab } from "./UsersTab";

const detail = () => ({
  profile: { id: USER, display_name: "Sam Example", suspended_at: null },
  email: "sam@example.test",
  lastSignInAt: null,
  roles: [],
  teams: [],
  orgs: [],
  games: [],
  availability: [],
  reports: [],
  purchases: [],
  subscriptions: [],
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <UsersTab currentUserId="55555555-5555-4555-8555-555555555555" />
    </QueryClientProvider>,
  );
}

async function openAccount() {
  fireEvent.click(await screen.findByText("Sam Example"));
}

afterEach(cleanup);
beforeEach(() => {
  loadDetail.mockReset();
});

describe("UsersTab account sheet", () => {
  it("shows an error with Try again when the account read fails, and no actions", async () => {
    loadDetail.mockRejectedValue(new Error("boom"));
    renderTab();
    await openAccount();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load this account.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText("Identity")).toBeNull();
    expect(screen.queryByRole("button", { name: /Suspend account/ })).toBeNull();
  });

  it("loads the account again on Try again, showing its loading state meanwhile", async () => {
    let answer!: (v: unknown) => void;
    loadDetail
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    await openAccount();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(detail());
    expect(await screen.findByText("Identity")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(loadDetail).toHaveBeenLastCalledWith({ data: { userId: USER } });
  });
});
