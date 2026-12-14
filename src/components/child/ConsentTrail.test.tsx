// @vitest-environment jsdom
/**
 * The Parent Center's approval history for one child. It used to gate on isLoading and fall back to no entries, so a
 * failed read, or one React Query held while offline, said "No approval activity recorded yet.", which was not true. It
 * now says "Loading history…" until an answer, shows an error with "Try again" when the read failed with nothing to
 * show, and keeps the history on screen when a later refresh fails. The empty sentence is only for an answer with none.
 * Rendered with the real hook; only the server function is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const getTrail = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "g1" }, loading: false }) }));
vi.mock("@/lib/child-safety.functions", () => ({
  getChildConsentTrail: (a: unknown) => getTrail(a),
}));

import { ConsentTrail } from "./ConsentTrail";

const KEY = ["child-consent-trail", "c1"];
const EMPTY = "No approval activity recorded yet.";
const LOADING = "Loading history…";
const TITLE = "Couldn't load the approval history.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";

const entry = {
  id: "e1",
  action: "consent_approved",
  fromStatus: "pending",
  toStatus: "approved",
  method: null,
  createdAt: "2026-12-01T00:00:00Z",
};

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ConsentTrail childUserId="c1" />
    </QueryClientProvider>,
  );
}

function expectNoHistory() {
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(screen.queryByText("Approval granted")).toBeNull();
}

beforeEach(() => {
  getTrail.mockReset();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("ConsentTrail", () => {
  it("says Loading history…, not the empty sentence, until the read answers", async () => {
    getTrail.mockReturnValue(new Promise(() => {}));
    show();
    expect(await screen.findByText(LOADING)).toBeTruthy();
    expect(getTrail).toHaveBeenCalledWith({ data: { childUserId: "c1" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoHistory();
  });

  it("says Loading history…, not the empty sentence, while React Query holds the read offline", async () => {
    onlineManager.setOnline(false);
    getTrail.mockResolvedValue([entry]);
    show();
    expect(await screen.findByText(LOADING)).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(getTrail).not.toHaveBeenCalled();
    expectNoHistory();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("Approval granted")).toBeTruthy();
  });

  it("shows an error with Try again, not the empty sentence or the server's words, when the read fails", async () => {
    getTrail.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    show();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.className).toContain("py-5");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/canceling statement/)).toBeNull();
    expect(screen.queryByText(LOADING)).toBeNull();
    expectNoHistory();
  });

  it("reads again on Try again, saying Loading history… meanwhile, then shows the history", async () => {
    let answer!: (v: unknown) => void;
    getTrail
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(LOADING)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => answer([entry]));
    expect(await screen.findByText("Approval granted")).toBeTruthy();
    expect(getTrail).toHaveBeenCalledTimes(2);
  });

  it("says No approval activity recorded yet. only for an answer with none", async () => {
    getTrail.mockResolvedValue([]);
    show();
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(LOADING)).toBeNull();
  });

  it("keeps the history on screen, with no alert, when a later refresh fails", async () => {
    getTrail.mockResolvedValueOnce([entry]).mockRejectedValue(new Error("boom"));
    show();
    expect(await screen.findByText("Approval granted")).toBeTruthy();
    // React Query tells the component on a later task (setTimeout 0).
    await act(async () => {
      await qc.refetchQueries({ queryKey: KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText("Approval granted")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });
});
