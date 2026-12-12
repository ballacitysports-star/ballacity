// @vitest-environment jsdom
/**
 * The child-safety queues (/admin/child-safety and the superadmin Youth tab). Any failed read used to say "Not
 * authorized — …" with no way to try again, and a failed refresh took the queues off screen. A refusal still says so
 * at once, and takes cached queues down too, for good: a later failed refresh does not bring them back. Any other
 * failure is retried while the panel says "Loading…", then shows an error with "Try again", never an empty queue;
 * queues already on screen stay when a later refresh fails. The read is keyed by the signed-in account: one account's
 * cached queues are never drawn for another account signed in later on the same device, nor while signed out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { CHILD_POLICY_DISCLAIMER, DEFAULT_AGE_POLICY } from "@/lib/child-policy";
import { Refusal } from "@/lib/child-safety-refusal";

const fetchOverview = vi.fn();
const clearReview = vi.fn();
const resolveRequest = vi.fn();

/** The signed-in account, as useAuth publishes it; `auth.set` inside act re-renders the panel, as a sign-in would. */
type AuthState = {
  user: { id: string } | null;
  session: { user: { id: string } } | null;
  loading: boolean;
};
const auth = vi.hoisted(() => {
  let state: AuthState = { user: null, session: null, loading: true };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: AuthState) {
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
});
const signedInAs = (id: string): AuthState => ({
  user: { id },
  session: { user: { id } },
  loading: false,
});
const SIGNED_OUT: AuthState = { user: null, session: null, loading: false };
const AUTH_LOADING: AuthState = { user: null, session: null, loading: true };

vi.mock("@/hooks/use-auth", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useAuth: () => useSyncExternalStore(auth.subscribe, auth.get) };
});
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/child-safety.functions", () => ({
  childSafetyOverview: () => fetchOverview(),
  resolveAgeReview: (a: unknown) => clearReview(a),
  resolveParentRequest: (a: unknown) => resolveRequest(a),
}));
vi.mock("@/components/child/AdminFamilyPanel", () => ({
  AdminFamilyPanel: () => <p>Families section</p>,
}));
vi.mock("@/components/child/BirthdayCorrectionQueue", () => ({
  BirthdayCorrectionQueue: () => <p>Birthday corrections section</p>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ChildSafetyPanel } from "./ChildSafetyPanel";

const KEY = ["admin-child-safety", "mod-a"];
const NOT_AUTHORIZED =
  "Not authorized — this section is restricted to moderators and administrators.";
const TITLE = "Couldn't load the child-safety queues.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";
const STUBS = ["Families section", "Birthday corrections section"];

const overview = () => ({
  cohortCounts: { adult: 3 },
  consentCounts: { pending: 1 },
  ageReviews: [{ userId: "u1", displayName: "Sam", cohort: "teen_13_15" }],
  openRequests: [
    {
      id: "r1",
      kind: "data_export",
      status: "open",
      childUserId: "c1",
      createdAt: "2026-12-01T00:00:00Z",
      details: "Please send a copy",
    },
  ],
  policy: DEFAULT_AGE_POLICY,
});

/** The app's client defaults, with no backoff: the panel's own retry rule still applies. */
function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <ChildSafetyPanel />
    </QueryClientProvider>,
  );
  return qc;
}

/** Lets React Query's later tasks (retries, notifications) run inside act. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

/** Refetches and lets React Query tell the panel, which it does on a later task (setTimeout 0). */
async function refresh(qc: QueryClient) {
  await act(async () => {
    await qc.refetchQueries({ queryKey: KEY });
    await new Promise((r) => setTimeout(r, 0));
  });
}

