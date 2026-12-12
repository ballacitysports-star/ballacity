// @vitest-environment jsdom
/**
 * The Families section of the child-safety panel. Any failed read used to say "Family data is unavailable." with no way
 * to try again, and offline it said so before any read was made. A refusal still says so at once, and a later failed
 * refresh does not bring cached rows back. Any other failure is retried while the section says "Loading…", then shows
 * an error with "Try again", never "No guardian links yet."; rows already on screen stay when a later refresh fails.
 * The read is keyed by the signed-in account: one account's cached families are never drawn for another account signed
 * in later on the same device, nor while signed out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const fetchFamilies = vi.fn();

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
  adminFamilyOverview: () => fetchFamilies(),
}));

import { AdminFamilyPanel } from "./AdminFamilyPanel";

const KEY = ["admin-family-overview", "mod-a"];
const UNAVAILABLE = "Family data is unavailable.";
const TITLE = "Couldn't load the family links.";
const DESCRIPTION = "It's usually temporary — try again in a moment.";

const families = () => ({
  families: [
    {
      linkId: "l1",
      parentUserId: "p1",
      parentName: "Pat",
      childUserId: "c1",
      childName: "Sam",
      childCohort: "child_under_13",
      relationship: "parent",
      linkStatus: "active",
      verified: true,
      consentStatus: "pending",
      createdAt: "2026-12-01T00:00:00Z",
    },
  ],
  inviteCounts: { pending: 2 },
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <AdminFamilyPanel />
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

function expectRows() {
  expect(screen.getByText("Pat → Sam")).toBeTruthy();
  expect(screen.getByText("Consent: pending")).toBeTruthy();
  expect(screen.getByText("2 pending invites")).toBeTruthy();
}

function expectNoRows() {
  expect(screen.queryByText("Pat → Sam")).toBeNull();
  expect(screen.queryByText("No guardian links yet.")).toBeNull();
  expect(screen.queryByText("No family invitations yet.")).toBeNull();
  expect(screen.queryByText(/^Consent:/)).toBeNull();
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});
beforeEach(() => {
  fetchFamilies.mockReset();
  auth.set(signedInAs("mod-a"));
});

describe("AdminFamilyPanel", () => {
  it("says Family data is unavailable. at once on a refusal, with no retry and no Try again", async () => {
    fetchFamilies.mockRejectedValue(new Error("Not authorized."));
    renderPanel();
    expect(await screen.findByText(UNAVAILABLE)).toBeTruthy();
    await settle();
    expect(fetchFamilies).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expectNoRows();
  });

  it("says Loading… while it retries a failed read, never unavailable or an empty list", async () => {
    let fail!: (e: unknown) => void;
    fetchFamilies
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockRejectedValue(new Error("boom"));
    renderPanel();
    await waitFor(() => expect(fetchFamilies).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expectNoRows();
    fail(new Error("boom"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(fetchFamilies).toHaveBeenCalledTimes(4);
  });

  it("retries a failed read, then shows one error with Try again, not an empty list", async () => {
    fetchFamilies.mockRejectedValue(new Error("boom"));
    renderPanel();
    expect(screen.getByText("Loading…")).toBeTruthy();
    const alert = await screen.findByRole("alert");
    await settle();
    expect(fetchFamilies).toHaveBeenCalledTimes(4);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert.textContent).toContain(TITLE);
    expect(alert.textContent).toContain(DESCRIPTION);
    expect(alert.textContent).not.toContain("boom");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.queryByText(/boom/)).toBeNull();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expectNoRows();
  });

  it("reads again on Try again, showing Loading… meanwhile, then the families", async () => {
    let answer!: (v: unknown) => void;
    fetchFamilies
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    answer(families());
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    expectRows();
    expect(fetchFamilies).toHaveBeenCalledTimes(5);
  });

  it("says No guardian links yet. when the answer has none", async () => {
    fetchFamilies.mockResolvedValue({ families: [], inviteCounts: {} });
    renderPanel();
    expect(await screen.findByText("No guardian links yet.")).toBeTruthy();
    expect(screen.getByText("No family invitations yet.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the rows on screen, with no alert, when a later refresh fails", async () => {
    fetchFamilies.mockResolvedValueOnce(families()).mockRejectedValue(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    await refresh(qc);
    expect(fetchFamilies).toHaveBeenCalledTimes(5);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expectRows();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("takes the rows down when a later refresh is refused", async () => {
    fetchFamilies.mockResolvedValueOnce(families()).mockRejectedValue(new Error("Not authorized."));
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    await refresh(qc);
    expect(fetchFamilies).toHaveBeenCalledTimes(2);
    expect(screen.getByText(UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoRows();
  });

  it("keeps the rows down when a refresh after the refusal fails", async () => {
    fetchFamilies
      .mockResolvedValueOnce(families())
      .mockRejectedValueOnce(new Error("Not authorized."))
      .mockRejectedValue(new Error("boom"));
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    await refresh(qc);
    expect(screen.getByText(UNAVAILABLE)).toBeTruthy();
    await refresh(qc);
    expect(fetchFamilies).toHaveBeenCalledTimes(6);
    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByText(UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/boom/)).toBeNull();
    expectNoRows();
  });

  it("says Loading…, not unavailable or an empty list, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    fetchFamilies.mockResolvedValue(families());
    const qc = renderPanel();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(fetchFamilies).not.toHaveBeenCalled();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoRows();
  });
});

describe("AdminFamilyPanel: keyed by the signed-in account", () => {
  /** Another account's answer: a different family. */
  const otherFamilies = () => ({
    families: [{ ...families().families[0], linkId: "l2", parentName: "Lee", childName: "Robin" }],
    inviteCounts: {},
  });

  it("does not show another account's cached rows when the page is opened again: Loading… until its own answer", async () => {
    let answer!: (v: unknown) => void;
    fetchFamilies
      .mockResolvedValueOnce(families())
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    // The first account leaves the page and signs out; the next one signs in on this device and opens it.
    cleanup();
    auth.set(signedInAs("mod-b"));
    render(
      <QueryClientProvider client={qc}>
        <AdminFamilyPanel />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoRows();
    await waitFor(() => expect(fetchFamilies).toHaveBeenCalledTimes(2));
    expectNoRows();
    answer(otherFamilies());
    expect(await screen.findByText("Lee → Robin")).toBeTruthy();
    expect(screen.queryByText("Pat → Sam")).toBeNull();
    expect(screen.queryByText("2 pending invites")).toBeNull();
  });

  it("takes the rows down for the next account signed in, until its own read is refused", async () => {
    let refuse!: (e: unknown) => void;
    fetchFamilies
      .mockResolvedValueOnce(families())
      .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoRows();
    await waitFor(() => expect(fetchFamilies).toHaveBeenCalledTimes(2));
    refuse(new Error("Not authorized."));
    expect(await screen.findByText(UNAVAILABLE)).toBeTruthy();
    await settle();
    expectNoRows();
    expect(fetchFamilies).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(KEY)).toEqual(families());
  });

  it.each([
    ["signed out", SIGNED_OUT],
    ["auth still resolving", AUTH_LOADING],
  ])("says Loading…, never cached rows, and reads nothing while %s", async (_label, state) => {
    fetchFamilies.mockResolvedValue(families());
    renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    act(() => auth.set(state));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoRows();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchFamilies).toHaveBeenCalledTimes(1);
  });

  it("reads nothing until auth has resolved, then reads for the signed-in account", async () => {
    auth.set(AUTH_LOADING);
    fetchFamilies.mockResolvedValue(families());
    const qc = renderPanel();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(fetchFamilies).not.toHaveBeenCalled();
    act(() => auth.set(signedInAs("mod-a")));
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    expect(fetchFamilies).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(KEY)).toEqual(families());
  });

  it("is refetched for the signed-in account by an invalidation of the prefix, not another account's", async () => {
    fetchFamilies
      .mockResolvedValueOnce(families())
      .mockResolvedValueOnce(otherFamilies())
      .mockResolvedValue({ families: [], inviteCounts: {} });
    const qc = renderPanel();
    expect(await screen.findByText("Pat → Sam")).toBeTruthy();
    act(() => auth.set(signedInAs("mod-b")));
    expect(await screen.findByText("Lee → Robin")).toBeTruthy();
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["admin-family-overview"] });
    });
    expect(await screen.findByText("No guardian links yet.")).toBeTruthy();
    await settle();
    expect(fetchFamilies).toHaveBeenCalledTimes(3);
    expect(qc.getQueryData(KEY)).toEqual(families());
    expect(qc.getQueryState(KEY)?.isInvalidated).toBe(true);
  });
});
