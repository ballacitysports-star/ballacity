// @vitest-environment jsdom
/**
 * The Content tab is a moderation queue. A failed read says so and offers "Try again"; it never reads as "Nothing
 * here." and "0 items", which a moderator would take to mean the queue is empty. Rows already on screen stay when a
 * later refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listContent = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminListContent: (a: unknown) => listContent(a),
  superadminModerate: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./ReviewSignalsPanel", () => ({ ReviewSignalsPanel: () => null }));

import { ModerationTab } from "./ModerationTab";

const answer = () => ({
  label: "Games",
  hideCol: "hidden_at",
  total: 1,
  rows: [
    {
      id: "g1",
      title: "Sunday run",
      sport: "basketball",
      date: "2026-12-20T18:00:00Z",
      location: "Main gym",
      status: "scheduled",
      joins_closed: false,
      hidden_at: null,
      created_at: "2026-12-01T10:00:00Z",
    },
  ],
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ModerationTab />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(cleanup);
beforeEach(() => {
  listContent.mockReset();
});

describe("ModerationTab", () => {
  it("names the day of an all-day game, without a clock time", async () => {
    const { rows, ...rest } = answer();
    const allDay = { ...rows[0], date: "2026-12-20T05:00:00Z", all_day: true };
    listContent.mockResolvedValue({ ...rest, rows: [allDay] });
    renderTab();
    const line = await screen.findByText(/Sunday run/);
    expect(line.textContent).toContain("Sun, Dec 20 (all day)");
    expect(line.textContent).not.toMatch(/\d:\d\d/);
  });

  it("shows an error with Try again when the read fails, not an empty queue", async () => {
    listContent.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the content list.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Nothing here.")).toBeNull();
    expect(screen.queryByText(/items$/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the rows and their actions", async () => {
    let resolve!: (v: unknown) => void;
    listContent
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(answer());
    expect(await screen.findByText(/Sunday run/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide" })).toBeTruthy();
    expect(screen.getByText("1 items")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listContent).toHaveBeenCalledTimes(2);
  });

  it("says Nothing here. when the read answers with none", async () => {
    listContent.mockResolvedValue({ label: "Games", hideCol: "hidden_at", total: 0, rows: [] });
    renderTab();
    expect(await screen.findByText("Nothing here.")).toBeTruthy();
    expect(screen.getByText("0 items")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the rows on screen, with no alert, when a later refresh fails", async () => {
    listContent.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText(/Sunday run/)).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-content"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listContent).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-content", "games", "", "all", 0])?.status).toBe("error");
    expect(screen.getByText(/Sunday run/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