function expectQueues() {
  expect(screen.getByText(/Sam · currently/)).toBeTruthy();
  expect(screen.getByText("Please send a copy")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Keep restricted" })).toBeTruthy();
  for (const stub of STUBS) expect(screen.getByText(stub)).toBeTruthy();
}

function expectNoQueues() {
  expect(screen.queryByText(/Sam · currently/)).toBeNull();
  expect(screen.queryByText("Nothing to review.")).toBeNull();
  expect(screen.queryByText("No open requests.")).toBeNull();
  expect(screen.queryByText("Active policy")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  for (const stub of STUBS) expect(screen.queryByText(stub)).toBeNull();
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  fetchOverview.mockReset();
  clearReview.mockReset();
  resolveRequest.mockReset();
  auth.set(signedInAs("mod-a"));
});

describe("ChildSafetyPanel: a refusal", () => {
  it.each(["Not authorized.", "Unauthorized: No authorization header provided"])(
    "says Not authorized at once for %j, with no retry and no Try again",
    async (message) => {
      fetchOverview.mockRejectedValue(new Error(message));
      renderPanel();
      expect(await screen.findByText(NOT_AUTHORIZED)).toBeTruthy();
      await settle();
      expect(fetchOverview).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(screen.queryByText(message)).toBeNull();
      expectNoQueues();
    },
  );

  it("takes queues already on screen down when a later refresh is refused", async () => {
    fetchOverview.mockResolvedValueOnce(overview()).mockRejectedValue(new Error("Not authorized."));
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    await refresh(qc);
    expect(screen.getByText(NOT_AUTHORIZED)).toBeTruthy();
    expect(fetchOverview).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoQueues();
  });

  it("keeps the queues down when a refresh after the refusal fails", async () => {
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockRejectedValueOnce(new Error("Not authorized."))
      .mockRejectedValue(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    await refresh(qc);
    expect(screen.getByText(NOT_AUTHORIZED)).toBeTruthy();
    await refresh(qc);
    expect(fetchOverview).toHaveBeenCalledTimes(6);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(NOT_AUTHORIZED)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/boom/)).toBeNull();
    expectNoQueues();
  });

  it("shows the queues again when a refresh after the refusal answers", async () => {
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockRejectedValueOnce(new Error("Not authorized."))
      .mockResolvedValue(overview());
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    await refresh(qc);
    expect(screen.getByText(NOT_AUTHORIZED)).toBeTruthy();
    await refresh(qc);
    expect(fetchOverview).toHaveBeenCalledTimes(3);
    expectQueues();
    expect(screen.queryByText(NOT_AUTHORIZED)).toBeNull();
  });
});

