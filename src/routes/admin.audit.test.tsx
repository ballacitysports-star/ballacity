// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

/**
 * /admin/audit's list, past its access check (admin-access-check.test.tsx covers that). A failed read is not an empty
 * log: it says "Couldn't load the audit log." with Try again, never "0 entries" or "No audit entries match these
 * filters.", which is only said from an answer. With no answer yet (offline, say) the list says "Loading…". A failed
 * later refresh keeps the entries with no alert. Entries from the previous filter or page stay on screen while the
 * next read runs, dimmed, with no count, no page count and the pager off. An answer that leaves the page past the last
 * page moves the pager to the last page rather than show an empty page.
 */

const check = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
const facets = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/moderation.functions", () => ({
  moderationCheck: (a: unknown) => check(a),
}));
vi.mock("@/lib/audit-log.functions", () => ({
  listAuditLogs: (a: unknown) => list(a),
  auditLogFacets: (a: unknown) => facets(a),
  exportAuditLogs: async () => ({ csv: "", rows: 0 }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "staff-1" } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), message: vi.fn() },
}));

import { Route } from "@/routes/admin.audit";

const Page = (Route as unknown as { options: { component: () => ReactElement } }).options.component;

const MODERATOR = { isModerator: true, userId: "staff-1" };
const EMPTY = "No audit entries match these filters.";
const COUNT = /^\d+ (?:entry|entries)$/;
const RAW = "permission denied for table admin_audit_log";

type Entry = { id: string; reason: string };
type Answer = { entries: Entry[]; total: number; limit: number; offset: number };

const entry = (id: string, reason: string) => ({
  id,
  createdAt: "2026-12-01T10:00:00Z",
  actorId: "a1",
  actorName: "Avery",
  action: "user.suspend",
  targetType: "user",
  targetId: "u1",
  reason,
  summary: null,
  before: null,
  after: null,
  metadata: {},
});
const answer = (entries: Entry[], total: number, offset = 0): Answer => ({
  entries,
  total,
  limit: 50,
  offset,
});

