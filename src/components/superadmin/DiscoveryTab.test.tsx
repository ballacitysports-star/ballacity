// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const stats = {
  leads: 0,
  pagesRead: 0,
  pagesSkipped: 0,
  candidates: 0,
  duplicates: 0,
  errors: 0,
  aiCalls: 0,
};
const baseRun = {
  id: "11111111-1111-4111-8111-111111111111",
  status: "running" as const,
  areaLabel: "Atlanta, GA",
  types: ["gym", "team", "coach"],
  tasksLeft: 5,
  pagesLeft: 0,
  pagesDone: 0,
  maxPages: 80,
  stats,
  log: [] as string[],
  error: null,
  startedAt: "2026-10-21T12:00:00Z",
  finishedAt: null,
  busy: false,
};

const row = (over: Record<string, unknown>) => ({
  id: "c1",
  subject_type: "gym",
  name: "Peach State Hoops",
  city: "Atlanta",
  state: "GA",
  address: "12 Court St",
  website: "https://peachhoops.com/",
  sports: ["Basketball"],
  category: "Indoor courts",
  description: "Indoor courts for leagues.",
  source: "search",
  source_url: "https://peachhoops.com/about",
  confidence: 0.9,
  duplicate_of: null,
  status: "pending",
  reject_reason: null,
  created_listing_id: null,
  created_at: "2026-10-21T12:00:00Z",
  ...over,
});

