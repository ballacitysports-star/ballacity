// @vitest-environment jsdom
/**
 * The birthday correction queue inside the child-safety panel. Offline it used to say "No requests waiting." before
 * any read was made, a failed refresh replaced the list with an error, and nothing offered "Try again". The database's
 * refusal ('FORBIDDEN: admin access required.', for a moderator without the admin role) still shows its sentence at
 * once, and a later failed refresh does not bring a cached list back. Any other failure is retried while the queue
 * says "Loading…", then shows an error with "Try again"; a list already on screen stays when a later refresh fails.
 * The real hook runs; only the server functions are faked. The read is keyed by the signed-in account: one account's
 * cached queue is never drawn for another account signed in later on the same device, nor while signed out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const listCorrections = vi.fn();
const reviewCorrection = vi.fn();

/** The signed-in account, as useAuth publishes it; `auth.set` inside act re-renders the queue, as a sign-in would. */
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

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/birthday-lock.functions", () => ({
  getMyBirthdayLock: vi.fn(),
  listBirthdayCorrections: (a: unknown) => listCorrections(a),
  requestBirthdayCorrection: vi.fn(),
  reviewBirthdayCorrection: (a: unknown) => reviewCorrection(a),
}));
vi.mock("@/hooks/use-auth", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useAuth: () => useSyncExternalStore(auth.subscribe, auth.get) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { BirthdayCorrectionQueue } from "./BirthdayCorrectionQueue";

const KEY = ["birthday-corrections", "mod-a", "pending"];
const FORBIDDEN = "You don't have access to that.";
const TITLE = "Couldn't load birthday corrections.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";

const requests = () => [
  {
    id: "b1",
    userId: "u1",
    displayName: "Sam",
    handle: "sam",
    currentBirthday: "2012-01-01",
    requestedBirthday: "2011-01-01",
    reason: "The year was entered wrong at sign-up.",
    evidence: null,
    status: "pending",
    createdAt: "2026-12-01T00:00:00Z",
  },
];

function renderQueue() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <BirthdayCorrectionQueue />
    </QueryClientProvider>,
  );
  return qc;
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

async function refresh(qc: QueryClient) {
  await act(async () => {
    await qc.refetchQueries({ queryKey: KEY });
    await new Promise((r) => setTimeout(r, 0));
  });
}