/** A read that answers only when the test says so. */
function deferred() {
  let resolve!: (v: Answer) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Answer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Each test's client, cleared after it so that no read it started runs into the next test. */
const clients: QueryClient[] = [];

beforeEach(() => {
  check.mockResolvedValue(MODERATOR);
  facets.mockResolvedValue({ actions: [], actors: [], targetTypes: [] });
  list.mockResolvedValue(answer([entry("e1", "First reason")], 1));
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  check.mockReset();
  list.mockReset();
  facets.mockReset();
});

function show(seedAccess = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  // The access check's answer, already held (so the list can be wanted while offline).
  if (seedAccess) qc.setQueryData(["moderation-check", "staff-1"], MODERATOR);
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

const isDisabled = (name: string) =>
  (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
const offsets = () => list.mock.calls.map(([a]) => (a as { data: { offset: number } }).data.offset);
/** The page's search box settles (300 ms after it mounts) and sets the first page: let it, before paging. */
const searchSettles = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
/** Whether `text` was ever put on screen from now on, even for one render. */
function watchFor(text: string) {
  let seen = false;
  const observer = new MutationObserver((records) => {
    for (const r of records)
      for (const node of r.addedNodes) if (node.textContent?.includes(text)) seen = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => {
    observer.disconnect();
    return seen || !!document.body.textContent?.includes(text);
  };
}

describe("/admin/audit list", () => {
  it("lists the entries with their count (unchanged)", async () => {
    list.mockResolvedValue(answer([entry("e1", "First reason"), entry("e2", "Second reason")], 2));
    show();
    expect(await screen.findByText("First reason")).toBeTruthy();
    expect(screen.getByText("Second reason")).toBeTruthy();
    expect(screen.getByText("2 entries")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(list).toHaveBeenCalledWith({ data: { limit: 50, offset: 0 } });
  });

  it("says No audit entries match these filters. from an empty answer (unchanged)", async () => {
    list.mockResolvedValue(answer([], 0));
    show();
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    expect(screen.getByText("0 entries")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows one error with Try again when the read fails: no count, no empty line, no raw text", async () => {
    list.mockRejectedValue(new Error(RAW));
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the audit log.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(document.body.textContent).not.toContain("permission denied");
    // The page around the list stays.
    expect(screen.getByText("Audit logs")).toBeTruthy();
  });

  it("reads again on Try again, showing Loading meanwhile, then the entries", async () => {
    const next = deferred();
    list.mockRejectedValueOnce(new Error(RAW)).mockReturnValueOnce(next.promise);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    next.resolve(answer([entry("e1", "First reason")], 1));
    expect(await screen.findByText("First reason")).toBeTruthy();
    expect(screen.getByText("1 entry")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("says Loading…, not 0 entries or the empty line, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = show(true);
    await waitFor(() =>
      expect(qc.getQueryState(["audit-logs", {}, 0])?.fetchStatus).toBe("paused"),
    );
    expect(list).not.toHaveBeenCalled();
    expect(screen.getByText("Audit logs")).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the entries, with no alert, when a later refresh fails", async () => {
    list
      .mockResolvedValueOnce(answer([entry("e1", "First reason")], 1))
      .mockRejectedValueOnce(new Error(RAW));
    const qc = show();
    expect(await screen.findByText("First reason")).toBeTruthy();
    // React Query tells the page on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["audit-logs"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["audit-logs", {}, 0])?.status).toBe("error");
    expect(screen.getByText("First reason")).toBeTruthy();
    expect(screen.getByText("1 entry")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Couldn't load the audit log/)).toBeNull();
    expect(document.body.textContent).not.toContain("permission denied");
  });

  it("keeps the previous filter's entries dimmed, with no count or empty line, until the answer", async () => {
    show();
    expect(await screen.findByText("First reason")).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    const from = document.querySelector('input[type="date"]')!;
    fireEvent.change(from, { target: { value: "2026-12-05" } });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({
        data: { from: "2026-12-05", limit: 50, offset: 0 },
      }),
    );
    const dimmed = screen.getByText("First reason").closest('[aria-busy="true"]')!;
    expect(dimmed).toBeTruthy();
    expect(dimmed.className).toContain("opacity-60");
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    next.resolve(answer([], 0));
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    expect(screen.getByText("0 entries")).toBeTruthy();
    expect(screen.queryByText("First reason")).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("does not say the previous filter's No audit entries match these filters. while the next read runs", async () => {
    list.mockResolvedValue(answer([], 0));
    show();
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.change(document.querySelector('input[type="date"]')!, {
      target: { value: "2026-12-05" },
    });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({
        data: { from: "2026-12-05", limit: 50, offset: 0 },
      }),
    );
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    next.resolve(answer([entry("e2", "Second reason")], 1));
    expect(await screen.findByText("Second reason")).toBeTruthy();
    expect(screen.getByText("1 entry")).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("says Loading…, not the previous filter's count, while a filter change waits offline", async () => {
    const qc = show();
    expect(await screen.findByText("First reason")).toBeTruthy();
    expect(screen.getByText("1 entry")).toBeTruthy();
    act(() => onlineManager.setOnline(false));
    fireEvent.change(document.querySelector('input[type="date"]')!, {
      target: { value: "2026-12-05" },
    });
    await waitFor(() =>
      expect(qc.getQueryState(["audit-logs", { from: "2026-12-05" }, 0])?.fetchStatus).toBe(
        "paused",
      ),
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(screen.getByText("First reason").closest('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the error, not the previous filter's entries or an empty log, when the next read fails", async () => {
    show();
    expect(await screen.findByText("First reason")).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.change(document.querySelector('input[type="date"]')!, {
      target: { value: "2026-12-05" },
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    next.reject(new Error(RAW));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the audit log.");
    expect(screen.queryByText("First reason")).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(document.body.textContent).not.toContain("permission denied");
  });
});

describe("/admin/audit pager", () => {
  /** A log of `total` entries; each page answers one entry naming its offset. */
  function logOf(total: () => number) {
    list.mockImplementation(async ({ data }: { data: { offset: number } }) =>
      answer(
        data.offset < total() ? [entry(`e${data.offset}`, `Entry at ${data.offset}`)] : [],
        total(),
        data.offset,
      ),
    );
  }

  it("turns the page off, and gives no page count, while the next page loads", async () => {
    logOf(() => 120);
    show();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);
    expect(screen.getByText("Entry at 0").closest('[aria-busy="true"]')).toBeTruthy();

    next.resolve(answer([entry("e50", "Entry at 50")], 120, 50));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    expect(screen.getByText("Entry at 50")).toBeTruthy();
    expect(isDisabled("Previous")).toBe(false);
    expect(isDisabled("Next")).toBe(false);
    expect(offsets()).toEqual([0, 50]);
  });

  it("moves to the last page, not an empty page, when an answer has fewer pages", async () => {
    let total = 101;
    logOf(() => total);
    const qc = show();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Entry at 100")).toBeTruthy();
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();

    // The next read of this page answers 100 entries: two pages, and nothing at offset 100.
    total = 100;
    const sawEmpty = watchFor(EMPTY);
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["audit-logs"], type: "active" });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Page 2 of 2")).toBeTruthy();
    expect(await screen.findByText("100 entries")).toBeTruthy();
    expect(screen.getByText("Entry at 50")).toBeTruthy();
    expect(offsets().at(-1)).toBe(50);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move back on a cached answer while the page's fresh read runs", async () => {
    let total = 51;
    logOf(() => total);
    const qc = show();
    const refresh = () =>
      act(async () => {
        await qc.refetchQueries({ queryKey: ["audit-logs"], type: "active" });
        await new Promise((r) => setTimeout(r, 0));
      });
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Entry at 50")).toBeTruthy();
    total = 50;
    await refresh();
    await waitFor(() => expect(screen.queryByText(/^Page /)).toBeNull());
    expect(await screen.findByText("50 entries")).toBeTruthy();

    // An entry is added: page 1's next answer has two pages again, while page 2's cached answer still has one.
    total = 51;
    await refresh();
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    const sawEmpty = watchFor(EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);
    expect(screen.getByText("Loading…")).toBeTruthy();

    next.resolve(answer([entry("e50", "Entry at 50")], 51, 50));
    expect(await screen.findByText("Entry at 50")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
    expect(screen.getByText("51 entries")).toBeTruthy();
    expect(offsets().at(-1)).toBe(50);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move the page on a failed read: Try again reads the same page", async () => {
    logOf(() => 120);
    show();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    list.mockRejectedValueOnce(new Error(RAW));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the audit log.");
    expect(screen.queryByText(EMPTY)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Entry at 100")).toBeTruthy();
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();
    expect(offsets()).toEqual([0, 50, 100, 100]);
  });
});