const overview = vi.fn();
const start = vi.fn();
const step = vi.fn();
const cancel = vi.fn();
const list = vi.fn();
const review = vi.fn();
const bulk = vi.fn();
const ids = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/discovery.functions", () => ({
  superadminDiscoveryOverview: (a: unknown) => overview(a),
  superadminDiscoveryStart: (a: unknown) => start(a),
  superadminDiscoveryStep: (a: unknown) => step(a),
  superadminDiscoveryCancel: (a: unknown) => cancel(a),
  superadminDiscoveryList: (a: unknown) => list(a),
  superadminDiscoveryReview: (a: unknown) => review(a),
  superadminDiscoveryBulk: (a: unknown) => bulk(a),
  superadminDiscoveryIds: (a: unknown) => ids(a),
}));
vi.mock("@/components/superadmin/SportHubsPanel", () => ({ SportHubsPanel: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { DiscoveryTab } from "./DiscoveryTab";

const counts = { pending: 3, approved: 0, rejected: 0 };

beforeEach(() => {
  // Drops any queued once-answer a failing test left behind.
  overview.mockReset();
  list.mockReset();
  overview.mockResolvedValue({
    areas: [{ id: "atlanta", label: "Atlanta, GA" }],
    searchEnabled: true,
    run: null,
  });
  list.mockResolvedValue({ rows: [], total: 0, counts });
  review.mockResolvedValue({ ok: true });
  bulk.mockResolvedValue({ done: 1, skipped: 0, failed: [] });
  ids.mockResolvedValue({ ids: [], total: 0, max: 500 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <DiscoveryTab />
    </QueryClientProvider>,
  );
  return qc;
}

describe("DiscoveryTab: running a discovery", () => {
  it("starts a run for the chosen types and keeps stepping until it is done", async () => {
    start.mockResolvedValue({ ...baseRun });
    step
      .mockResolvedValueOnce({
        ...baseRun,
        tasksLeft: 2,
        pagesLeft: 4,
        stats: { ...stats, leads: 4 },
      })
      .mockResolvedValueOnce({
        ...baseRun,
        status: "done",
        tasksLeft: 0,
        pagesDone: 4,
        stats: { ...stats, candidates: 7 },
      });
    renderTab();

    fireEvent.click(await screen.findByLabelText("Trainers"));
    fireEvent.click(screen.getByRole("button", { name: "Start discovery" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][0]).toEqual({
      data: { areaId: "atlanta", types: ["gym", "team"], maxPages: 80 },
    });

    await waitFor(() => expect(step).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(step.mock.calls[0][0]).toEqual({ data: { runId: baseRun.id } });
    expect(await screen.findByText("done")).toBeTruthy();
    expect(screen.getByText(/7 new\s+finds/)).toBeTruthy();
    // Finished runs are not stepped again.
    await new Promise((r) => setTimeout(r, 600));
    expect(step).toHaveBeenCalledTimes(2);
  });

  it("says when web search is off, and stops stepping after an error", async () => {
    overview.mockResolvedValue({
      areas: [{ id: "atlanta", label: "Atlanta, GA" }],
      searchEnabled: false,
      run: null,
    });
    start.mockResolvedValue({ ...baseRun });
    step.mockRejectedValue(new Error("boom"));
    renderTab();
    expect(await screen.findByText(/Web search: off/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start discovery" }));
    await waitFor(() => expect(step).toHaveBeenCalledTimes(1), { timeout: 3000 });
    // The run is paused, not looping on a failing call, and can be resumed.
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 600));
    expect(step).toHaveBeenCalledTimes(1);
  });

  it("shows the latest run on load without starting to step it", async () => {
    overview.mockResolvedValue({
      areas: [{ id: "atlanta", label: "Atlanta, GA" }],
      searchEnabled: true,
      run: { ...baseRun, pagesDone: 12, log: ["peachhoops.com: 1 found"] },
    });
    renderTab();
    expect(await screen.findByText("Paused")).toBeTruthy();
    expect(screen.getByText("peachhoops.com: 1 found")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 500));
    expect(step).not.toHaveBeenCalled();
    cancel.mockResolvedValue({ ...baseRun, status: "cancelled" });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ data: { runId: baseRun.id } }));
  });
});

describe("DiscoveryTab: reviewing finds", () => {
  const sure = row({ id: "c1", name: "Sure Gym" });
  const unsure = row({ id: "c2", name: "Unsure Gym", confidence: 0.5 });
  const repeat = row({
    id: "c3",
    name: "Repeat Gym",
    duplicate_of: { kind: "gym", id: "g9", name: "Repeat Gym Academy", score: 0.82 },
  });

  it("approves a find, and asks first when it may repeat a listing", async () => {
    list.mockResolvedValue({ rows: [sure, repeat], total: 2, counts });
    const confirm = vi.spyOn(window, "confirm");
    renderTab();

    const sureCard = (await screen.findByText("Sure Gym")).closest("li")!;
    fireEvent.click(within(sureCard).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    expect(review.mock.calls[0][0]).toEqual({
      data: { id: "c1", action: "approve", edits: undefined, confirmDuplicate: false },
    });

    const repeatCard = screen.getByText("Repeat Gym").closest("li")!;
    expect(
      within(repeatCard).getByText(/May repeat .Repeat Gym Academy. \(already listed, 82% match\)/),
    ).toBeTruthy();
    confirm.mockReturnValueOnce(false);
    fireEvent.click(within(repeatCard).getByRole("button", { name: "Approve" }));
    expect(review).toHaveBeenCalledTimes(1); // declined, nothing sent
    confirm.mockReturnValueOnce(true);
    fireEvent.click(within(repeatCard).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(review).toHaveBeenCalledTimes(2));
    expect(review.mock.calls[1][0]).toEqual({
      data: { id: "c3", action: "approve", edits: undefined, confirmDuplicate: true },
    });
  });

  it("rejects a find", async () => {
    list.mockResolvedValue({ rows: [sure], total: 1, counts });
    renderTab();
    const card = (await screen.findByText("Sure Gym")).closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Reject" }));
    await waitFor(() =>
      expect(review).toHaveBeenCalledWith({ data: { id: "c1", action: "reject" } }),
    );
  });

  it("approves with the reviewer's corrections", async () => {
    list.mockResolvedValue({ rows: [sure], total: 1, counts });
    renderTab();
    const card = (await screen.findByText("Sure Gym")).closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: /Edit/ }));
    fireEvent.change(await screen.findByDisplayValue("Sure Gym"), {
      target: { value: "Sure Gym ATL" },
    });
    fireEvent.change(screen.getByDisplayValue("12 Court St"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve with these details" }));
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    expect(review.mock.calls[0][0]).toEqual({
      data: {
        id: "c1",
        action: "approve",
        edits: {
          name: "Sure Gym ATL",
          city: "Atlanta",
          address: null,
          website: "https://peachhoops.com/",
          category: "Indoor courts",
        },
        confirmDuplicate: false,
      },
    });
  });

  it("offers bulk approval only for the confident, non-repeating finds that are selected", async () => {
    list.mockResolvedValue({ rows: [sure, unsure, repeat], total: 3, counts });
    renderTab();
    await screen.findByText("Sure Gym");
    for (const name of ["Sure Gym", "Unsure Gym", "Repeat Gym"]) {
      fireEvent.click(screen.getByLabelText(`Select ${name}`));
    }
    expect(screen.getByText("3 selected")).toBeTruthy();
    const approve = screen.getByRole("button", { name: "Approve high-confidence" });
    fireEvent.click(approve);
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1));
    expect(bulk.mock.calls[0][0]).toEqual({ data: { ids: ["c1", "c2", "c3"], action: "approve" } });
  });

  it("filters by status and type", async () => {
    list.mockResolvedValue({
      rows: [],
      total: 0,
      counts: { pending: 0, approved: 2, rejected: 1 },
    });
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /Approved/ }));
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ status: "approved" }),
      }),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Trainers" }).at(-1)!);
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ status: "approved", type: "coach" }),
      }),
    );
  });
});

