// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MigrationResult, PlanEntry } from "@/lib/legacy-host-migration";

/**
 * The host backfill on the Games tab of the /admin page (src/routes/admin.index.tsx). A game whose settings could not
 * be checked used to drop out of the preview and the run without a word, and the run said "Backfill complete". The
 * preview now lists those games, and a run with any says how many were claimed and how many couldn't be checked,
 * never "complete". A run where every game was checked reads as before.
 */

const ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const runMigration = vi.fn(
  async (_userId: string, _opts: { force?: boolean; dryRun?: boolean }): Promise<MigrationResult> =>
    result(),
);

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/admin.functions", () => ({
  adminCheck: async () => ({ isAdmin: true, userId: ADMIN_ID }),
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
vi.mock("@/lib/legal-consent.functions", () => ({ getLegalConsentStats: async () => [] }));
vi.mock("@/lib/legal-consent", () => ({ usePublishedLegalDocuments: () => ({ published: [] }) }));
vi.mock("@/lib/legacy-host-migration", () => ({
  runLegacyHostMigration: (userId: string, opts: { force?: boolean; dryRun?: boolean }) =>
    runMigration(userId, opts),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: ADMIN_ID } } } }),
      getUser: async () => ({ data: { user: { id: ADMIN_ID } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { Route } from "@/routes/admin.index";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

const claim = (gameId: string, title: string): PlanEntry => ({
  gameId,
  title,
  action: "claim-new-settings",
  currentHostUserId: null,
  newHostUserId: ADMIN_ID,
  currentSettingsHostId: null,
  newSettingsHostId: ADMIN_ID,
});

function result(over: Partial<MigrationResult> = {}): MigrationResult {
  return { claimed: 0, scanned: 0, plan: [], failed: [], dryRun: false, ...over };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function openGamesTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Games" }));
  await screen.findByRole("button", { name: "Preview (dry run)" });
}

async function runBackfill() {
  await openGamesTab();
  fireEvent.click(screen.getByRole("button", { name: "Run host backfill now" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Run backfill" }));
}

describe("/admin Games tab host backfill", () => {
  it("says how many couldn't be checked, never Backfill complete, when any game failed", async () => {
    runMigration.mockResolvedValue(
      result({
        claimed: 2,
        scanned: 5,
        plan: [claim("g1", "Old run"), claim("g2", "Pickup")],
        failed: [
          { gameId: "g3", title: "Late run" },
          { gameId: "g4", title: "g4" },
          { gameId: "g5", title: "Sunday" },
        ],
      }),
    );
    await runBackfill();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Claimed 2 of 5; 3 couldn't be checked. Try again."),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(runMigration).toHaveBeenCalledWith(ADMIN_ID, { force: true, dryRun: false });
  });

  it("says Backfill complete, as before, when every game was checked", async () => {
    runMigration.mockResolvedValue(
      result({ claimed: 2, scanned: 3, plan: [claim("g1", "Old run"), claim("g2", "Pickup")] }),
    );
    await runBackfill();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Backfill complete — claimed 2/3 local games"),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The dialog used to warn that the run overwrites another host's ownership. It doesn't: the run doesn't claim such a
  // game, and the database refuses a write over one (hosted_games' update policy).
  it("asks before it runs, and says another host's game stays with that host", async () => {
    await openGamesTab();
    fireEvent.click(screen.getByRole("button", { name: "Run host backfill now" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "A game that already has a different host in the database stays with that host.",
    );
    expect(dialog.textContent).not.toMatch(/overwrite|transfer/i);
    expect(runMigration).not.toHaveBeenCalled();
  });

  it("lists the games that couldn't be checked in the preview", async () => {
    runMigration.mockResolvedValue(
      result({
        dryRun: true,
        claimed: 1,
        scanned: 3,
        plan: [claim("g1", "Old run")],
        failed: [
          { gameId: "g2", title: "Pickup" },
          { gameId: "g3", title: "g3" },
        ],
      }),
    );
    await openGamesTab();
    fireEvent.click(screen.getByRole("button", { name: "Preview (dry run)" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      "Scanned 3 local games. 1 would be claimed, 0 would be skipped. Nothing has been written.",
    );
    expect(dialog.textContent).toContain("2 couldn't be checked. Try again.");
    expect(within(dialog).getByText("Pickup")).toBeTruthy();
    expect(within(dialog).getByText("id: g3")).toBeTruthy();
    expect(within(dialog).getAllByText("Couldn't check")).toHaveLength(2);
    expect(within(dialog).getByText("Old run")).toBeTruthy();
    expect(runMigration).toHaveBeenCalledWith(ADMIN_ID, { force: true, dryRun: true });
  });

  it("does not say there are no unclaimed games when every game failed", async () => {
    runMigration.mockResolvedValue(
      result({ dryRun: true, scanned: 1, failed: [{ gameId: "g1", title: "Old run" }] }),
    );
    await openGamesTab();
    fireEvent.click(screen.getByRole("button", { name: "Preview (dry run)" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Old run")).toBeTruthy();
    expect(dialog.textContent).not.toContain("No unclaimed local games on this device.");
  });

  it("says there are no unclaimed games when there are none", async () => {
    runMigration.mockResolvedValue(result({ dryRun: true }));
    await openGamesTab();
    fireEvent.click(screen.getByRole("button", { name: "Preview (dry run)" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("No unclaimed local games on this device.");
    expect(dialog.textContent).not.toContain("couldn't be checked");
  });
});
