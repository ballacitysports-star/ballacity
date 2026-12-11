// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * The admin pages that check access themselves. A check that fails (the role read errored, or the check could not be
 * reached) is neither a "no" nor a "yes": the page shows "We couldn't verify your access right now." with Try again,
 * as /superadmin does, never the console and never the "access required" toast and trip home, which would tell a real
 * admin or moderator their role is gone. A real "no" still sends the account home. A failed re-check replaces the page
 * the same way, rather than keep an answer that could not be confirmed, and with no answer yet (offline, say) the page
 * says "Loading…" rather than nothing. An answer is only ever used for the signed-in account: the check is keyed by
 * the account, and an answer for another account is not taken.
 */

const checks = vi.hoisted(() => ({
  admin: vi.fn(),
  moderation: vi.fn(),
  listings: vi.fn(),
  compliance: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
/** The pages' auth listeners, so a test can sign another account in. */
const authListeners = vi.hoisted(() => [] as Array<(event: string, session: unknown) => void>);

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/admin.functions", () => ({
  adminCheck: (a: unknown) => checks.admin(a),
  adminListUsers: async () => ({ users: [] }),
  adminSetRole: async () => ({ ok: true }),
  adminListReels: async () => ({ reels: [] }),
  adminRetryReel: async () => ({ ok: true }),
  adminRunReelWorker: async () => ({ ok: true }),
  adminListPayments: async () => ({ purchases: [], subscriptions: [] }),
  adminListReviews: async () => ({ reviews: [] }),
  adminDeleteReview: async () => ({ ok: true }),
  adminListGames: async () => ({ games: [] }),
}));
vi.mock("@/lib/moderation.functions", () => ({
  REPORT_SUBJECT_FILTERS: ["user", "game", "message", "reel", "post"],
  moderationCheck: (a: unknown) => checks.moderation(a),
  listReports: async () => ({ reports: [] }),
  setReportStatus: async () => ({ ok: true }),
  applyModerationAction: async () => ({ ok: true }),
  listModerationAudit: async () => ({ entries: [] }),
}));
vi.mock("@/lib/listings.functions", () => ({
  listingsCheck: (a: unknown) => checks.listings(a),
}));
vi.mock("@/lib/compliance.functions", () => ({
  complianceAccessCheck: (a: unknown) => checks.compliance(a),
  // The dashboard's own read never answers here: the page around it is what is under test.
  adminComplianceOverview: () => new Promise(() => {}),
  adminMarkComplianceReviewed: async () => ({ ok: true }),
}));
vi.mock("@/lib/audit-log.functions", () => ({
  listAuditLogs: async () => ({ entries: [], total: 0 }),
  auditLogFacets: async () => ({ actions: [], actors: [], targetTypes: [] }),
  exportAuditLogs: async () => ({ csv: "", rows: 0 }),
}));
vi.mock("@/lib/legal-consent.functions", () => ({ getLegalConsentStats: async () => [] }));
vi.mock("@/lib/legal-consent", () => ({ usePublishedLegalDocuments: () => ({ published: [] }) }));
vi.mock("@/components/admin/LegalPublishingPanel", () => ({
  LegalPublishingPanel: () => <p>Legal publishing panel</p>,
}));
vi.mock("@/components/admin/ListingsClaimsPanel", () => ({
  ListingsClaimsPanel: () => <p>Listings claims panel</p>,
}));
vi.mock("@/components/admin/YouthOversightCard", () => ({ YouthOversightCard: () => null }));
vi.mock("@/components/admin/ReportedPostEvidence", () => ({ ReportedPostEvidence: () => null }));
vi.mock("@/components/layout/BackHeader", () => ({ BackHeader: () => null }));
vi.mock("recharts", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    LineChart: Pass,
    Line: Pass,
    XAxis: Pass,
    YAxis: Pass,
    CartesianGrid: Pass,
    Tooltip: Pass,
    Legend: Pass,
    ResponsiveContainer: Pass,
    BarChart: Pass,
    Bar: Pass,
  };
});
vi.mock("@/integrations/supabase/client", () => {
  // Any table read answers no rows.
  const rows = (): unknown =>
    new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === "then"
            ? (resolve: (r: unknown) => unknown) => resolve({ data: [], error: null })
            : () => rows(),
      },
    );
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: { user: { id: "staff-1" } } } }),
        getUser: async () => ({ data: { user: { id: "staff-1" } } }),
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          authListeners.push(cb);
          return { data: { subscription: { unsubscribe: () => {} } } };
        },
      },
      from: () => rows(),
    },
  };
});
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), message: vi.fn() },
}));

