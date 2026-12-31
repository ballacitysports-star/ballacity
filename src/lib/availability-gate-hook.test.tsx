// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The posting check as the pages get it: `canStartQuickPost` is answered on the same loading as `canPost` (sign-in
 * and the account's profiles), not on the list of the member's posts, and `missing` keeps one identity while its
 * answer is the same.
 */
const env = vi.hoisted(() => ({
  user: { id: "me" } as { id: string } | null,
  authLoading: false,
  active: { kind: "player" } as { kind: string } | null,
  profilesLoading: false,
  profile: { name: "Sam", sports: [] as { level?: { tier?: string } | null }[] } as null | {
    name: string;
    sports: { level?: { tier?: string } | null }[];
  },
  /** The stored profile was read. False: `profile` is this browser's copy alone. */
  profileLoaded: true,
  /** The stored profile could not be read (or gave no answer for too long): the copy is all there is. */
  profileFailed: false,
  posts: null as null | Promise<unknown[]>,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: env.user, loading: env.authLoading }),
}));
vi.mock("@/lib/account-profiles", () => ({
  useMyProfiles: () => ({ active: env.active, loading: env.profilesLoading }),
}));
vi.mock("@/lib/user-prefs-store", () => ({
  useMyProfileState: () => ({
    profile: env.profile,
    loaded: env.profileLoaded,
    failed: env.profileFailed,
  }),
}));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: () => env.posts ?? Promise.resolve([]),
}));

import { quickPostStep, useAvailabilityGate, useQuickPostFlow } from "./availability-gate";

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  env.user = { id: "me" };
  env.authLoading = false;
  env.active = { kind: "player" };
  env.profilesLoading = false;
  env.profile = { name: "Sam", sports: [] };
  env.profileLoaded = true;
  env.profileFailed = false;
  env.posts = null;
});
afterEach(cleanup);

