// @vitest-environment jsdom
/**
 * Review signals point a human at possible rating rings. A failed read says so and offers "Try again"; it never reads
 * as "None found.". A read still waiting (even offline) shows Loading, and lists already on screen stay when a later
 * refresh fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const loadSignals = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminReviewSignals: (a: unknown) => loadSignals(a),
}));

import { ReviewSignalsPanel } from "./ReviewSignalsPanel";

const KEY = ["superadmin-review-signals"];

const answer = () => ({
  rings: [{ user_a: "u1", user_b: "u2", a_to_b: 2, b_to_a: 3, avg_rating: 4.8 }],
  uniform: [{ reviewer_id: "u9", reviews: 7, avg_rating: 5, stddev_rating: 0 }],
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReviewSignalsPanel />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  loadSignals.mockReset();
});

describe("ReviewSignalsPanel", () => {
  it("lists the rings and the uniform raters it gets back", async () => {
    loadSignals.mockResolvedValue(answer());
    renderPanel();
    expect(await screen.findByText(/u1 ⇄ u2/)).toBeTruthy();
    expect(screen.getByText(/u9 · 7 reviews/)).toBeTruthy();
    expect(screen.queryByText("None found.")).toBeNull();
  });

  it("says None found. for each list when the read answers with none", async () => {
    loadSignals.mockResolvedValue({ rings: [], uniform: [] });
    renderPanel();
    expect(await screen.findAllByText("None found.")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again when the read fails, not None found.", async () => {
    loadSignals.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain("Couldn't load the review signals.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("boom");
    expect(screen.queryByText("None found.")).toBeNull();
    expect(screen.queryByText("Loading signals…")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the lists", async () => {
    let resolve!: (v: unknown) => void;
    loadSignals
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (resolve = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading signals…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    resolve(answer());
    expect(await screen.findByText(/u1 ⇄ u2/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadSignals).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, not None found., while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderPanel();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(loadSignals).not.toHaveBeenCalled();
    expect(screen.getByText("Loading signals…")).toBeTruthy();
    expect(screen.queryByText("None found.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the lists on screen, with no alert, when a later refresh fails", async () => {
    loadSignals.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText(/u1 ⇄ u2/)).toBeTruthy();
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadSignals).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(/u1 ⇄ u2/)).toBeTruthy();
    expect(screen.getByText(/u9 · 7 reviews/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });
});