describe("DiscoveryTab: select all and removing approved listings", () => {
  const approved = (n: number, over: Record<string, unknown> = {}) =>
    row({
      id: `a${n}`,
      name: `Approved Gym ${n}`,
      status: "approved",
      created_listing_id: `listing-${n}`,
      ...over,
    });
  const approvedCounts = { pending: 0, approved: 3, rejected: 0 };

  async function openApproved(rows: unknown[], total = rows.length) {
    list.mockImplementation(async ({ data }: { data: { status: string } }) =>
      data.status === "approved"
        ? { rows, total, counts: approvedCounts }
        : { rows: [], total: 0, counts: approvedCounts },
    );
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /Approved/ }));
    await screen.findByText("Approved Gym 1");
  }

  it("selects every find on the page, and deselects them again", async () => {
    await openApproved([approved(1), approved(2), approved(3)]);
    const all = screen.getByLabelText("Select all on this page") as HTMLInputElement;
    expect(all.checked).toBe(false);
    fireEvent.click(all);
    for (const n of [1, 2, 3]) {
      expect((screen.getByLabelText(`Select Approved Gym ${n}`) as HTMLInputElement).checked).toBe(
        true,
      );
    }
    expect(screen.getByText("3 selected")).toBeTruthy();
    expect(all.checked).toBe(true);
    fireEvent.click(all);
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it("offers every match across pages, capped by the server", async () => {
    await openApproved([approved(1), approved(2), approved(3)], 120);
    ids.mockResolvedValue({
      ids: Array.from({ length: 100 }, (_, i) => `x${i}`),
      total: 120,
      max: 100,
    });
    expect(screen.queryByRole("button", { name: /Select all 120 matching/ })).toBeNull();
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByRole("button", { name: "Select all 120 matching" }));
    await waitFor(() => expect(screen.getByText("100 selected")).toBeTruthy());
    expect(ids).toHaveBeenCalledWith({ data: { status: "approved", type: undefined, search: "" } });
  });

  it("only offers to select an approved find while its listing exists", async () => {
    await openApproved([approved(1), approved(2, { created_listing_id: null })]);
    expect(screen.getByLabelText("Select Approved Gym 1")).toBeTruthy();
    expect(screen.queryByLabelText("Select Approved Gym 2")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Remove listing" })).toHaveLength(1);
  });

  it("removes one approved listing after confirming", async () => {
    await openApproved([approved(1)]);
    review.mockResolvedValue({ ok: true });
    expect(screen.getByRole("link", { name: /View listing/ }).getAttribute("href")).toBe(
      "/orgs/listing-1",
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove listing" }));
    expect(review).not.toHaveBeenCalled(); // asks first
    expect(await screen.findByText("Remove this listing")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    expect(review.mock.calls[0][0]).toEqual({ data: { id: "a1", action: "remove" } });
  });

  it("links a team or trainer to its team page", async () => {
    await openApproved([approved(1, { subject_type: "coach", created_listing_id: "coach-dre" })]);
    expect(screen.getByRole("link", { name: /View listing/ }).getAttribute("href")).toBe(
      "/teams/coach-dre",
    );
  });

  it("removes selected listings only after typing REMOVE", async () => {
    await openApproved([approved(1), approved(2), approved(3)]);
    bulk.mockResolvedValue({
      done: 2,
      skipped: 0,
      failed: [{ name: "Approved Gym 3", error: "People have started using this listing" }],
    });
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected listings" }));
    expect(await screen.findByText("Remove 3 listings")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "remove" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1));
    expect(bulk.mock.calls[0][0]).toEqual({ data: { ids: ["a1", "a2", "a3"], action: "remove" } });
  });

  it("sends a large selection in batches the server accepts", async () => {
    await openApproved([approved(1)], 120);
    const many = Array.from({ length: 120 }, (_, i) => `id-${i}`);
    ids.mockResolvedValue({ ids: many, total: 120, max: 500 });
    bulk.mockResolvedValue({ done: 50, skipped: 0, failed: [] });
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(await screen.findByRole("button", { name: "Select all 120 matching" }));
    await waitFor(() => expect(screen.getByText("120 selected")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Remove selected listings" }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "REMOVE" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(3));
    expect(
      bulk.mock.calls.map(([a]) => (a as { data: { ids: string[] } }).data.ids.length),
    ).toEqual([50, 50, 20]);
  });

  it("selects pending finds the same way, and clears the selection when the filter changes", async () => {
    list.mockResolvedValue({
      rows: [row({ id: "p1", name: "Pending One" }), row({ id: "p2", name: "Pending Two" })],
      total: 2,
      counts,
    });
    renderTab();
    await screen.findByText("Pending One");
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    expect(screen.getByText("2 selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve high-confidence" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove selected listings" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Trainers" }).at(-1)!);
    await waitFor(() => expect(screen.queryByText("2 selected")).toBeNull());
  });
});

type ListAnswer = { rows: unknown[]; total: number; counts: typeof counts };
/** A read that answers only when the test says so. */
function deferred() {
  let resolve!: (v: ListAnswer) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<ListAnswer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const isDisabled = (name: string | RegExp, root: HTMLElement = document.body) =>
  (within(root).getByRole("button", { name }) as HTMLButtonElement).disabled;
const NOTHING_WAITING = "Nothing waiting. Start a discovery above to find more.";
const LIST_KEY = ["superadmin-discovery-list", "pending", "", "", 0];

/**
 * A failed read of the finds says so and offers "Try again"; it never reads as "Nothing waiting…" or "Nothing here.".
 * Finds from an earlier filter or page stay on screen while the next read runs, but dimmed and with nothing on them
 * that selects or acts.
 */
describe("DiscoveryTab: when the finds read fails or has not answered", () => {
  it("shows an error with Try again when the read fails, not an empty queue", async () => {
    list.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load finds.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(await screen.findByText(/Web search: on/)).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("boom");
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    expect(screen.queryByText("Nothing here.")).toBeNull();
    expect(screen.queryByLabelText("Select all on this page")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the finds", async () => {
    const next = deferred();
    list.mockRejectedValueOnce(new Error("boom")).mockReturnValueOnce(next.promise);
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    next.resolve({ rows: [row({})], total: 1, counts });
    expect(await screen.findByText("Peach State Hoops")).toBeTruthy();
    expect(isDisabled("Approve")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("keeps the finds on screen, with no alert, when a later refresh fails", async () => {
    list
      .mockResolvedValueOnce({ rows: [row({})], total: 1, counts })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("Peach State Hoops")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-discovery-list"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(LIST_KEY)?.status).toBe("error");
    expect(screen.getByText("Peach State Hoops")).toBeTruthy();
    expect(isDisabled("Approve")).toBe(false);
    expect(screen.getByLabelText("Select Peach State Hoops")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Couldn't load finds/)).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("shows Loading, and no empty line, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderTab();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the tab must not take that for
    // an answer.
    expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("paused");
    expect(list).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the previous filter's finds dimmed and inert while the next read runs, and drops them if it fails", async () => {
    list.mockResolvedValueOnce({ rows: [row({})], total: 1, counts });
    renderTab();
    expect(await screen.findByText("Peach State Hoops")).toBeTruthy();
    expect(screen.getByLabelText("Select all on this page")).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: /Approved/ }));
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ status: "approved" }),
      }),
    );
    const card = screen.getByText("Peach State Hoops").closest("li")!;
    expect(card.closest("ul")!.getAttribute("aria-busy")).toBe("true");
    expect(card.closest("ul")!.className).toContain("opacity-60");
    for (const name of ["Approve", "Reject", /Edit/]) expect(isDisabled(name, card)).toBe(true);
    expect(screen.queryByLabelText("Select Peach State Hoops")).toBeNull();
    expect(screen.queryByLabelText("Select all on this page")).toBeNull();
    expect(screen.queryByText("Nothing here.")).toBeNull();
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Approve" }));
    expect(review).not.toHaveBeenCalled();

    next.reject(new Error("boom"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load finds.");
    expect(screen.queryByText("Peach State Hoops")).toBeNull();
    expect(screen.queryByText("Nothing here.")).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("makes the finds live again when the next read answers", async () => {
    const listed = row({
      id: "a1",
      name: "Approved Gym 1",
      status: "approved",
      created_listing_id: "listing-1",
    });
    const gyms = deferred();
    list.mockImplementation(async ({ data }: { data: { status: string; type?: string } }) =>
      data.status !== "approved"
        ? { rows: [], total: 0, counts }
        : data.type === "gym"
          ? gyms.promise
          : { rows: [listed], total: 1, counts },
    );
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /Approved/ }));
    expect(await screen.findByText("Approved Gym 1")).toBeTruthy();
    expect(isDisabled("Remove listing")).toBe(false);

    fireEvent.click(screen.getAllByRole("button", { name: "Gyms & facilities" }).at(-1)!);
    await waitFor(() => expect(isDisabled("Remove listing")).toBe(true));
    expect(screen.queryByLabelText("Select Approved Gym 1")).toBeNull();
    expect(screen.queryByLabelText("Select all on this page")).toBeNull();
    // The listing is only a link; it stays.
    expect(screen.getByRole("link", { name: /View listing/ })).toBeTruthy();

    gyms.resolve({ rows: [listed], total: 1, counts });
    await waitFor(() => expect(isDisabled("Remove listing")).toBe(false));
    expect(screen.getByText("Approved Gym 1").closest("ul")!.getAttribute("aria-busy")).toBeNull();
    expect(screen.getByLabelText("Select Approved Gym 1")).toBeTruthy();
    expect(screen.getByLabelText("Select all on this page")).toBeTruthy();
  });

  it("says Nothing here. only from an answer, not while the next filter loads", async () => {
    renderTab();
    expect(await screen.findByText(NOTHING_WAITING)).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: /Approved/ }));
    await waitFor(() => expect(screen.queryByText(NOTHING_WAITING)).toBeNull());
    expect(screen.queryByText("Nothing here.")).toBeNull();
    next.resolve({ rows: [], total: 0, counts });
    expect(await screen.findByText("Nothing here.")).toBeTruthy();
  });
});