describe("useAvailabilityGate", () => {
  it("a named member with no level may not post, but may open the sheet that asks for one", async () => {
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canPost).toBe(false);
    expect(result.current.reason).toBe("incomplete_profile");
    expect(result.current.missing).toEqual({ name: false, sportLevel: true });
    expect(result.current.canStartQuickPost).toBe(true);
  });

  it("with a level: may post and may open the sheet", async () => {
    env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.canPost).toBe(true);
    expect(result.current.canStartQuickPost).toBe(true);
    expect(result.current.missing).toEqual({ name: false, sportLevel: false });
  });

  it("neither answer is given while sign-in or the profiles are loading", () => {
    env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
    env.profilesLoading = true;
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.canPost).toBe(false);
    expect(result.current.canStartQuickPost).toBe(false);
    expect(result.current.checking).toBe(true);
    env.profilesLoading = false;
    env.authLoading = true;
    rerender();
    expect(result.current.canPost).toBe(false);
    expect(result.current.canStartQuickPost).toBe(false);
    expect(result.current.checking).toBe(true);
    env.authLoading = false;
    rerender();
    expect(result.current.checking).toBe(false);
    expect(result.current.canPost).toBe(true);
  });

  it("both answers come without waiting for the member's posts, which only `loading` waits for", async () => {
    env.posts = new Promise(() => {});
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.loading).toBe(true);
    expect(result.current.checking).toBe(false);
    expect(result.current.canStartQuickPost).toBe(true);
    expect(result.current.canPost).toBe(false);
  });

  it("a refusal is ready before the member's posts have loaded: a tap is told at once to switch profiles", () => {
    env.posts = new Promise(() => {});
    env.active = { kind: "team" };
    const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.loading).toBe(true);
    expect(result.current.reason).toBe("wrong_profile");
    expect(quickPostStep(result.current)).toBe("refuse");
  });

  it("`missing` is the same object from render to render while its answer is the same", async () => {
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    const first = result.current.missing;
    rerender();
    expect(result.current.missing).toBe(first);
    env.profile = { name: "", sports: [] };
    rerender();
    expect(result.current.missing).not.toBe(first);
    expect(result.current.missing).toEqual({ name: true, sportLevel: true });
  });

  it("the wrong profile and a signed-out visitor get neither", () => {
    env.active = { kind: "team" };
    const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
    expect(result.current.reason).toBe("wrong_profile");
    expect(result.current.canStartQuickPost).toBe(false);
    env.user = null;
    rerender();
    expect(result.current.reason).toBe("signed_out");
    expect(result.current.canStartQuickPost).toBe(false);
  });

  describe("profilePending: a no that rests on this browser's copy of the profile alone", () => {
    it("is said while the stored profile has not answered, and taken back when it has", () => {
      // A browser the member never saved their profile in: no sports here, though the stored profile has a level.
      env.profileLoaded = false;
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("incomplete_profile");
      expect(result.current.profilePending).toBe(true);
      // The sheet may open meanwhile: it looks the level up itself.
      expect(result.current.canStartQuickPost).toBe(true);
      env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
      env.profileLoaded = true;
      rerender();
      expect(result.current.canPost).toBe(true);
      expect(result.current.profilePending).toBe(false);
    });

    it("a stored profile that answered and still lacks a level is a settled no", () => {
      const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("incomplete_profile");
      expect(result.current.profilePending).toBe(false);
    });

    // A read that failed, or one with no answer for too long, is an answer too: nothing more is coming, so the wait
    // ends and the no stands on what this browser holds. A read that is never "loaded" must not hold a tap for ever.
    it("a stored profile that could not be read ends the wait as well", () => {
      env.profileLoaded = false;
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.profilePending).toBe(true);
      env.profileFailed = true;
      rerender();
      expect(result.current.reason).toBe("incomplete_profile");
      expect(result.current.profilePending).toBe(false);
      // The sheet still opens: it looks the level up itself, and says so when that fails too.
      expect(result.current.canStartQuickPost).toBe(true);
      expect(quickPostStep(result.current)).toBe("sheet");
      // An answer that comes after all counts.
      env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
      env.profileLoaded = true;
      env.profileFailed = false;
      rerender();
      expect(result.current.canPost).toBe(true);
      expect(result.current.profilePending).toBe(false);
    });

    it("a copy that already holds a level is a yes at once, with nothing pending", () => {
      env.profile = { name: "Sam", sports: [{ level: { tier: "Rec League" } }] };
      env.profileLoaded = false;
      const { result } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.canPost).toBe(true);
      expect(result.current.profilePending).toBe(false);
    });

    // The usual order for a member whose stored name is blank. Before the stored profile answers, the copy's name is
    // a stand-in made from the sign-in details, which hold a name or at least the start of an email address, so the
    // name is not what is pending. The blank name shows only afterwards: the answer goes from "the sheet may open" to
    // "add your name". (Sign-in details that hold a blank name are the other order: that name waits like a level.)
    it("the usual order: a blank stored name shows only once the profile has answered", () => {
      env.profile = { name: "jane.doe83", sports: [] };
      env.profileLoaded = false;
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.missing).toEqual({ name: false, sportLevel: true });
      expect(result.current.profilePending).toBe(true);
      expect(result.current.canStartQuickPost).toBe(true);
      expect(quickPostStep(result.current)).toBe("sheet");
      env.profile = { name: " ", sports: [] };
      env.profileLoaded = true;
      rerender();
      expect(result.current.missing).toEqual({ name: true, sportLevel: true });
      expect(result.current.profilePending).toBe(false);
      expect(result.current.canStartQuickPost).toBe(false);
      expect(quickPostStep(result.current)).toBe("refuse");
    });

    it("no other no is ever pending: they do not rest on the profile", () => {
      env.profileLoaded = false;
      env.active = { kind: "team" };
      const { result, rerender } = renderHook(() => useAvailabilityGate(), { wrapper });
      expect(result.current.reason).toBe("wrong_profile");
      expect(result.current.profilePending).toBe(false);
      env.user = null;
      env.profile = null;
      rerender();
      expect(result.current.reason).toBe("signed_out");
      expect(result.current.profilePending).toBe(false);
    });
  });
});

/**
 * A tap on "post" as Home and Find players answer it. Find players has no rendered test of its own (see
 * quick-post-entry-source.test.ts), so what its two buttons do is tested here.
 */
