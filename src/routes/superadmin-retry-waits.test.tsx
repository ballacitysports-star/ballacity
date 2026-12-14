// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * /superadmin's waits between retries of a failing first check: the shared firstCheckRetryDelay (0.8 s, then 1.6 s),
 * as on the admin pages, so the check settles after about 2.4 s. superadmin-access-check.test.tsx runs on real time,
 * where React Query's own waits (1 s, then 2 s) would settle in time as well; here the clock is faked.
 */

const check = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());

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
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The console's tabs and panels: the page around them is what is under test.
vi.mock("@/components/superadmin/OverviewTab", () => ({ OverviewTab: () => null }));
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
import { firstCheckRetryDelay } from "@/lib/access-check-answer";
import { Route } from "@/routes/superadmin";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

const KEY = ["superadmin-check", "account-1"];
const COULD_NOT_VERIFY = "We couldn't verify your access right now.";

/** Each test's client, cleared after it so that no check or retry it started runs into the next test. */
const clients: QueryClient[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.useRealTimers();
  vi.clearAllMocks();
  check.mockReset();
});

function show() {
  // The client retries nothing; the page sets its own retries and waits.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

/** Moves the clock on, letting the page and its check run as it goes. */
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("/superadmin first-check retry waits", () => {
  it("waits 0.8 s, then 1.6 s, so a failing first check settles after about 2.4 s", async () => {
    check.mockRejectedValue(new Error("role read failed"));
    show();

    await wait(0);
    expect(check).toHaveBeenCalledTimes(1);
    // React Query's own waits (1 s, then 2 s) would read at 1 s and 3 s.
    await wait(700);
    expect(check).toHaveBeenCalledTimes(1);
    await wait(200);
    expect(check).toHaveBeenCalledTimes(2);
    await wait(1400);
    expect(check).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COULD_NOT_VERIFY)).toBeNull();
    await wait(200);
    expect(check).toHaveBeenCalledTimes(3);
    expect(screen.getByText(COULD_NOT_VERIFY)).toBeTruthy();
    // No read after it.
    await wait(5_000);
    expect(check).toHaveBeenCalledTimes(3);
    expect(toast.error).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("takes its waits from the shared firstCheckRetryDelay, as the admin pages do", async () => {
    check.mockRejectedValue(new Error("role read failed"));
    const qc = show();

    await wait(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(qc.getQueryCache().find({ queryKey: KEY })?.options.retryDelay).toBe(
      firstCheckRetryDelay,
    );
  });
});
