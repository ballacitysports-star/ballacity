// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * The list panels of the /admin page (src/routes/admin.index.tsx): Reels, Users, Payments, Reviews, Games and Legal.
 * Each shows its content only from an answer. A failed first read shows a fixed "Couldn't load …" with Try again, never
 * the error's text, an empty sentence or a write control. A read still waiting (even offline, when isLoading is false)
 * shows Loading, and content already on screen stays, with no error beside it, when a later refresh fails.
 */

const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const reads = vi.hoisted(() => ({
  reels: vi.fn(),
  users: vi.fn(),
  payments: vi.fn(),
  reviews: vi.fn(),
  games: vi.fn(),
  consent: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => () => {},
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/admin.functions", () => ({
  adminCheck: async () => ({ isAdmin: true, userId: ADMIN }),
  adminListUsers: (a: unknown) => reads.users(a),
  adminSetRole: async () => ({ ok: true }),
  adminListReels: (a: unknown) => reads.reels(a),
  adminRetryReel: async () => ({ ok: true }),
  adminRunReelWorker: async () => ({ ok: true }),
  adminListPayments: (a: unknown) => reads.payments(a),
  adminListReviews: (a: unknown) => reads.reviews(a),
  adminDeleteReview: async () => ({ ok: true }),
  adminListGames: (a: unknown) => reads.games(a),
}));
vi.mock("@/lib/legal-consent.functions", () => ({
  getLegalConsentStats: (a: unknown) => reads.consent(a),
}));
vi.mock("@/lib/legal-consent", () => ({ usePublishedLegalDocuments: () => ({ published: [] }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: ADMIN } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { Route } from "@/routes/admin.index";
import { userErrorMessage } from "@/lib/user-error";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

/** The database's own text, which must never reach the screen (nor its SQLSTATE). */
const RAW = Object.assign(
  new Error("permission denied for table reviews: Key (user_id)=(secret-value)"),
  { code: "42501" },
);
/** The catalog sentence built from RAW ("You don't have permission to do that."), as staffErrorMessage would show it. */
const RAW_SENTENCE = userErrorMessage(RAW, "");
const DESCRIPTION = "It's usually temporary — try again in a moment.";

type Panel = {
  tab: string;
  read: keyof typeof reads;
  key: string[];
  title: string;
  empty: unknown;
  /** What an empty answer shows. */
  emptyText: string;
  answer: unknown;
  /** What `answer` shows. */
  shown: string;
  /** Buttons only an answer brings. */
  writes: string[];
};

const PANELS: Panel[] = [
  {
    tab: "Reels",
    read: "reels",
    key: ["admin-reels"],
    title: "Couldn't load the reels.",
    empty: { reels: [] },
    emptyText: "No reels yet",
    answer: {
      reels: [
        {
          id: "reel-1",
          user_id: "uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu",
          title: "Sunday run",
          status: "failed",
          attempts: 1,
          error_message: null,
          environment: "sandbox",
          // Now, so its "0m ago" reads the same before and after a refresh.
          created_at: new Date().toISOString(),
        },
      ],
    },
    shown: "Sunday run",
    writes: ["Run worker now", "Resume", "Restart"],
  },
  {
    tab: "Users",
    read: "users",
    key: ["admin-users"],
    title: "Couldn't load the users.",
    empty: { users: [] },
    emptyText: "Users (0)",
    answer: {
      users: [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          display_name: "Riley Member",
          username: "riley",
          email: "riley@example.com",
          roles: [],
        },
      ],
    },
    shown: "Riley Member",
    writes: ["Make admin", "Make moderator"],
  },
  {
    tab: "Payments",
    read: "payments",
    key: ["admin-payments"],
    title: "Couldn't load the payments.",
    empty: { purchases: [], subscriptions: [] },
    emptyText: "None",
    answer: {
      purchases: [
        {
          id: "p1",
          product_id: "day_pass",
          amount_total: 500,
          currency: "usd",
          status: "paid",
          environment: "sandbox",
          customer_email: "buyer@example.com",
        },
      ],
      subscriptions: [],
    },
    shown: "day_pass — $5.00 USD",
    writes: [],
  },
  {
    tab: "Reviews",
    read: "reviews",
    key: ["admin-reviews"],
    title: "Couldn't load the reviews.",
    empty: { reviews: [] },
    emptyText: "No reviews",
    answer: {
      reviews: [
        {
          id: "r1",
          reviewee_name: "Sam",
          rating: 5,
          title: "Great host",
          body: "Ran on time",
          flagged: false,
        },
      ],
    },
    shown: "Great host",
    writes: ["Delete"],
  },
  {
    tab: "Games",
    read: "games",
    key: ["admin-games"],
    title: "Couldn't load the games.",
    empty: { games: [] },
    emptyText: "No paid games yet",
    answer: {
      games: [
        {
          id: "g1",
          game_id: "game-42",
          host_id: "hhhhhhhh-hhhh-4hhh-8hhh-hhhhhhhhhhhh",
          entry_fee: 10,
          requires_approval: false,
        },
      ],
    },
    shown: "Game game-42",
    writes: ["Preview (dry run)", "Run host backfill now"],
  },
  {
    tab: "Legal",
    read: "consent",
    key: ["legal-consent-stats"],
    title: "Couldn't load acceptance counts.",
    empty: [],
    emptyText: "No consent records yet.",
    answer: [
      {
        document_type: "terms",
        document_version: "2026-01",
        accepted_count: 3,
        latest_accepted_at: null,
      },
    ],
    shown: "3 accepted",
    writes: [],
  },
];

const EMPTY: Record<keyof typeof reads, unknown> = Object.fromEntries(
  PANELS.map((p) => [p.read, p.empty]),
) as Record<keyof typeof reads, unknown>;

/** Each test's client, cleared after it so that no read it started runs into the next test. */
const clients: QueryClient[] = [];

beforeEach(() => {
  // The panels not under test answer with nothing.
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

/** Renders /admin as a signed-in admin and opens `tab`. Offline, the page uses an answer it already had. */
async function open(tab: string, { offline = false } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  if (offline) {
    qc.setQueryData(["admin-check", ADMIN], { isAdmin: true, userId: ADMIN });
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

/** React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too. */
async function settle(run: () => Promise<unknown> = async () => {}) {
  await act(async () => {
    await run();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function expectNoAnswerShown(p: Panel) {
  expect(screen.queryAllByText(p.emptyText)).toHaveLength(0);
  expect(screen.queryByText(p.shown)).toBeNull();
  for (const name of p.writes) expect(screen.queryByRole("button", { name })).toBeNull();
}

describe.each(PANELS)("/admin $tab panel", (p) => {
  it("shows a fixed error with Try again when the first read fails: no empty list, no write control, no raw text", async () => {
    reads[p.read].mockRejectedValue(RAW);
    await open(p.tab);

    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // The fixed sentences and Try again only: no detail line built from the error.
    expect(alert.textContent).toBe(`${p.title}${DESCRIPTION}Try again`);
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expectNoAnswerShown(p);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getAllByText(p.title)).toHaveLength(1);
    // Nor anywhere else on the page: not the raw text, nor a sentence made from it.
    expect(RAW_SENTENCE).toBeTruthy();
    expect(document.body.textContent).not.toContain(RAW_SENTENCE);
    expect(document.body.textContent).not.toContain("permission denied");
    expect(document.body.textContent).not.toContain("secret-value");
    expect(document.body.textContent).not.toContain("42501");
  });

  it("reads again on Try again, showing Loading meanwhile, then the answer", async () => {
    let resolve!: (v: unknown) => void;
    reads[p.read].mockRejectedValueOnce(RAW).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await open(p.tab);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoAnswerShown(p);

    resolve(p.answer);
    expect(await screen.findByText(p.shown)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads[p.read]).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not an empty list, while offline before the first answer", async () => {
    const qc = await open(p.tab, { offline: true });
    await settle();

    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(p.key)?.fetchStatus).toBe("paused");
    expect(reads[p.read]).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoAnswerShown(p);
  });

  it("keeps the answer on screen, with no error beside it, when a later refresh fails", async () => {
    reads[p.read].mockResolvedValueOnce(p.answer).mockRejectedValueOnce(RAW);
    const qc = await open(p.tab);
    expect(await screen.findByText(p.shown)).toBeTruthy();
    const before = document.body.textContent;

    await settle(() => qc.refetchQueries({ queryKey: p.key }));
    expect(reads[p.read]).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(p.key)?.status).toBe("error");
    // Nothing added or taken away: no error line beside the answer.
    expect(document.body.textContent).toBe(before);
    expect(screen.getByText(p.shown)).toBeTruthy();
    for (const name of p.writes) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(p.title)).toBeNull();
    expect(document.body.textContent).not.toContain(RAW_SENTENCE);
    expect(document.body.textContent).not.toContain("permission denied");
    expect(document.body.textContent).not.toContain("42501");
  });

  it("shows the answer and its controls, and an empty answer as empty, as before", async () => {
    reads[p.read].mockResolvedValueOnce(p.answer);
    await open(p.tab);
    expect(await screen.findByText(p.shown)).toBeTruthy();
    for (const name of p.writes) expect(screen.getByRole("button", { name })).toBeTruthy();
    cleanup();

    reads[p.read].mockResolvedValueOnce(p.empty);
    await open(p.tab);
    expect((await screen.findAllByText(p.emptyText)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("/admin Users panel after a role change", () => {
  it("drops the old roles while it reloads, and shows the error, not the old roles, when the reload fails", async () => {
    const user = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      display_name: "Riley Member",
      username: "riley",
      email: "riley@example.com",
      roles: ["admin"],
    };
    let failReload!: (e: unknown) => void;
    let resolveRetry!: (v: unknown) => void;
    reads.users
      .mockResolvedValueOnce({ users: [user] })
      .mockReturnValueOnce(new Promise((_, reject) => (failReload = reject)))
      .mockReturnValueOnce(new Promise((r) => (resolveRetry = r)));
    vi.mocked(toast.success).mockClear();
    await open("Users");

    fireEvent.click(await screen.findByRole("button", { name: "Revoke admin" }));
    // The write went through; while the list reloads, no role from before it is on screen.
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("Updated");
    expect(reads.users).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Riley Member")).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke admin" })).toBeNull();

    failReload(RAW);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`Couldn't load the users.${DESCRIPTION}Try again`);
    expect(screen.queryByText("Riley Member")).toBeNull();
    for (const name of ["Revoke admin", "Make admin", "Make moderator"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    resolveRetry({ users: [{ ...user, roles: [] }] });
    expect(await screen.findByRole("button", { name: "Make admin" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke admin" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads.users).toHaveBeenCalledTimes(3);
  });
});