describe("useQuickPostFlow", () => {
  type Answer = Parameters<typeof useQuickPostFlow>[0];
  const MAY: Answer = { checking: false, canStartQuickPost: true, profilePending: false };
  const REFUSED: Answer = { checking: false, canStartQuickPost: false, profilePending: false };
  const LOADING: Answer = { checking: true, canStartQuickPost: false, profilePending: false };
  // The player profile's own answer rests on a stored profile that has not answered yet.
  const PENDING: Answer = { checking: false, canStartQuickPost: false, profilePending: true };

  const flow = (gate: Answer) =>
    renderHook((g: Answer) => useQuickPostFlow(g), { initialProps: gate });
  /** The same on a page that may stop offering posting (Find players, in Parent Mode). */
  const flowOffered = (gate: Answer, offered = true) =>
    renderHook((p: { gate: Answer; offered: boolean }) => useQuickPostFlow(p.gate, p.offered), {
      initialProps: { gate, offered },
    });
  const showsOffered = (view: ReturnType<typeof flowOffered>) => ({
    sheet: view.result.current.sheetOpen,
    dialog: view.result.current.refusalOpen,
    waiting: view.result.current.waiting,
  });
  const shows = (view: ReturnType<typeof flow>) => ({
    sheet: view.result.current.sheetOpen,
    dialog: view.result.current.refusalOpen,
    waiting: view.result.current.waiting,
  });
  const tap = (view: ReturnType<typeof flow>) => act(() => view.result.current.start());
  const NOTHING = { sheet: false, dialog: false, waiting: false };

  it("nothing is open or waiting before a tap, whatever the answer", () => {
    for (const gate of [MAY, REFUSED, LOADING, PENDING]) {
      expect(shows(flow(gate))).toEqual(NOTHING);
      cleanup();
    }
  });

  it("may post: the tap opens the sheet at once", () => {
    const view = flow(MAY);
    tap(view);
    expect(shows(view)).toEqual({ ...NOTHING, sheet: true });
  });

  it("refused: the tap opens the dialog that says why", () => {
    const view = flow(REFUSED);
    tap(view);
    expect(shows(view)).toEqual({ ...NOTHING, dialog: true });
  });

  it.each([
    ["the check itself", LOADING],
    ["the stored profile", PENDING],
  ])("a tap before %s has answered waits, and shows that it does", (_what, gate) => {
    const view = flow(gate);
    tap(view);
    expect(shows(view)).toEqual({ ...NOTHING, waiting: true });
    // A second tap changes nothing: one answer is on its way.
    tap(view);
    expect(shows(view)).toEqual({ ...NOTHING, waiting: true });
  });

  it("a tap before the answer never shows the refusal, not even for one render", () => {
    // The dialog would be taken back a render later; a screen reader would have started to read it by then.
    const seen: boolean[] = [];
    const view = renderHook(
      (g: Answer) => {
        const state = useQuickPostFlow(g);
        seen.push(state.refusalOpen);
        return state;
      },
      { initialProps: LOADING },
    );
    tap(view);
    tap(view);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).not.toContain(true);
    // And the answer that follows is the one shown.
    view.rerender(MAY);
    expect(seen).not.toContain(true);
    expect(view.result.current.sheetOpen).toBe(true);
  });

  it("the tap that waited is answered when the check is: the sheet, or the dialog", () => {
    const yes = flow(LOADING);
    tap(yes);
    yes.rerender(MAY);
    expect(shows(yes)).toEqual({ ...NOTHING, sheet: true });
    cleanup();

    const no = flow(LOADING);
    tap(no);
    no.rerender(REFUSED);
    expect(shows(no)).toEqual({ ...NOTHING, dialog: true });
  });

  it("a tap that waited is answered once: what the check says later opens nothing more", () => {
    const view = flow(LOADING);
    tap(view);
    view.rerender(MAY);
    act(() => view.result.current.setSheetOpen(false));
    view.rerender(REFUSED);
    view.rerender(MAY);
    expect(shows(view)).toEqual(NOTHING);
  });

  it("without a tap, an answer that arrives opens nothing", () => {
    const view = flow(LOADING);
    view.rerender(MAY);
    view.rerender(REFUSED);
    expect(shows(view)).toEqual(NOTHING);
  });

  describe("on a page that stops offering posting (Find players, when Parent Mode starts)", () => {
    // A guardian acting as their team taps "Switch to my player profile". The switch shows at once, and for a
    // guardian the player profile is Parent Mode: the page draws neither the sheet nor the dialog any more.
    it("a switch that then fails opens nothing by itself when the team profile comes back", () => {
      const view = flowOffered(REFUSED);
      act(() => view.result.current.start());
      expect(showsOffered(view)).toEqual({ ...NOTHING, dialog: true });
      // The switch shows: the check passes for the player profile, and posting is no longer offered.
      view.rerender({ gate: MAY, offered: false });
      expect(showsOffered(view)).toEqual(NOTHING);
      // The save fails: the team profile is back, and with it the refusal.
      view.rerender({ gate: REFUSED, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
      // Nor does a check that passes later open a sheet that was never seen.
      view.rerender({ gate: MAY, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
    });

    it("the same when the check changes a moment before the page stops offering", () => {
      const view = flowOffered(REFUSED);
      act(() => view.result.current.start());
      view.rerender({ gate: MAY, offered: true });
      expect(showsOffered(view)).toEqual({ ...NOTHING, sheet: true });
      view.rerender({ gate: MAY, offered: false });
      expect(showsOffered(view)).toEqual(NOTHING);
      view.rerender({ gate: REFUSED, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
      view.rerender({ gate: MAY, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
    });

    it("a tap that was waiting for the check is forgotten too", () => {
      const view = flowOffered(LOADING);
      act(() => view.result.current.start());
      expect(showsOffered(view)).toEqual({ ...NOTHING, waiting: true });
      view.rerender({ gate: LOADING, offered: false });
      expect(showsOffered(view)).toEqual(NOTHING);
      view.rerender({ gate: MAY, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
    });

    it("while posting is not offered, a tap does nothing", () => {
      const view = flowOffered(MAY, false);
      act(() => view.result.current.start());
      expect(showsOffered(view)).toEqual(NOTHING);
      view.rerender({ gate: MAY, offered: true });
      expect(showsOffered(view)).toEqual(NOTHING);
      // Offered again, a tap is answered as always.
      act(() => view.result.current.start());
      expect(showsOffered(view)).toEqual({ ...NOTHING, sheet: true });
    });

    // What was open is put away a moment after the page stops offering. In the render before that, the page must
    // not be told that it is still open.
    it.each([
      ["the sheet", MAY, "sheetOpen"],
      ["the dialog", REFUSED, "refusalOpen"],
      ["the wait", LOADING, "waiting"],
    ] as const)(
      "%s is never reported in a render where posting is not offered",
      (_what, gate, field) => {
        const seen: Array<{ offered: boolean; open: boolean }> = [];
        const view = renderHook(
          (p: { gate: Answer; offered: boolean }) => {
            const state = useQuickPostFlow(p.gate, p.offered);
            seen.push({ offered: p.offered, open: state[field] });
            return state;
          },
          { initialProps: { gate, offered: true } },
        );
        act(() => view.result.current.start());
        // It was there, so a flow that never opened anything does not pass what follows.
        expect(view.result.current[field]).toBe(true);
        view.rerender({ gate, offered: false });
        view.rerender({ gate, offered: true });
        expect(seen.some((s) => !s.offered)).toBe(true);
        expect(seen.filter((s) => !s.offered).every((s) => !s.open)).toBe(true);
      },
    );
  });

  describe("a refusal that ends while its dialog is open (Switch to my player profile)", () => {
    it("gives way to the sheet at once: nothing waits for the switch to be saved", () => {
      const view = flow(REFUSED);
      tap(view);
      view.rerender(MAY);
      expect(shows(view)).toEqual({ ...NOTHING, sheet: true });
    });

    it("gives way to the wait while the player profile's own answer is on its way, then to that answer", () => {
      const toSheet = flow(REFUSED);
      tap(toSheet);
      toSheet.rerender(PENDING);
      expect(shows(toSheet)).toEqual({ ...NOTHING, waiting: true });
      toSheet.rerender(MAY);
      expect(shows(toSheet)).toEqual({ ...NOTHING, sheet: true });
      cleanup();

      // The player profile has no name: the dialog comes back, with that next step.
      const toDialog = flow(REFUSED);
      tap(toDialog);
      toDialog.rerender(PENDING);
      toDialog.rerender(REFUSED);
      expect(shows(toDialog)).toEqual({ ...NOTHING, dialog: true });
    });

    it("a refusal that only changes its reason keeps the dialog: it has the new next step to show", () => {
      // From "another profile" to "no name": both are refusals, and the page hands the dialog the reason.
      const view = flow(REFUSED);
      tap(view);
      view.rerender({ ...REFUSED });
      expect(shows(view)).toEqual({ ...NOTHING, dialog: true });
    });

    it("a dialog the member has closed is not followed: nothing opens by itself later", () => {
      const view = flow(REFUSED);
      tap(view);
      act(() => view.result.current.setRefusalOpen(false));
      view.rerender(MAY);
      expect(shows(view)).toEqual(NOTHING);
    });

    it("a sheet the member then closes stays closed when the switch ends, saved or not", () => {
      const view = flow(REFUSED);
      tap(view);
      view.rerender(MAY);
      act(() => view.result.current.setSheetOpen(false));
      // Saved: the answer stays. Not saved: the refusal is back. Neither opens anything.
      view.rerender({ ...MAY });
      expect(shows(view)).toEqual(NOTHING);
      view.rerender(REFUSED);
      expect(shows(view)).toEqual(NOTHING);
    });

    it("a switch that fails after the sheet has opened leaves the sheet: its Post says why it cannot post", () => {
      // The notice says that the switch failed (a toast). The sheet is not swapped for the dialog under the
      // member's hands; the next tap on "post" gets the dialog again.
      const view = flow(REFUSED);
      tap(view);
      view.rerender(MAY);
      view.rerender(REFUSED);
      expect(shows(view)).toEqual({ ...NOTHING, sheet: true });
      act(() => view.result.current.setSheetOpen(false));
      tap(view);
      expect(shows(view)).toEqual({ ...NOTHING, dialog: true });
    });
  });
});
