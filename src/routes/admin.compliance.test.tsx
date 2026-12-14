// @vitest-environment jsdom
/**
 * /admin/compliance's readiness snapshot. A failed read says so and offers "Try again"; it never shows statuses or
 * counts, and never the error's own text. With no answer yet (offline included) the page says "Loading readiness…".
 * A snapshot already on screen stays when a later refresh fails. The page's access check is covered in
 * admin-access-check.test.tsx; here it says yes.
 */
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const accessCheck = vi.hoisted(() => vi.fn());
const loadOverview = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/compliance.functions", () => ({
  complianceAccessCheck: (a: unknown) => accessCheck(a),
  adminComplianceOverview: (a: unknown) => loadOverview(a),
  adminMarkComplianceReviewed: async () => ({ reviewedAt: "2026-12-01T10:00:00Z" }),
}));
vi.mock("@/components/admin/YouthOversightCard", () => ({
  YouthOversightCard: () => <p>Youth oversight card</p>,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "staff-1" } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { COMPLIANCE_DISCLAIMER } from "@/lib/compliance";
import { Route } from "@/routes/admin.compliance";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

const KEY = ["admin-compliance-overview"];
const ACCESS_KEY = ["compliance-access", "staff-1"];
const YES = { allowed: true, userId: "staff-1" };
const LOADING = "Loading readiness…";
const TITLE = "Couldn't load compliance readiness.";

const overview = (over: Record<string, unknown> = {}) => ({
  generatedAt: "2026-12-01T10:00:00Z",
  overall: "needs_review",
  legal: [
    {
      type: "terms",
      label: "Terms of Service",
      version: "2.0",
      publishedAt: "2026-11-01T00:00:00Z",
      effectiveDate: null,
      requiresReacceptance: false,
      pendingReacceptance: null,
      hasDraft: false,
      status: "implemented",
      note: "Published and current.",
    },
  ],
  consent: {
    totalUsers: 913,
    termsVersion: "2.0",
    termsAccepted: 900,
    privacyVersion: "1.0",
    privacyAccepted: 880,
    pendingAcceptance: 33,
    status: "needs_review",
  },
  safety: {
    openReports: 7,
    investigatingReports: 2,
    escalatedReports: 1,
    suspendedUsers: 3,
    bannedUsers: 4,
    status: "needs_review",
  },
  security: [
    {
      area: "rls",
      label: "Row Level Security",
      description: "Every table in the app schema has RLS on with owner-scoped policies.",
      status: "implemented",
      evidence: "0 tables without RLS.",
    },
  ],
  data: {
    deletionRequests: null,
    deletionNote: "Account deletion runs immediately from Settings.",
    exportRequestsPending: 0,
    exportRequestsTotal: 5,
    exportFailed: 0,
    aiDeletionRequests: 0,
    aiOptOuts: 2,
    status: "implemented",
  },
  lastReviewedAt: null,
  ...over,
});

const timeout = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
/** Errors the catalog has its own words or a code for: the alert still says only its fixed title. */
const refusal = () =>
  Object.assign(new Error("permission denied for table legal_documents"), { code: "42501" });
const coded = () => new Error("SUPERADMIN_ONLY");

function show({ seedAccess = false } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // An answer the access check already gave, so the page shows its console while offline.
  if (seedAccess) qc.setQueryData(ACCESS_KEY, YES);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  accessCheck.mockReset();
  accessCheck.mockResolvedValue(YES);
  loadOverview.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

function expectNoSnapshot() {
  expect(screen.queryByText("Overall readiness:")).toBeNull();
  expect(screen.queryByText("Legal documents")).toBeNull();
  expect(screen.queryByText("Total users")).toBeNull();
  expect(screen.queryByText("Open reports")).toBeNull();
  expect(screen.queryByText("Youth oversight card")).toBeNull();
  expect(screen.queryByRole("button", { name: /Mark security controls reviewed/ })).toBeNull();
}

describe("/admin/compliance readiness snapshot", () => {
  it("shows an error with Try again when the read fails: no statuses, no counts, no error text", async () => {
    loadOverview.mockRejectedValue(timeout());
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("canceling statement");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(LOADING)).toBeNull();
    expect(screen.queryByText(/canceling statement|57014/)).toBeNull();
    expectNoSnapshot();
    // The page's own wording stays.
    expect(screen.getByText("Compliance readiness")).toBeTruthy();
    expect(screen.getByText(COMPLIANCE_DISCLAIMER)).toBeTruthy();
  });

  it.each([
    ["a permission refusal", refusal],
    ["an error with a catalog code", coded],
  ])("titles the alert with its fixed words alone for %s", async (_name, error) => {
    loadOverview.mockRejectedValue(error());
    show();
    const alert = await screen.findByRole("alert");
    // Exact: no catalog sentence and no code in place of, or after, the title.
    expect(within(alert).getByText(TITLE, { exact: true })).toBeTruthy();
    expect(alert.textContent).not.toContain("You don't have");
    expect(alert.textContent).not.toContain("(");
    expect(alert.textContent).not.toMatch(/permission denied|42501|SUPERADMIN_ONLY/);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expectNoSnapshot();
  });

  it("reads again on Try again, showing Loading meanwhile, then the snapshot", async () => {
    let answer!: (v: unknown) => void;
    loadOverview
      .mockRejectedValueOnce(timeout())
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(overview());
    expect(await screen.findByText("913")).toBeTruthy();
    expect(screen.getByText("Overall readiness:")).toBeTruthy();
    expect(screen.getByText("Youth oversight card")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadOverview).toHaveBeenCalledTimes(2);
  });

  it("shows Loading readiness…, and no snapshot, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = show({ seedAccess: true });
    expect(await screen.findByText(LOADING)).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the page must not take that for
    // an answer.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(loadOverview).not.toHaveBeenCalled();
    expect(screen.getByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoSnapshot();
  });

  it("keeps the snapshot on screen, with no alert, when a later refresh fails", async () => {
    loadOverview.mockResolvedValueOnce(overview()).mockRejectedValueOnce(timeout());
    const qc = show();
    expect(await screen.findByText("913")).toBeTruthy();
    // React Query tells the page on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadOverview).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("913")).toBeTruthy();
    expect(screen.getByText("Overall readiness:")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("shows counts of 0, with no alert, when the read answers with none", async () => {
    loadOverview.mockResolvedValue(
      overview({
        safety: {
          openReports: 0,
          investigatingReports: 0,
          escalatedReports: 0,
          suspendedUsers: 0,
          bannedUsers: 0,
          status: "implemented",
        },
      }),
    );
    show();
    expect(await screen.findByText("Open reports")).toBeTruthy();
    expect(screen.getAllByText("0").length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(LOADING)).toBeNull();
  });
});