import { toast } from "sonner";
import { Route as AdminIndex } from "@/routes/admin.index";
import { Route as AdminLegal } from "@/routes/admin.legal";
import { Route as AdminLocationAnalytics } from "@/routes/admin.location-analytics";
import { Route as AdminAudit } from "@/routes/admin.audit";
import { Route as AdminModeration } from "@/routes/admin.moderation";
import { Route as AdminListings } from "@/routes/admin.listings";
import { Route as AdminCompliance } from "@/routes/admin.compliance";

const component = (route: unknown) =>
  (route as { options: { component: () => ReactElement } }).options.component;

const ADMIN = { isAdmin: true, userId: "staff-1" };
const NOT_ADMIN = { isAdmin: false, userId: "staff-1" };
const MODERATOR = { isModerator: true, userId: "staff-1" };
const NOT_MODERATOR = { isModerator: false, userId: "staff-1" };

const PAGES = [
  {
    path: "/admin",
    Page: component(AdminIndex),
    check: checks.admin,
    key: ["admin-check", "staff-1"],
    yes: ADMIN,
    no: NOT_ADMIN,
    console: "Admin Panel",
    refusal: "Admin access required",
  },
  {
    path: "/admin/legal",
    Page: component(AdminLegal),
    check: checks.admin,
    key: ["admin-check", "staff-1"],
    yes: ADMIN,
    no: NOT_ADMIN,
    console: "Legal publishing panel",
    refusal: "Admin access required",
  },
  {
    path: "/admin/location-analytics",
    Page: component(AdminLocationAnalytics),
    check: checks.admin,
    key: ["admin-check", "staff-1"],
    yes: ADMIN,
    no: NOT_ADMIN,
    console: "Location denial analytics",
    refusal: "Admin access required",
  },
  {
    path: "/admin/audit",
    Page: component(AdminAudit),
    check: checks.moderation,
    key: ["moderation-check", "staff-1"],
    yes: MODERATOR,
    no: NOT_MODERATOR,
    console: "Audit logs",
    refusal: "Admin access required",
  },
  {
    path: "/admin/moderation",
    Page: component(AdminModeration),
    check: checks.moderation,
    key: ["moderation-check", "staff-1"],
    yes: MODERATOR,
    no: NOT_MODERATOR,
    console: "Reports, actions, and the moderation audit log",
    refusal: "Moderator access required",
  },
  {
    path: "/admin/listings",
    Page: component(AdminListings),
    check: checks.listings,
    key: ["listings-check", "staff-1"],
    yes: MODERATOR,
    no: NOT_MODERATOR,
    console: "Listings claims panel",
    refusal: "Moderator access required",
  },
  {
    path: "/admin/compliance",
    Page: component(AdminCompliance),
    check: checks.compliance,
    key: ["compliance-access", "staff-1"],
    yes: { allowed: true, userId: "staff-1" },
    no: { allowed: false, userId: "staff-1" },
    console: "Compliance readiness",
    refusal: "Admin access required",
  },
];

const COULD_NOT_VERIFY = "We couldn't verify your access right now.";

/** Each test's client, cleared after it so that no check or retry it started runs into the next test. */
const clients: QueryClient[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  authListeners.length = 0;
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  for (const check of Object.values(checks)) check.mockReset();
});

