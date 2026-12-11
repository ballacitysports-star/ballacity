// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * /superadmin's access check. A first check that fails, after the page's own two retries, shows "We couldn't verify
 * your access right now." with Try again: not the console, and not the "Superadmin access required" toast and trip home. A
 * re-check that fails (on refocus, say) replaces the console the same way, rather than keep an answer that could not be
 * confirmed. With no answer yet (offline, say) the page says "Loading…" rather than nothing. A real "no" still sends
 * the member home. An answer is only ever used for the signed-in account: the check is keyed by the account, and an
 * answer for another account is not taken.
 *
 * The page retries a first check twice (0.8 s, then 1.6 s: retryFirstCheckOnly(…, 2), which the test client's
 * retry: false does not override), so a failed first check settles after about 2.4 s. A failed re-check is not
 * retried.
 */

const check = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());
/** The page's auth listeners, so a test can sign another account in. */
const authListeners = vi.hoisted(() => [] as Array<(event: string, session: unknown) => void>);

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminCheck: (a: unknown) => check(a),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "account-1" } } } }),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authListeners.push(cb);
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The console's tabs and panels: the page around them is what is under test.
vi.mock("@/components/superadmin/OverviewTab", () => ({
  OverviewTab: () => <p>Overview tab</p>,
}));
vi.mock("@/components/superadmin/UsersTab", () => ({ UsersTab: () => null }));
vi.mock("@/components/superadmin/ModerationTab", () => ({ ModerationTab: () => null }));
vi.mock("@/components/superadmin/ImagesTab", () => ({ ImagesTab: () => null }));
vi.mock("@/components/superadmin/PaymentsTab", () => ({ PaymentsTab: () => null }));
vi.mock("@/components/superadmin/MonetizationTab", () => ({ MonetizationTab: () => null }));
vi.mock("@/components/superadmin/OpsTab", () => ({ OpsTab: () => null }));
vi.mock("@/components/superadmin/ErrorsTab", () => ({ ErrorsTab: () => null }));
vi.mock("@/components/superadmin/AuditTab", () => ({ AuditTab: () => null }));
vi.mock("@/components/superadmin/YouthTab", () => ({ YouthTab: () => null }));
vi.mock("@/components/superadmin/AttentionStrip", () => ({ AttentionStrip: () => null }));
vi.mock("@/components/superadmin/AiControlsPanel", () => ({ AiControlsPanel: () => null }));
vi.mock("@/components/superadmin/LiveListingsTab", () => ({ LiveListingsTab: () => null }));
vi.mock("@/components/superadmin/DiscoveryTab", () => ({ DiscoveryTab: () => null }));
vi.mock("@/components/superadmin/ReelsWorkerTab", () => ({ ReelsWorkerTab: () => null }));
vi.mock("@/components/superadmin/ContentStudioTab", () => ({ ContentStudioTab: () => null }));
vi.mock("@/components/admin/ListingsClaimsPanel", () => ({ ListingsClaimsPanel: () => null }));
vi.mock("@/components/admin/LegalPublishingPanel", () => ({ LegalPublishingPanel: () => null }));

import { toast } from "sonner";
import { Route } from "@/routes/superadmin";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

/** The account signed in. */
const ACCOUNT = "account-1";
const KEY = ["superadmin-check", ACCOUNT];
const SUPERADMIN = { isSuperadmin: true, userId: ACCOUNT };
const COULD_NOT_VERIFY = "We couldn't verify your access right now.";
/** The page's two retries take 0.8 s + 1.6 s. */
const SETTLES = { timeout: 5_000 };

/** Each test's client, cleared after it so that no check or retry it started runs into the next test. */
const clients: QueryClient[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  authListeners.length = 0;
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  check.mockReset();
});

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

const consoleHeading = () => screen.queryByRole("heading", { name: /^Control center/ });

