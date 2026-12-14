// @vitest-environment jsdom
/**
 * Suspending an account also signs it out. The suspension is saved even when the sign-out fails, so the server answers
 * sessionsRevoked: false instead of failing; the tab must then warn rather than say "Done".
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const USER = "44444444-4444-4444-8444-444444444444";

const h = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  suspend: vi.fn(),
  suspendedAt: null as string | null,
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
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
        suspended_at: h.suspendedAt,
        roles: [],
      },
    ],
  }),
  superadminUserDetail: async () => ({
    profile: { id: USER, display_name: "Sam Example", suspended_at: h.suspendedAt },
    email: "sam@example.test",
    lastSignInAt: null,
    roles: [],
    teams: [],
    orgs: [],
    games: [],
    availability: [],
    reports: [],
    blocks: [],
    purchases: [],
    subscriptions: [],
  }),
  superadminSetRole: vi.fn(),
  superadminSuspendUser: (a: unknown) => h.suspend(a),
  superadminUpdateProfile: vi.fn(),
  superadminForceSignOut: vi.fn(),
  superadminDeleteUser: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { UsersTab } from "./UsersTab";

const WARNING =
  "Suspended, but their open sessions could not be signed out. Use Force sign-out to try again.";

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <UsersTab currentUserId="55555555-5555-4555-8555-555555555555" />
    </QueryClientProvider>,
  );
}

/** Opens the account, presses `button`, and confirms with a reason (and the word, when one is asked for). */
async function confirmAction(button: string, title: string, word?: string) {
  fireEvent.click(await screen.findByText("Sam Example"));
  fireEvent.click(await screen.findByRole("button", { name: button }));
  const dialog = await screen.findByRole("dialog", { name: title });
  fireEvent.change(within(dialog).getByPlaceholderText("Why are you doing this?"), {
    target: { value: "spam" },
  });
  if (word) {
    const [, wordInput] = within(dialog).getAllByRole("textbox");
    fireEvent.change(wordInput!, { target: { value: word } });
  }
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
}

afterEach(cleanup);
beforeEach(() => {
  h.toast.success.mockReset();
  h.toast.error.mockReset();
  h.toast.warning.mockReset();
  h.suspend.mockReset();
  h.suspendedAt = null;
});

describe("UsersTab suspend", () => {
  it("warns, and does not say Done, when the account could not be signed out", async () => {
    h.suspend.mockResolvedValue({ ok: true, sessionsRevoked: false });
    renderTab();
    await confirmAction("Suspend account", "Suspend account", "SUSPEND");
    await waitFor(() => expect(h.toast.warning).toHaveBeenCalledTimes(1));
    expect(h.toast.warning).toHaveBeenCalledWith(WARNING);
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(h.suspend).toHaveBeenCalledWith({
      data: { userId: USER, suspend: true, reason: "spam" },
    });
  });

  it("says Done when the account was suspended and signed out", async () => {
    h.suspend.mockResolvedValue({ ok: true, sessionsRevoked: true });
    renderTab();
    await confirmAction("Suspend account", "Suspend account", "SUSPEND");
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Done"));
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it("says Done when an account is restored, which signs nobody out", async () => {
    h.suspendedAt = "2026-12-01T00:00:00Z";
    h.suspend.mockResolvedValue({ ok: true, sessionsRevoked: null });
    renderTab();
    await confirmAction("Restore account", "Restore account");
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Done"));
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it("shows the fallback words, not the server's, when the suspension fails", async () => {
    h.suspend.mockRejectedValue(new Error('relation "public.profiles" does not exist'));
    renderTab();
    await confirmAction("Suspend account", "Suspend account", "SUSPEND");
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledTimes(1));
    expect(h.toast.error).toHaveBeenCalledWith("Couldn't update this user.");
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.warning).not.toHaveBeenCalled();
  });
});
