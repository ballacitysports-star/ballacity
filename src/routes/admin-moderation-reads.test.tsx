// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * The two lists of /admin/moderation (src/routes/admin.moderation.tsx): the report queue and the audit log. Each shows
 * its rows only from an answer. A failed first read shows a fixed "Couldn't load …" with Try again, never the error's
 * text, "No reports in this view." or a moderation button. A read still waiting (even offline, when isLoading is false)
 * shows Loading, and rows already on screen stay, with no error beside them, when a later refresh fails.
 */

const MOD = "mmmmmmmm-mmmm-4mmm-8mmm-mmmmmmmmmmmm";
const reads = vi.hoisted(() => ({ reports: vi.fn(), audit: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/moderation.functions", () => ({
  REPORT_SUBJECT_FILTERS: ["user", "game", "message", "reel", "post"],
  moderationCheck: async () => ({ isModerator: true, userId: MOD }),
  listReports: (a: unknown) => reads.reports(a),
  setReportStatus: async () => ({ ok: true }),
  applyModerationAction: async () => ({ ok: true, summary: "x" }),
  listModerationAudit: (a: unknown) => reads.audit(a),
}));
vi.mock("@/components/layout/BackHeader", () => ({ BackHeader: () => null }));
vi.mock("@/components/admin/ReportedPostEvidence", () => ({ ReportedPostEvidence: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: MOD } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route } from "@/routes/admin.moderation";
import { userErrorMessage } from "@/lib/user-error";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

/** The database's own text, which must never reach the screen (nor its SQLSTATE). */
const RAW = Object.assign(
  new Error("permission denied for table user_reports: Key (reporter_id)=(secret-value)"),
  { code: "42501" },
);
/** The catalog sentence built from RAW ("You don't have permission to do that."), as moderationErrorMessage would show it. */
const RAW_SENTENCE = userErrorMessage(RAW, "");
const DESCRIPTION = "It's usually temporary — try again in a moment.";

const report = {
  id: "11111111-1111-4111-8111-111111111111",
  subjectType: "user",
  reason: "harassment",
  details: "Kept messaging after being asked to stop",
  status: "new",
  createdAt: "2026-11-27T10:00:00Z",
  reviewedAt: null,
  resolutionNotes: null,
  reporter: { id: "reporter", name: "Reporter Rae" },
  reported: { id: "author", name: "Coach Al", moderationState: "active", suspendedAt: null },
  gameId: null,
  gameTitle: null,
  conversationId: null,
  messageId: null,
  messageBody: null,
  messageDeleted: false,
  reelId: null,
  reelTitle: null,
  reelHidden: false,
  postId: null,
  post: null,
  restoreKeeps: [],
  postReadFailed: false,
};

type List = {
  tab: string;
  read: keyof typeof reads;
  key: string[];
  title: string;
  loading: string;
  empty: unknown;
  emptyText: string;
  answer: unknown;
  shown: string;
  /** Buttons only an answer brings. */
  writes: string[];
};

const LISTS: List[] = [
  {
    tab: "Reports",
    read: "reports",
    key: ["moderation-reports", "new", "all"],
    title: "Couldn't load the reports.",
    loading: "Loading reports…",
    empty: { reports: [], counts: {} },
    emptyText: "No reports in this view.",
    answer: { reports: [report], counts: { new: 1 } },
    shown: "Kept messaging after being asked to stop",
    writes: ["Warn", "Suspend", "Ban", "Restore", "Resolve", "Dismiss"],
  },
  {
    tab: "Audit log",
    read: "audit",
    key: ["moderation-audit"],
    title: "Couldn't load the audit log.",
    loading: "Loading audit log…",
    empty: { entries: [] },
    emptyText: "No moderation actions recorded yet.",
    answer: {
      entries: [
        {
          id: "a1",
          actorId: MOD,
          actorName: "Mod Mia",
          action: "user.warn",
          targetType: "user",
          targetId: "author",
          reason: null,
          summary: "Warning issued",
          createdAt: "2026-11-27T11:00:00Z",
        },
      ],
    },
    shown: "Mod Mia",
    writes: [],
  },
];

const EMPTY: Record<keyof typeof reads, unknown> = {
  reports: LISTS[0].empty,
  audit: LISTS[1].empty,
};

/** Each test's client, cleared after it so that no read it started runs into the next test. */
const clients: QueryClient[] = [];

beforeEach(() => {
  // The list not under test answers with nothing.
  for (const [name, read] of Object.entries(reads)) {
    read.mockReset();
    read.mockResolvedValue(EMPTY[name as keyof typeof reads]);
  }
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  onlineManager.setOnline(true);
});

/** Renders /admin/moderation as a signed-in moderator and opens `tab`. Offline, the page uses an answer it already had. */
async function open(tab: string, { offline = false } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  if (offline) {
    qc.setQueryData(["moderation-check", MOD], { isModerator: true, userId: MOD });
    onlineManager.setOnline(false);
  }
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  fireEvent.mouseDown(await screen.findByRole("tab", { name: tab }));
  return qc;
}

/** React Query tells the list on a later task (setTimeout 0), so that task runs inside act too. */
async function settle(run: () => Promise<unknown> = async () => {}) {
  await act(async () => {
    await run();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function expectNoAnswerShown(l: List) {
  expect(screen.queryByText(l.emptyText)).toBeNull();
  expect(screen.queryByText(l.shown)).toBeNull();
  for (const name of l.writes) expect(screen.queryByRole("button", { name })).toBeNull();
}

describe.each(LISTS)("/admin/moderation $tab", (l) => {
  it("shows a fixed error with Try again when the first read fails: no empty list, no moderation button, no raw text", async () => {
    reads[l.read].mockRejectedValue(RAW);
    await open(l.tab);

    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // The fixed sentences and Try again only: no detail line built from the error.
    expect(alert.textContent).toBe(`${l.title}${DESCRIPTION}Try again`);
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expectNoAnswerShown(l);
    expect(screen.queryByText(l.loading)).toBeNull();
    expect(screen.getAllByText(l.title)).toHaveLength(1);
    // Nor anywhere else on the page: not the raw text, nor a sentence made from it.
    expect(RAW_SENTENCE).toBeTruthy();
    expect(document.body.textContent).not.toContain(RAW_SENTENCE);
    expect(document.body.textContent).not.toContain("permission denied");
    expect(document.body.textContent).not.toContain("secret-value");
    expect(document.body.textContent).not.toContain("42501");
  });

  it("reads again on Try again, showing Loading meanwhile, then the answer", async () => {
    let resolve!: (v: unknown) => void;
    reads[l.read].mockRejectedValueOnce(RAW).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await open(l.tab);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(l.loading)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoAnswerShown(l);

    resolve(l.answer);
    expect(await screen.findByText(l.shown)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads[l.read]).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an empty list, while offline before the first answer", async () => {
    const qc = await open(l.tab, { offline: true });
    await settle();

    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(l.key)?.fetchStatus).toBe("paused");
    expect(reads[l.read]).not.toHaveBeenCalled();
    expect(screen.getByText(l.loading)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoAnswerShown(l);
  });

  it("keeps the rows on screen, with no error beside them, when a later refresh fails", async () => {
    reads[l.read].mockResolvedValueOnce(l.answer).mockRejectedValueOnce(RAW);
    const qc = await open(l.tab);
    expect(await screen.findByText(l.shown)).toBeTruthy();
    const before = document.body.textContent;

    await settle(() => qc.refetchQueries({ queryKey: l.key }));
    expect(reads[l.read]).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(l.key)?.status).toBe("error");
    // Nothing added or taken away: no error line beside the rows.
    expect(document.body.textContent).toBe(before);
    for (const name of l.writes) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain(RAW_SENTENCE);
  });

  it("shows the answer and its controls, and an empty answer as empty, as before", async () => {
    reads[l.read].mockResolvedValueOnce(l.answer);
    await open(l.tab);
    expect(await screen.findByText(l.shown)).toBeTruthy();
    for (const name of l.writes) expect(screen.getByRole("button", { name })).toBeTruthy();
    cleanup();

    reads[l.read].mockResolvedValueOnce(l.empty);
    await open(l.tab);
    expect(await screen.findByText(l.emptyText)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("/admin/moderation report filters", () => {
  it("shows Loading, not 'No reports in this view.', for a filter picked while offline", async () => {
    reads.reports.mockResolvedValueOnce({ reports: [report], counts: { new: 1 } });
    const qc = await open("Reports");
    expect(await screen.findByText(report.details)).toBeTruthy();

    onlineManager.setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await settle();
    expect(qc.getQueryState(["moderation-reports", "all", "all"])?.fetchStatus).toBe("paused");
    expect(reads.reports).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Loading reports…")).toBeTruthy();
    expect(screen.queryByText("No reports in this view.")).toBeNull();
    expect(screen.queryByText(report.details)).toBeNull();
    expect(screen.queryByRole("button", { name: "Warn" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
