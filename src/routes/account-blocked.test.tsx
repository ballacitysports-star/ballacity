// @vitest-environment jsdom
/**
 * Account > Blocked users, and the game editor's "Blocked accounts" section. Both waited on isLoading, which is false
 * while a read is paused offline, and the hook answered an empty list for a failed read, so a member who had blocked
 * someone was told "You haven't blocked anyone". They now say Loading… until the read answers, show an error with Try
 * again after a failed read, and say "You haven't blocked anyone" only for a read that answered with none. Unblock
 * buttons come only from an answer. Rendered with the real hook, the database faked.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };

const db = vi.hoisted(() => ({
  answer: vi.fn<() => Promise<Answer>>(),
  /** Table reads, for the fallback while my_blocked_profiles is missing. */
  tables: {} as Record<string, Answer>,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/components/RequireAuth", () => ({
  withRequireAuth: (C: () => ReactNode) => C,
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatarById: () => null }));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "alice" } }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: () => db.answer(),
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "order"]) q[m] = () => q;
      q.then = (ok: (a: Answer) => unknown, ko: (e: unknown) => unknown) =>
        Promise.resolve(db.tables[table] ?? { data: [], error: null }).then(ok, ko);
      return q;
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { Route } = await import("@/routes/account.blocked");
const BlockedUsersPage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const EMPTY = "You haven't blocked anyone";
const TITLE = "Couldn't load your blocked accounts.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";
const RAW = { code: "42501", message: "permission denied for function my_blocked_profiles" };
const BOB = {
  blocked_id: "bob",
  blocked_at: "2026-11-02T00:00:00Z",
  display_name: "Bob",
  username: "bob",
  avatar_initials: "BO",
  avatar_url: null,
};

/** The app's client defaults (three retries), with no backoff. */
function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <BlockedUsersPage />
    </QueryClientProvider>,
  );
  return qc;
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

function expectNoList() {
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(screen.queryByText("Bob")).toBeNull();
  expect(screen.queryByRole("button", { name: "Unblock" })).toBeNull();
}

beforeEach(() => {
  db.answer.mockReset();
  db.tables = {};
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("Blocked users page", () => {
  it("lists the blocked accounts from the answer, each with Unblock", async () => {
    db.answer.mockResolvedValue({ data: [BOB], error: null });
    renderPage();
    expect(await screen.findByText("Bob")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unblock" })).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says You haven't blocked anyone only for a read that answered with none", async () => {
    db.answer.mockResolvedValue({ data: [], error: null });
    renderPage();
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says Loading…, not You haven't blocked anyone, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    db.answer.mockResolvedValue({ data: [BOB], error: null });
    renderPage();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(db.answer).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoList();
  });

  it("shows an error with Try again after a failed read, never the empty sentence", async () => {
    db.answer.mockResolvedValue({ data: null, error: RAW });
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/permission denied/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expectNoList();
  });

  it("shows the error, not every account as Blocked account, when the fallback profiles read fails", async () => {
    db.answer.mockResolvedValue({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function" },
    });
    db.tables.user_blocks = {
      data: [{ blocked_id: "bob", created_at: "2026-11-02T00:00:00Z" }],
      error: null,
    };
    db.tables.profiles = {
      data: null,
      error: { code: "42501", message: "permission denied for table profiles" },
    };
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Blocked account")).toBeNull();
    expect(screen.queryByText(/permission denied/)).toBeNull();
    expectNoList();
  });

  it("reads again on Try again, then lists the answer", async () => {
    db.answer.mockResolvedValue({ data: null, error: RAW });
    renderPage();
    const retry = await screen.findByRole("button", { name: "Try again" });
    db.answer.mockResolvedValue({ data: [BOB], error: null });
    fireEvent.click(retry);
    expect(await screen.findByText("Bob")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the list on screen, with no alert, when a later refresh fails", async () => {
    db.answer.mockResolvedValueOnce({ data: [BOB], error: null });
    db.answer.mockResolvedValue({ data: null, error: RAW });
    const qc = renderPage();
    expect(await screen.findByText("Bob")).toBeTruthy();
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["blocked-users"] });
    });
    await settle();
    expect(qc.getQueryState(["blocked-users", "alice"])?.status).toBe("error");
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unblock" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
