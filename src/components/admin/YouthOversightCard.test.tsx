// @vitest-environment jsdom
/**
 * Youth oversight on /admin/compliance: the consent backlog and minor time on platform. A failed read says so and
 * offers "Try again"; it never reads as an empty backlog or "No minor session activity recorded in this window.", and
 * never shows the error's own text or code. With no answer yet (offline included) the card says Loading. Counts
 * already on screen stay when a later refresh fails.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const load = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/compliance.functions", () => ({
  adminYouthOversight: (a: unknown) => load(a),
}));

import { YouthOversightCard } from "./YouthOversightCard";

const KEY = ["admin-youth-oversight", 30];
const LOADING = "Loading youth metrics…";
const TITLE = "Could not load youth metrics.";
const NO_ACTIVITY = "No minor session activity recorded in this window.";

const report = (over: Record<string, unknown> = {}) => ({
  generatedAt: "2026-12-01T00:00:00Z",
  windowDays: 30,
  usage: [{ cohort: "teen_13_15", dayPart: "evening_18_24", members: 6, avgDailyMinutes: 42 }],
  cohorts: [{ cohort: "teen_13_15", members: 6, avgDailyMinutes: 42, overnightMinutes: 0 }],
  backlog: {
    required: 11,
    pending: 12,
    revoked: 14,
    approved: 15,
    stalePending: 13,
    oldestPendingAt: "2026-11-20T00:00:00Z",
  },
  minorsTotal: 216,
  minorsBlocked: 37,
  tracked: 4321,
  ...over,
});

const timeout = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
/** Errors the catalog has its own words or a code for: the alert still says only its fixed title. */
const refusal = () =>
  Object.assign(new Error("permission denied for table parental_consents"), { code: "42501" });
const coded = () => new Error("SUPERADMIN_ONLY");

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <YouthOversightCard />
    </QueryClientProvider>,
  );
  return qc;
}

beforeEach(() => {
  load.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

function expectNoCounts() {
  expect(screen.queryByText("Awaiting guardian request")).toBeNull();
  expect(screen.queryByText("Minor accounts")).toBeNull();
  expect(screen.queryByText(NO_ACTIVITY)).toBeNull();
  expect(screen.queryByText("Consent backlog")).toBeNull();
  expect(screen.queryByText("Overnight use")).toBeNull();
}

describe("YouthOversightCard", () => {
  it("shows an error with Try again when the read fails: no counts, no empty sentence, no error text", async () => {
    load.mockRejectedValue(timeout());
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.textContent).not.toContain("canceling statement");
    expect(alert.textContent).not.toContain("57014");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(LOADING)).toBeNull();
    expect(screen.queryByText(/canceling statement|57014/)).toBeNull();
    expectNoCounts();
  });

  it.each([
    ["a permission refusal", refusal],
    ["an error with a catalog code", coded],
  ])("titles the alert with its fixed words alone for %s", async (_name, error) => {
    load.mockRejectedValue(error());
    renderCard();
    const alert = await screen.findByRole("alert");
    // Exact: no catalog sentence and no code in place of, or after, the title.
    expect(within(alert).getByText(TITLE, { exact: true })).toBeTruthy();
    expect(alert.textContent).not.toContain("You don't have");
    expect(alert.textContent).not.toContain("(");
    expect(alert.textContent).not.toMatch(/permission denied|42501|SUPERADMIN_ONLY/);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expectNoCounts();
  });

  it("reads again on Try again, showing Loading meanwhile, then the counts", async () => {
    let answer!: (v: unknown) => void;
    load.mockRejectedValueOnce(timeout()).mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(report());
    expect(await screen.findByText("4321")).toBeTruthy();
    expect(screen.getByText("Awaiting guardian request")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shows Loading, and no counts, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderCard();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the card must not take that for
    // an answer.
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoCounts();
  });

  it("shows Loading for another window chosen while offline", async () => {
    load.mockResolvedValue(report());
    renderCard();
    expect(await screen.findByText("4321")).toBeTruthy();
    onlineManager.setOnline(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "7d" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoCounts();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps the counts on screen, with no alert, when a later refresh fails", async () => {
    load.mockResolvedValueOnce(report()).mockRejectedValueOnce(timeout());
    const qc = renderCard();
    expect(await screen.findByText("4321")).toBeTruthy();
    // React Query tells the card on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("4321")).toBeTruthy();
    expect(screen.getByText("Awaiting guardian request")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("says there was no activity, with no alert, when the read answers with none", async () => {
    load.mockResolvedValue(
      report({
        usage: [],
        cohorts: [],
        backlog: {
          required: 0,
          pending: 0,
          revoked: 0,
          approved: 0,
          stalePending: 0,
          oldestPendingAt: null,
        },
        minorsTotal: 0,
        minorsBlocked: 0,
        tracked: 0,
      }),
    );
    renderCard();
    expect(await screen.findByText(NO_ACTIVITY)).toBeTruthy();
    expect(screen.getByText("Awaiting guardian request")).toBeTruthy();
    expect(screen.getByText("No queue")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(LOADING)).toBeNull();
  });
});