function show(
  Page: () => ReactElement,
  queries: { retry: number | false; retryDelay?: number } = { retry: false },
) {
  // By default no retries, so a failed first check settles at once. In the app the first check keeps React Query's
  // default retries (3), which the pages take from the client, as here.
  const qc = new QueryClient({ defaultOptions: { queries } });
  clients.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

describe.each(PAGES)("$path access check", (page) => {
  it("shows 'couldn't verify' with Try again when the check fails: no console, no toast, no trip home", async () => {
    page.check.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    show(page.Page);

    expect(await screen.findByText(COULD_NOT_VERIFY)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(screen.queryByText(/canceling statement/)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("checks again on Try again, and shows the page once the check says yes", async () => {
    page.check.mockRejectedValueOnce(new Error("role read failed")).mockResolvedValue(page.yes);
    show(page.Page);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(page.console)).toBeTruthy();
    expect(page.check).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("still refuses a real no: the toast, and home", async () => {
    page.check.mockResolvedValue(page.no);
    show(page.Page);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(page.refusal));
    expect(navigate).toHaveBeenCalledWith({ to: "/" });
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(screen.queryByText(page.console)).toBeNull();
  });

  it("replaces the page with 'couldn't verify' when a later re-check fails, and Try again brings it back", async () => {
    page.check
      .mockResolvedValueOnce(page.yes)
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockResolvedValue(page.yes);
    const qc = show(page.Page);
    expect(await screen.findByText(page.console)).toBeTruthy();

    // The re-check React Query makes on refocus, run now. It fails; the query still holds the earlier answer, which
    // the page does not go on. React Query tells the page on a later task (setTimeout 0), so that task runs inside act
    // too, before anything is checked.
    await act(async () => {
      await qc.refetchQueries({ queryKey: page.key });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(page.check).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(page.key)?.status).toBe("error");
    expect(screen.getByText(COULD_NOT_VERIFY)).toBeTruthy();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(page.console)).toBeTruthy();
    expect(page.check).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("retries the first check as the client says, and shows the page once a retry says yes", async () => {
    page.check
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockResolvedValue(page.yes);
    show(page.Page, { retry: 2, retryDelay: 1 });

    expect(await screen.findByText(page.console)).toBeTruthy();
    expect(page.check).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not retry a failed re-check: the page goes at its first failed read", async () => {
    page.check
      .mockResolvedValueOnce(page.yes)
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockResolvedValue(page.yes);
    // The app's 3 retries, made quick here.
    const qc = show(page.Page, { retry: 3, retryDelay: 1 });
    expect(await screen.findByText(page.console)).toBeTruthy();

    await act(async () => {
      await qc.refetchQueries({ queryKey: page.key });
      await new Promise((r) => setTimeout(r, 0));
    });
    // One read. A retry would keep the console up, on an answer the re-check could not confirm, until it answered.
    expect(page.check).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(page.key)?.status).toBe("error");
    expect(screen.getByText(COULD_NOT_VERIFY)).toBeTruthy();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says Retrying… with the button disabled while Try again runs after a failed re-check", async () => {
    let answer: (value: unknown) => void = () => {};
    page.check
      .mockResolvedValueOnce(page.yes)
      .mockRejectedValueOnce(new Error("role read failed"))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const qc = show(page.Page);
    expect(await screen.findByText(page.console)).toBeTruthy();
    await act(async () => {
      await qc.refetchQueries({ queryKey: page.key });
      await new Promise((r) => setTimeout(r, 0));
    });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const retrying = await screen.findByRole("button", { name: "Retrying…" });
    expect((retrying as HTMLButtonElement).disabled).toBe(true);
    // A second click does not start the check over.
    fireEvent.click(retrying);
    expect(page.check).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(page.console)).toBeNull();

    await act(async () => {
      answer(page.yes);
    });
    expect(await screen.findByText(page.console)).toBeTruthy();
    expect(page.check).toHaveBeenCalledTimes(3);
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not show one account's yes to the next account to sign in in this tab while its check runs", async () => {
    // The first account's check says yes; the next account's check has not answered yet.
    page.check.mockResolvedValueOnce(page.yes).mockReturnValue(new Promise(() => {}));
    const qc = show(page.Page);
    expect(await screen.findByText(page.console)).toBeTruthy();

    // Another account signs in (in another tab, say). The page hears the new session, and the app reloads every query
    // on a new identity (the root auth listener), as here.
    await act(async () => {
      for (const listener of authListeners) listener("SIGNED_IN", { user: { id: "member-2" } });
      // Not awaited, as there: on some pages a read in the console never answers here.
      void qc.invalidateQueries();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not take a yes that answers for another account", async () => {
    page.check.mockResolvedValue({ ...page.yes, userId: "someone-else" });
    show(page.Page);

    expect(await screen.findByText(COULD_NOT_VERIFY)).toBeTruthy();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says Loading… while offline before the first answer, rather than nothing", async () => {
    onlineManager.setOnline(false);
    page.check.mockResolvedValue(page.yes);
    const qc = show(page.Page);

    // The session is known, so the check is wanted, but it waits for the network.
    await waitFor(() => expect(qc.getQueryState(page.key)?.fetchStatus).toBe("paused"));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(page.check).not.toHaveBeenCalled();
    expect(screen.queryByText(page.console)).toBeNull();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
  });
});