describe("ChildSafetyPanel: a failed read", () => {
  it("says Loading… while it retries, never Not authorized or an empty queue", async () => {
    let fail!: (e: unknown) => void;
    fetchOverview
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockRejectedValue(new Error("boom"));
    renderPanel();
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NOT_AUTHORIZED)).toBeNull();
    expectNoQueues();
    fail(new Error("boom"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(fetchOverview).toHaveBeenCalledTimes(4);
  });

  it("shows one error with Try again after the retries, not Not authorized or empty queues", async () => {
    fetchOverview.mockRejectedValue(new Error("boom"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    await settle();
    expect(fetchOverview).toHaveBeenCalledTimes(4);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/boom/)).toBeNull();
    expect(screen.queryByText(/Not authorized/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expectNoQueues();
    expect(screen.getByText(CHILD_POLICY_DISCLAIMER)).toBeTruthy();
  });

  it("never shows the server's or the network's own words", async () => {
    fetchOverview.mockRejectedValue(new TypeError("Failed to fetch"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  });

  it("reads again on Try again, showing Loading… meanwhile, then the queues", async () => {
    let answer!: (v: unknown) => void;
    fetchOverview
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(overview());
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    expectQueues();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchOverview).toHaveBeenCalledTimes(5);
  });

  it("keeps the queues on screen, with no alert, when a later refresh fails", async () => {
    fetchOverview.mockResolvedValueOnce(overview()).mockRejectedValue(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    await refresh(qc);
    expect(fetchOverview).toHaveBeenCalledTimes(5);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expectQueues();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NOT_AUTHORIZED)).toBeNull();
  });
});

describe("ChildSafetyPanel: answers", () => {
  it("says Nothing to review. and No open requests. when the queues are empty", async () => {
    fetchOverview.mockResolvedValue({ ...overview(), ageReviews: [], openRequests: [] });
    renderPanel();
    expect(await screen.findByText("Nothing to review.")).toBeTruthy();
    expect(screen.getByText("No open requests.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText("(legal decision required before enabling)", { exact: false }),
    ).toBeTruthy();
  });

  it("says Loading…, not an empty queue, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    fetchOverview.mockResolvedValue(overview());
    const qc = renderPanel();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(fetchOverview).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(NOT_AUTHORIZED)).toBeNull();
    expectNoQueues();
  });
});

describe("ChildSafetyPanel: keyed by the signed-in account", () => {
  /** Another account's queues: a different minor and a different guardian request. */
  const otherOverview = () => ({
    ...overview(),
    ageReviews: [{ userId: "u2", displayName: "Robin", cohort: "child_under_13" }],
    openRequests: [],
  });

  it("does not show another account's cached queues when the page is opened again: Loading… until its own answer", async () => {
    let answer!: (v: unknown) => void;
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    // The first account leaves the page and signs out; the next one signs in on this device and opens it.
    cleanup();
    auth.set(signedInAs("mod-b"));
    render(
      <QueryClientProvider client={qc}>
        <ChildSafetyPanel />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoQueues();
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(2));
    expectNoQueues();
    answer(otherOverview());
    expect(await screen.findByText(/Robin · currently/)).toBeTruthy();
    expect(screen.queryByText(/Sam · currently/)).toBeNull();
    expect(screen.queryByText("Please send a copy")).toBeNull();
  });

  it("takes the queues down for the next account signed in, until its own read is refused", async () => {
    let refuse!: (e: unknown) => void;
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoQueues();
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(2));
    expectNoQueues();
    refuse(new Error("Not authorized."));
    expect(await screen.findByText(NOT_AUTHORIZED)).toBeTruthy();
    await settle();
    expectNoQueues();
    expect(fetchOverview).toHaveBeenCalledTimes(2);
    // The first account's queues stay under its own key, never under the next account's.
    expect(qc.getQueryData(["admin-child-safety", "mod-b"])).toBeInstanceOf(Refusal);
    expect(qc.getQueryData(KEY)).toEqual(overview());
  });

  it("keeps the first account's late answer under its own key, never shown to the next account", async () => {
    let answerA!: (v: unknown) => void;
    let answerB!: (v: unknown) => void;
    fetchOverview
      .mockReturnValueOnce(new Promise((r) => (answerA = r)))
      .mockReturnValueOnce(new Promise((r) => (answerB = r)));
    const qc = renderPanel();
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(1));
    act(() => auth.set(signedInAs("mod-b")));
    await waitFor(() => expect(fetchOverview).toHaveBeenCalledTimes(2));
    await act(async () => answerA(overview()));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoQueues();
    expect(qc.getQueryData(KEY)).toEqual(overview());
    answerB(otherOverview());
    expect(await screen.findByText(/Robin · currently/)).toBeTruthy();
    expect(screen.queryByText(/Sam · currently/)).toBeNull();
  });

  it.each([
    ["signed out", SIGNED_OUT],
    ["auth still resolving", AUTH_LOADING],
  ])("says Loading…, never cached queues, and reads nothing while %s", async (_label, state) => {
    fetchOverview.mockResolvedValue(overview());
    renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    act(() => auth.set(state));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoQueues();
    expect(screen.queryByText(NOT_AUTHORIZED)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchOverview).toHaveBeenCalledTimes(1);
  });

  it("reads nothing until auth has resolved, then reads for the signed-in account", async () => {
    auth.set(AUTH_LOADING);
    fetchOverview.mockResolvedValue(overview());
    const qc = renderPanel();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(fetchOverview).not.toHaveBeenCalled();
    act(() => auth.set(signedInAs("mod-a")));
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    expect(fetchOverview).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(KEY)).toEqual(overview());
  });

  it("refetches the signed-in account's queues after Approve", async () => {
    clearReview.mockResolvedValue(undefined);
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockResolvedValue({ ...overview(), ageReviews: [] });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Nothing to review.")).toBeTruthy();
    expect(clearReview).toHaveBeenCalledWith({ data: { userId: "u1", approve: true } });
    expect(fetchOverview).toHaveBeenCalledTimes(2);
  });

  it("refetches the signed-in account's queues after a guardian request update", async () => {
    resolveRequest.mockResolvedValue(undefined);
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockResolvedValue({ ...overview(), openRequests: [] });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "completed" }));
    expect(await screen.findByText("No open requests.")).toBeTruthy();
    expect(resolveRequest).toHaveBeenCalledWith({ data: { id: "r1", status: "completed" } });
    expect(fetchOverview).toHaveBeenCalledTimes(2);
  });

  it("after a switch, Approve refetches the signed-in account's queues, not the first account's", async () => {
    clearReview.mockResolvedValue(undefined);
    fetchOverview
      .mockResolvedValueOnce(overview())
      .mockResolvedValueOnce(otherOverview())
      .mockResolvedValue({ ...otherOverview(), ageReviews: [] });
    const qc = renderPanel();
    expect(await screen.findByText(/Sam · currently/)).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(await screen.findByText(/Robin · currently/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Nothing to review.")).toBeTruthy();
    expect(clearReview).toHaveBeenCalledWith({ data: { userId: "u2", approve: true } });
    await settle();
    expect(fetchOverview).toHaveBeenCalledTimes(3);
    // The first account's cached read is marked stale by the prefix, not read again with this account's session.
    expect(qc.getQueryData(KEY)).toEqual(overview());
    expect(qc.getQueryState(KEY)?.isInvalidated).toBe(true);
    expect(screen.queryByText(/Sam · currently/)).toBeNull();
  });
});