function expectList() {
  expect(screen.getByText("The year was entered wrong at sign-up.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
}

function expectNoList() {
  expect(screen.queryByText("The year was entered wrong at sign-up.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.queryByText("No requests waiting.")).toBeNull();
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  listCorrections.mockReset();
  reviewCorrection.mockReset();
  auth.set(signedInAs("mod-a"));
});

describe("BirthdayCorrectionQueue", () => {
  it.each([
    [FORBIDDEN, FORBIDDEN],
    [
      "Unauthorized: No authorization header provided",
      "Your session has ended. Sign in again to continue.",
    ],
  ])(
    "shows the refusal %j at once as before, with no retry and no Try again",
    async (message, shown) => {
      listCorrections.mockRejectedValue(new Error(message));
      renderQueue();
      expect(await screen.findByText(shown)).toBeTruthy();
      await settle();
      expect(listCorrections).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expectNoList();
    },
  );

  it("says Loading… while it retries a failed read, then shows one error with Try again", async () => {
    let fail!: (e: unknown) => void;
    listCorrections
      .mockRejectedValueOnce(new Error("Something went wrong. Please try again."))
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockRejectedValue(new Error("Something went wrong. Please try again."));
    renderQueue();
    await waitFor(() => expect(listCorrections).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoList();
    fail(new Error("Something went wrong. Please try again."));
    const alert = await screen.findByRole("alert");
    await settle();
    expect(listCorrections).toHaveBeenCalledTimes(4);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(FORBIDDEN)).toBeNull();
    expectNoList();
  });

  it("never shows the network's own words", async () => {
    listCorrections.mockRejectedValue(new TypeError("Failed to fetch"));
    renderQueue();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TITLE);
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  });

  it("reads again on Try again, showing Loading… meanwhile, then the list", async () => {
    let answer!: (v: unknown) => void;
    listCorrections
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderQueue();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(requests());
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    expectList();
    expect(listCorrections).toHaveBeenCalledTimes(5);
  });

  it("says No requests waiting. when the answer has none", async () => {
    listCorrections.mockResolvedValue([]);
    renderQueue();
    expect(await screen.findByText("No requests waiting.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the list on screen, with no error, when a later refresh fails", async () => {
    listCorrections.mockResolvedValueOnce(requests()).mockRejectedValue(new Error("boom"));
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    await refresh(qc);
    expect(listCorrections).toHaveBeenCalledTimes(5);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expectList();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("takes the list down when a later refresh is refused", async () => {
    listCorrections.mockResolvedValueOnce(requests()).mockRejectedValue(new Error(FORBIDDEN));
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    await refresh(qc);
    expect(listCorrections).toHaveBeenCalledTimes(2);
    expect(screen.getByText(FORBIDDEN)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoList();
  });

  it("keeps the list down when a refresh after the refusal fails", async () => {
    listCorrections
      .mockResolvedValueOnce(requests())
      .mockRejectedValueOnce(new Error(FORBIDDEN))
      .mockRejectedValue(new Error("boom"));
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    await refresh(qc);
    expect(screen.getByText(FORBIDDEN)).toBeTruthy();
    await refresh(qc);
    expect(listCorrections).toHaveBeenCalledTimes(6);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(FORBIDDEN)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/boom/)).toBeNull();
    expectNoList();
  });

  it("says Loading…, not No requests waiting., while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    listCorrections.mockResolvedValue(requests());
    const qc = renderQueue();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(listCorrections).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoList();
  });
});

describe("BirthdayCorrectionQueue: keyed by the signed-in account", () => {
  /** Another account's answer: a different member's request. */
  const otherRequests = () => [
    {
      ...requests()[0],
      id: "b2",
      displayName: "Robin",
      handle: "robin",
      reason: "Typo in the month.",
    },
  ];

  it("does not show another account's cached list when the page is opened again: Loading… until its own answer", async () => {
    let answer!: (v: unknown) => void;
    listCorrections
      .mockResolvedValueOnce(requests())
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    // The first account leaves the page and signs out; the next one signs in on this device and opens it.
    cleanup();
    auth.set(signedInAs("mod-b"));
    render(
      <QueryClientProvider client={qc}>
        <BirthdayCorrectionQueue />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoList();
    await waitFor(() => expect(listCorrections).toHaveBeenCalledTimes(2));
    expectNoList();
    answer(otherRequests());
    expect(await screen.findByText("Typo in the month.")).toBeTruthy();
    expect(screen.queryByText("The year was entered wrong at sign-up.")).toBeNull();
    expect(screen.queryByText("@sam")).toBeNull();
  });

  it("takes the list down for the next account signed in, until its own read is refused", async () => {
    let refuse!: (e: unknown) => void;
    listCorrections
      .mockResolvedValueOnce(requests())
      .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoList();
    await waitFor(() => expect(listCorrections).toHaveBeenCalledTimes(2));
    refuse(new Error(FORBIDDEN));
    expect(await screen.findByText(FORBIDDEN)).toBeTruthy();
    await settle();
    expectNoList();
    expect(listCorrections).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(KEY)).toEqual(requests());
  });

  it.each([
    ["signed out", SIGNED_OUT],
    ["auth still resolving", AUTH_LOADING],
  ])("says Loading…, never a cached list, and reads nothing while %s", async (_label, state) => {
    listCorrections.mockResolvedValue(requests());
    renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    act(() => auth.set(state));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoList();
    expect(screen.queryByText(FORBIDDEN)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listCorrections).toHaveBeenCalledTimes(1);
  });

  it("reads nothing until auth has resolved, then reads for the signed-in account", async () => {
    auth.set(AUTH_LOADING);
    listCorrections.mockResolvedValue(requests());
    const qc = renderQueue();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(listCorrections).not.toHaveBeenCalled();
    act(() => auth.set(signedInAs("mod-a")));
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    expect(listCorrections).toHaveBeenCalledTimes(1);
    expect(listCorrections).toHaveBeenCalledWith({ data: { status: "pending" } });
    expect(qc.getQueryData(KEY)).toEqual(requests());
  });

  it("refetches the signed-in account's queue after Approve", async () => {
    reviewCorrection.mockResolvedValue(undefined);
    listCorrections.mockResolvedValueOnce(requests()).mockResolvedValue([]);
    renderQueue();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("No requests waiting.")).toBeTruthy();
    expect(reviewCorrection).toHaveBeenCalledWith({
      data: { id: "b1", approve: true, notes: "" },
    });
    expect(listCorrections).toHaveBeenCalledTimes(2);
  });

  it("after a switch, Decline refetches the signed-in account's queue, not the first account's", async () => {
    reviewCorrection.mockResolvedValue(undefined);
    listCorrections
      .mockResolvedValueOnce(requests())
      .mockResolvedValueOnce(otherRequests())
      .mockResolvedValue([]);
    const qc = renderQueue();
    expect(await screen.findByText("The year was entered wrong at sign-up.")).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(await screen.findByText("Typo in the month.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(await screen.findByText("No requests waiting.")).toBeTruthy();
    expect(reviewCorrection).toHaveBeenCalledWith({
      data: { id: "b2", approve: false, notes: "" },
    });
    await settle();
    expect(listCorrections).toHaveBeenCalledTimes(3);
    // The first account's cached queue is marked stale by the prefix, not read again with this account's session.
    expect(qc.getQueryData(KEY)).toEqual(requests());
    expect(qc.getQueryState(KEY)?.isInvalidated).toBe(true);
    expect(screen.queryByText("The year was entered wrong at sign-up.")).toBeNull();
  });
});
