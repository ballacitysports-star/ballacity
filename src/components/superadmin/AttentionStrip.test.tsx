// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const counts = {
  newReports: 2,
  birthdayCorrections: 0,
  guardianRequests: 1,
  ageReviews: 0,
  pendingClaims: 0,
  legalDrafts: 0,
  stuckReels: 0,
};

const loadAttention = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/superadmin-attention.functions", () => ({
  superadminAttention: (a: unknown) => loadAttention(a),
}));

import { AttentionStrip } from "./AttentionStrip";

const ATTENTION_KEY = ["superadmin-attention"];

beforeEach(() => {
  loadAttention.mockReset();
  loadAttention.mockResolvedValue(counts);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderStrip(onNavigate = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AttentionStrip onNavigate={onNavigate} />
    </QueryClientProvider>,
  );
  return { onNavigate, qc };
}

describe("AttentionStrip", () => {
  it("links New reports to the moderation queue, not the Content tab", async () => {
    renderStrip();
    const link = await screen.findByRole("link", { name: "New reports: 2" });
    expect(link.getAttribute("href")).toBe("/admin/moderation");
    expect(screen.queryByRole("button", { name: /New reports/ })).toBeNull();
  });

  it("switches tabs for the other queues", async () => {
    const { onNavigate } = renderStrip();
    fireEvent.click(await screen.findByRole("button", { name: "Guardian requests: 1" }));
    expect(onNavigate).toHaveBeenCalledWith("youth");
  });
});

/**
 * The strip is how a superadmin learns that reports or guardian requests are waiting. A failed read must say so: an
 * empty strip reads as "nothing waiting" until the next 60 s refresh.
 */
describe("AttentionStrip when its read fails", () => {
  it("renders nothing while the first read loads", () => {
    loadAttention.mockReturnValue(new Promise(() => {}));
    renderStrip();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows an error with Try again, and no count, when the read fails", async () => {
    loadAttention.mockRejectedValue(new Error("boom"));
    renderStrip();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load the queue counts.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/New reports/)).toBeNull();
  });

  it("reads again on Try again and shows the counts", async () => {
    let answer!: (v: unknown) => void;
    loadAttention
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderStrip();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    answer(counts);
    expect(await screen.findByRole("link", { name: "New reports: 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Guardian requests: 1" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadAttention).toHaveBeenCalledTimes(2);
  });

  it("keeps the alert, not an empty strip, while the next refresh after a failure reads", async () => {
    let answer!: (v: unknown) => void;
    loadAttention
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    const { qc } = renderStrip();
    expect(await screen.findByRole("alert")).toBeTruthy();
    // The 60 s refresh, run now. With no data the read puts the query back to pending.
    await act(async () => {
      void qc.refetchQueries({ queryKey: ATTENTION_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadAttention).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(ATTENTION_KEY)?.status).toBe("pending");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load the queue counts.");
    expect(screen.queryByRole("link")).toBeNull();
    answer(counts);
    expect(await screen.findByRole("link", { name: "New reports: 2" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the counts on screen, with no alert, when a later refresh fails", async () => {
    loadAttention.mockResolvedValueOnce(counts).mockRejectedValueOnce(new Error("boom"));
    const { qc } = renderStrip();
    expect(await screen.findByRole("link", { name: "New reports: 2" })).toBeTruthy();
    // The 60 s refresh, run now. React Query tells the strip on a later task (setTimeout 0), so that runs inside act.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ATTENTION_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadAttention).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(ATTENTION_KEY)?.status).toBe("error");
    expect(screen.getByRole("link", { name: "New reports: 2" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