describe("DiscoveryTab: when the overview read fails", () => {
  it("says the areas didn't load, with Try again, instead of checking forever", async () => {
    overview.mockRejectedValueOnce(new Error("boom"));
    list.mockResolvedValue({ rows: [row({})], total: 1, counts });
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the discovery areas.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(screen.queryByText(/Web search:/)).toBeNull();
    expect(isDisabled("Start discovery")).toBe(true);
    // The finds still load on their own.
    expect(await screen.findByText("Peach State Hoops")).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("boom");

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Web search: on/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(isDisabled("Start discovery")).toBe(false);
    expect(overview).toHaveBeenCalledTimes(2);
  });

  it("keeps the Web search line, with no alert, when a later overview refresh fails", async () => {
    overview
      .mockResolvedValueOnce({
        areas: [{ id: "atlanta", label: "Atlanta, GA" }],
        searchEnabled: true,
        run: null,
      })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText(/Web search: on/)).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-discovery-overview"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(overview).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-discovery-overview"])?.status).toBe("error");
    expect(screen.getByText(/Web search: on/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Couldn't load the discovery areas/)).toBeNull();
    expect(isDisabled("Start discovery")).toBe(false);
    expect(document.body.textContent).not.toContain("boom");
  });
});

const offsets = () => list.mock.calls.map(([a]) => (a as { data: { offset: number } }).data.offset);
/** The finds' search box settles (300 ms after it mounts) and sets the first page: let it, before paging. */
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

