// @vitest-environment jsdom
/**
 * The account sheet in the Users tab reads the account on open. A failed read says so and offers "Try again" instead
 * of "Loading…" for good, and shows none of the account's actions. The account list does the same: a failed read is
 * never "No accounts found." and "0 accounts".
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const USER = "44444444-4444-4444-8444-444444444444";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
const loadDetail = vi.fn();
const listUsers = vi.fn();
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListUsers: (a: unknown) => listUsers(a),
  superadminUserDetail: (a: unknown) => loadDetail(a),
  superadminSetRole: vi.fn(),
  superadminSuspendUser: vi.fn(),
  superadminUpdateProfile: vi.fn(),
  superadminForceSignOut: vi.fn(),
  superadminDeleteUser: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { UsersTab } from "./UsersTab";

const users = () => ({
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
});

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
  render(
    <QueryClientProvider client={qc}>
      <UsersTab currentUserId="55555555-5555-4555-8555-555555555555" />
    </QueryClientProvider>,
  );
  return qc;
}

async function openAccount() {
  fireEvent.click(await screen.findByText("Sam Example"));
}

afterEach(cleanup);
beforeEach(() => {
  loadDetail.mockReset();
  listUsers.mockReset();
  listUsers.mockResolvedValue(users());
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

describe("UsersTab account list", () => {
  it("shows an error with Try again when the list read fails, not an empty list", async () => {
    listUsers.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load accounts.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No accounts found.")).toBeNull();
    expect(screen.queryByText(/accounts$/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("reads the list again on Try again, showing Loading meanwhile, then the accounts", async () => {
    let answer!: (v: unknown) => void;
    listUsers
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(users());
    expect(await screen.findByText("Sam Example")).toBeTruthy();
    expect(screen.getByText("1 accounts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listUsers).toHaveBeenCalledTimes(2);
  });

  it("says No accounts found. when the read answers with none", async () => {
    listUsers.mockResolvedValue({ total: 0, users: [] });
    renderTab();
    expect(await screen.findByText("No accounts found.")).toBeTruthy();
    expect(screen.getByText("0 accounts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the list on screen, with no alert, when a later refresh fails", async () => {
    listUsers.mockResolvedValueOnce(users()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("Sam Example")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-users"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listUsers).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-users", "", 0])?.status).toBe("error");
    expect(screen.getByText("Sam Example")).toBeTruthy();
    expect(screen.getByText("1 accounts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("UsersTab account emails", () => {
  const withEmail = (email: string | null, emailFailed: boolean) => ({
    total: 1,
    users: [{ ...users().users[0], email, emailFailed }],
  });

  it("says couldn't load email, never no email, when the account's email lookup failed", async () => {
    listUsers.mockResolvedValue(withEmail(null, true));
    renderTab();
    expect(await screen.findByText("Sam Example")).toBeTruthy();
    expect(screen.getByText(/^couldn't load email · player$/)).toBeTruthy();
    expect(screen.queryByText(/no email/)).toBeNull();
  });

  it("says no email for an account that has none", async () => {
    listUsers.mockResolvedValue(withEmail(null, false));
    renderTab();
    expect(await screen.findByText(/^no email · player$/)).toBeTruthy();
    expect(screen.queryByText(/couldn't load email/)).toBeNull();
  });

  it("shows the email it found", async () => {
    listUsers.mockResolvedValue(withEmail("sam@example.test", false));
    renderTab();
    expect(await screen.findByText(/^sam@example\.test · player$/)).toBeTruthy();
  });
});
