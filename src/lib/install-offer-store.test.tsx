// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const ANA = "11111111-1111-4111-8111-111111111111";
const BEN = "22222222-2222-4222-8222-222222222222";
const keyOf = (id: string) => `ballacity.install-offer.${id}`;

/** A fresh copy of the store, as after a page load: nothing held in memory. */
async function loadStore() {
  vi.resetModules();
  return import("./install-offer-store");
}

function Probe({
  store,
  userId,
}: {
  store: Awaited<ReturnType<typeof loadStore>>;
  userId: string | null;
}) {
  const state = store.useInstallOfferState(userId);
  return <output data-testid="state">{JSON.stringify(state)}</output>;
}

const shown = (container: HTMLElement) =>
  JSON.parse(container.querySelector('[data-testid="state"]')!.textContent!);

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("install offer store", () => {
  it("records a first success for that account and keeps it across a reload", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={ANA} />);
    expect(shown(container)).toEqual({
      succeeded: false,
      installAnswered: false,
      alertsAnswered: false,
    });

    act(() => store.recordFirstSuccess(ANA));
    expect(shown(container).succeeded).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(keyOf(ANA))!)).toEqual({
      succeeded: true,
      installAnswered: false,
      alertsAnswered: false,
    });

    cleanup();
    const reloaded = await loadStore();
    const again = render(<Probe store={reloaded} userId={ANA} />);
    expect(shown(again.container).succeeded).toBe(true);
  });

  it("keeps each account's offer apart on a shared phone", async () => {
    const store = await loadStore();
    store.recordFirstSuccess(ANA);
    store.answerInstallOffer(ANA, "both");
    const { container } = render(<Probe store={store} userId={BEN} />);
    expect(shown(container)).toEqual({
      succeeded: false,
      installAnswered: false,
      alertsAnswered: false,
    });
    expect(window.localStorage.getItem(keyOf(BEN))).toBeNull();
  });

  it("answers one line or both, for good", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={ANA} />);
    act(() => store.recordFirstSuccess(ANA));
    act(() => store.answerInstallOffer(ANA, "alerts"));
    expect(shown(container)).toEqual({
      succeeded: true,
      installAnswered: false,
      alertsAnswered: true,
    });
    act(() => store.answerInstallOffer(ANA, "install"));
    expect(shown(container).installAnswered).toBe(true);
    // A later success does not reopen an answered offer.
    act(() => store.recordFirstSuccess(ANA));
    expect(shown(container)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });

    cleanup();
    const reloaded = await loadStore();
    reloaded.answerInstallOffer(BEN, "both");
    expect(JSON.parse(window.localStorage.getItem(keyOf(BEN))!)).toEqual({
      succeeded: false,
      installAnswered: true,
      alertsAnswered: true,
    });
  });

  it("counts a success recorded without an id for the account the offer is mounted for", async () => {
    const store = await loadStore();
    // Nobody is signed in on this page: nothing to record it for.
    store.recordFirstSuccess();
    expect(window.localStorage.length).toBe(0);

    const { container, unmount } = render(<Probe store={store} userId={ANA} />);
    act(() => store.recordFirstSuccess());
    expect(shown(container).succeeded).toBe(true);
    expect(window.localStorage.getItem(keyOf(ANA))).toContain('"succeeded":true');

    unmount();
    store.recordFirstSuccess(null);
    expect(window.localStorage.getItem(keyOf(BEN))).toBeNull();
    expect(window.localStorage.length).toBe(1);
  });

  it("says nothing is recorded while signed out", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={null} />);
    expect(shown(container).succeeded).toBe(false);
  });

  it("never throws when the browser refuses storage, and still remembers for this visit", async () => {
    const store = await loadStore();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const { container } = render(<Probe store={store} userId={ANA} />);
    expect(() => act(() => store.recordFirstSuccess(ANA))).not.toThrow();
    expect(shown(container).succeeded).toBe(true);
    expect(() => act(() => store.answerInstallOffer(ANA, "both"))).not.toThrow();
    expect(shown(container).alertsAnswered).toBe(true);
  });

  it("reads a damaged saved value as nothing recorded", async () => {
    window.localStorage.setItem(keyOf(ANA), "{not json");
    window.localStorage.setItem(
      keyOf(BEN),
      JSON.stringify({ succeeded: "yes", installAnswered: 1 }),
    );
    const store = await loadStore();
    const ana = render(<Probe store={store} userId={ANA} />);
    expect(shown(ana.container).succeeded).toBe(false);
    cleanup();
    const ben = render(<Probe store={store} userId={BEN} />);
    expect(shown(ben.container)).toEqual({
      succeeded: false,
      installAnswered: false,
      alertsAnswered: false,
    });
  });

  it("does not write over an answer given in another tab while nothing here was listening", async () => {
    // The offer is not on every page. This page read the state earlier, then another tab closed the whole offer.
    const store = await loadStore();
    store.recordFirstSuccess(ANA);
    window.localStorage.setItem(
      keyOf(ANA),
      JSON.stringify({ succeeded: true, installAnswered: true, alertsAnswered: true }),
    );
    // No storage event was heard here. Answering one line must not save the other as unanswered.
    store.answerInstallOffer(ANA, "alerts");
    expect(JSON.parse(window.localStorage.getItem(keyOf(ANA))!)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
    // Nor may a later success.
    store.recordFirstSuccess(ANA);
    expect(JSON.parse(window.localStorage.getItem(keyOf(ANA))!).installAnswered).toBe(true);
    const { container } = render(<Probe store={store} userId={ANA} />);
    expect(shown(container)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
  });

  it("looks at storage again when the offer comes back on screen", async () => {
    const store = await loadStore();
    const first = render(<Probe store={store} userId={ANA} />);
    act(() => store.recordFirstSuccess(ANA));
    expect(shown(first.container).installAnswered).toBe(false);
    first.unmount();
    // Closed in another tab while this page showed no offer and heard no storage event.
    window.localStorage.setItem(
      keyOf(ANA),
      JSON.stringify({ succeeded: true, installAnswered: true, alertsAnswered: true }),
    );
    const back = render(<Probe store={store} userId={ANA} />);
    expect(shown(back.container)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
  });

  it("tells the offer on screen when a write here finds the other tab's answer", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={ANA} />);
    act(() => store.recordFirstSuccess(ANA));
    window.localStorage.setItem(
      keyOf(ANA),
      JSON.stringify({ succeeded: true, installAnswered: true, alertsAnswered: true }),
    );
    // Nothing new is recorded by this call, but the other tab's answer is now known here.
    act(() => store.recordFirstSuccess(ANA));
    expect(shown(container).installAnswered).toBe(true);
    expect(shown(container).alertsAnswered).toBe(true);
  });

  it("never takes back an answer, whatever storage says later", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={ANA} />);
    act(() => store.answerInstallOffer(ANA, "both"));
    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(shown(container).installAnswered).toBe(true);
    expect(shown(container).alertsAnswered).toBe(true);
    // And the next write puts it back in storage.
    act(() => store.recordFirstSuccess(ANA));
    expect(JSON.parse(window.localStorage.getItem(keyOf(ANA))!)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
  });

  it("saves an answer storage refused earlier with the next write that works", async () => {
    const store = await loadStore();
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    store.answerInstallOffer(ANA, "both");
    expect(window.localStorage.getItem(keyOf(ANA))).toBeNull();
    refuse.mockRestore();
    // Nothing changes in this call; what was held is saved all the same.
    store.answerInstallOffer(ANA, "install");
    expect(JSON.parse(window.localStorage.getItem(keyOf(ANA))!)).toEqual({
      succeeded: false,
      installAnswered: true,
      alertsAnswered: true,
    });
  });

  it("keeps the same value for React while nothing changes", async () => {
    const store = await loadStore();
    const seen: unknown[] = [];
    function Watch() {
      seen.push(store.useInstallOfferState(ANA));
      return null;
    }
    const view = render(<Watch />);
    act(() => store.recordFirstSuccess(ANA));
    const after = seen.at(-1);
    // The same answer again, and a storage event that brings nothing new: no new value, so no redraw loop.
    act(() => store.recordFirstSuccess(ANA));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: keyOf(ANA) }));
    });
    view.rerender(<Watch />);
    expect(seen.at(-1)).toBe(after);
  });

  it("picks up an answer given in another tab instead of offering again here", async () => {
    const store = await loadStore();
    const { container } = render(<Probe store={store} userId={ANA} />);
    act(() => store.recordFirstSuccess(ANA));
    const answered = JSON.stringify({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
    act(() => {
      window.localStorage.setItem(keyOf(ANA), answered);
      window.dispatchEvent(new StorageEvent("storage", { key: keyOf(ANA), newValue: answered }));
    });
    expect(shown(container)).toEqual({
      succeeded: true,
      installAnswered: true,
      alertsAnswered: true,
    });
  });
});