/**
 * The finds' pager counts only from an answer. While a page's finds are placeholder from the previous filter or page,
 * Previous and Next are off and no page count is given. An answer that leaves the page past the last page (the last
 * page's find was approved, say) moves to the last page rather than show an empty page reading "Nothing waiting…";
 * a failed read does not move it.
 */
describe("DiscoveryTab: the finds pager", () => {
  /** `pending()` pending finds; each page answers one find naming its offset. */
  function findsOf(pending: () => number) {
    list.mockImplementation(async ({ data }: { data: { offset: number } }) => ({
      rows:
        data.offset < pending()
          ? [row({ id: `p${data.offset}`, name: `Gym at ${data.offset}` })]
          : [],
      total: pending(),
      counts: { ...counts, pending: pending() },
    }));
  }

  it("turns paging off, and gives no page count, while the next page loads", async () => {
    findsOf(() => 60);
    renderTab();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);
    expect(screen.getByText("Gym at 0").closest("ul")!.getAttribute("aria-busy")).toBe("true");

    next.resolve({ rows: [row({ id: "p25", name: "Gym at 25" })], total: 60, counts });
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    expect(isDisabled("Previous")).toBe(false);
    expect(isDisabled("Next")).toBe(false);
    expect(offsets()).toEqual([0, 25]);
  });

  it("moves to the last page, not an empty page, when the last page's only find is approved", async () => {
    let pending = 26;
    findsOf(() => pending);
    review.mockImplementationOnce(async () => {
      pending -= 1;
      return { ok: true };
    });
    renderTab();
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Gym at 25")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();

    const sawEmpty = watchFor(NOTHING_WAITING);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByText(/^Page /)).toBeNull());
    expect(await screen.findByText("Gym at 0")).toBeTruthy();
    expect(screen.getByRole("button", { name: "To review (25)" })).toBeTruthy();
    expect(offsets().at(-1)).toBe(0);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move back on a cached answer while the page's fresh read runs", async () => {
    let pending = 26;
    findsOf(() => pending);
    review.mockImplementationOnce(async () => {
      pending -= 1;
      return { ok: true };
    });
    const qc = renderTab();
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Gym at 25")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByText(/^Page /)).toBeNull());
    expect(await screen.findByText("Gym at 0")).toBeTruthy();

    // A discovery run adds a find: page 1's next answer has two pages again, while page 2's cached answer has one.
    pending = 26;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-discovery-list"], type: "active" });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    const next = deferred();
    list.mockReturnValueOnce(next.promise);
    const sawEmpty = watchFor(NOTHING_WAITING);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);

    next.resolve({
      rows: [row({ id: "p25", name: "Gym at 25" })],
      total: 26,
      counts: { ...counts, pending: 26 },
    });
    expect(await screen.findByText("Gym at 25")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
    expect(offsets().at(-1)).toBe(25);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move the page on a failed read: Try again reads the same page", async () => {
    findsOf(() => 60);
    renderTab();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    list.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load finds.");
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Gym at 50")).toBeTruthy();
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();
    expect(offsets()).toEqual([0, 25, 50, 50]);
  });
});