describe("/superadmin access check", () => {
  it("shows 'couldn't verify' with Try again when the check keeps failing: no console, no toast, no trip home", async () => {
    check.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    show();

    expect(await screen.findByText(COULD_NOT_VERIFY, {}, SETTLES)).toBeTruthy();
    // The first try and the page's two retries.
    expect(check).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(consoleHeading()).toBeNull();
    expect(screen.queryByText(/canceling statement/)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("checks again on Try again, and shows the console once the check says yes", async () => {
    check.mockRejectedValue(new Error("role read failed"));
    show();
    const tryAgain = await screen.findByRole("button", { name: "Try again" }, SETTLES);

    check.mockReset();
    check.mockResolvedValue(SUPERADMIN);
    fireEvent.click(tryAgain);
    await waitFor(() => expect(consoleHeading()).toBeTruthy());
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("replaces the console with 'couldn't verify' at a re-check's first failed read, and Try again brings it back", async () => {
    check
      .mockResolvedValueOnce(SUPERADMIN)
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockResolvedValue(SUPERADMIN);
    const qc = show();
    await waitFor(() => expect(consoleHeading()).toBeTruthy());
    expect(screen.getByText("Overview tab")).toBeTruthy();

    // The re-check React Query makes on refocus, run now. It fails; the query still holds the earlier answer, which
    // the page does not go on. The page's two retries are for the first check only: a retry here would keep the
    // console up, on an answer the re-check could not confirm, until it answered. React Query tells the page on a
    // later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(COULD_NOT_VERIFY)).toBeTruthy();
    expect(consoleHeading()).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(consoleHeading()).toBeTruthy());
    expect(check).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("says Retrying… with the button disabled while Try again runs after a failed re-check", async () => {
    let answer: (value: unknown) => void = () => {};
    check
      .mockResolvedValueOnce(SUPERADMIN)
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const qc = show();
    await waitFor(() => expect(consoleHeading()).toBeTruthy());
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const retrying = await screen.findByRole("button", { name: "Retrying…" });
    expect((retrying as HTMLButtonElement).disabled).toBe(true);
    // A second click does not start the check over.
    fireEvent.click(retrying);
    expect(check).toHaveBeenCalledTimes(3);
    expect(consoleHeading()).toBeNull();

    await act(async () => {
      answer(SUPERADMIN);
    });
    await waitFor(() => expect(consoleHeading()).toBeTruthy());
    expect(check).toHaveBeenCalledTimes(3);
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("does not show one account's yes to the next account to sign in in this tab while its check runs", async () => {
    // The first account's check says yes; the next account's check has not answered yet.
    check.mockResolvedValueOnce(SUPERADMIN).mockReturnValue(new Promise(() => {}));
    const qc = show();
    await waitFor(() => expect(consoleHeading()).toBeTruthy());

    // Another account signs in (in another tab, say). The page hears the new session, and the app reloads every query
    // on a new identity (the root auth listener), as here.
    await act(async () => {
      for (const listener of authListeners) listener("SIGNED_IN", { user: { id: "member-2" } });
      // Not awaited, as there: on some pages a read in the console never answers here.
      void qc.invalidateQueries();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(consoleHeading()).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("does not take a yes that answers for another account", async () => {
    check.mockResolvedValue({ isSuperadmin: true, userId: "someone-else" });
    show();

    expect(await screen.findByText(COULD_NOT_VERIFY, {}, SETTLES)).toBeTruthy();
    expect(consoleHeading()).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  }, 10_000);

  it("says Loading… while offline before the first answer, rather than nothing", async () => {
    onlineManager.setOnline(false);
    check.mockResolvedValue(SUPERADMIN);
    const qc = show();

    await waitFor(() => expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused"));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(check).not.toHaveBeenCalled();
    expect(consoleHeading()).toBeNull();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
  });

  it("still refuses a member: the toast, and home", async () => {
    check.mockResolvedValue({ isSuperadmin: false, userId: ACCOUNT });
    show();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Superadmin access required"));
    expect(navigate).toHaveBeenCalledWith({ to: "/" });
    expect(consoleHeading()).toBeNull();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
  });
});
