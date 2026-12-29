// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from "@tanstack/react-query";

/**
 * A switch of profile shows in the app before it is saved, and pages act on it at the tap: the "I'm available" sheet
 * opens for the player profile while the save is still on its way. Every read of the profiles that was begun before
 * the save is stored answers with the profile from before the switch. None of them may put it back: the sheet that
 * has just opened would refuse its post, although the switch is about to succeed.
 *
 * The hooks here are the real ones, with the freshness rules they have in the app (always read on mount, on focus,
 * on reconnect). Only the database is a stand-in: a read answers with what was stored when it BEGAN.
 */
const db = vi.hoisted(() => ({
  /** What the stored row says. */
  active: "p-team",
  /** While true, a read of the profiles is held until released. */
  hold: false,
  /** The held reads, in the order they began. */
  held: [] as Array<() => void>,
  /** How many reads of the profiles have begun. */
  reads: 0,
  /** Ends the pending save: with nothing to store it, or with an error to refuse it. */
  finishSave: null as null | ((error?: { message: string }) => void),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, loading: false }) }));
vi.mock("@/integrations/supabase/client", () => {
  const rows = (table: string, cols: string): unknown[] => {
    if (table === "account_profiles") {
      return [
        { id: "p-player", kind: "player", ref_id: null, created_at: "2026-01-01" },
        { id: "p-team", kind: "team", ref_id: "team-1", created_at: "2026-02-01" },
      ];
    }
    if (table === "teams") {
      return cols === "id, kind"
        ? [{ id: "team-1", kind: "team" }]
        : [
            {
              id: "team-1",
              name: "Buford Ballers",
              handle: "ballers",
              avatar: "",
              avatar_url: null,
            },
          ];
    }
    return [];
  };
  const from = (table: string) => ({
    select: (cols: string) => {
      const chain: Record<string, unknown> = {};
      for (const method of ["eq", "in", "order"]) chain[method] = () => chain;
      chain.then = (resolve: (r: { data: unknown; error: null }) => unknown) =>
        resolve({ data: rows(table, cols), error: null });
      // The account's own row: the one read that says which profile is active.
      chain.maybeSingle = () => {
        db.reads += 1;
        const answer = {
          data: {
            display_name: "Sam",
            username: "sam",
            avatar_url: null,
            avatar_initials: "S",
            active_profile_id: db.active,
            default_profile_id: null,
            account_type: db.active === "p-team" ? "team" : "player",
          },
          error: null,
        };
        if (!db.hold) return Promise.resolve(answer);
        return new Promise((resolve) => db.held.push(() => resolve(answer)));
      };
      return chain;
    },
    update: (patch: { active_profile_id?: string }) => ({
      eq: () =>
        new Promise((resolve) => {
          db.finishSave = (error) => {
            if (!error && patch.active_profile_id) db.active = patch.active_profile_id;
            resolve({ error: error ?? null });
          };
        }),
    }),
  });
  return {
    supabase: { from, auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } },
  };
});

import { useMyProfiles, useSwitchProfile } from "@/lib/account-profiles";

/** Any part of the app that follows the active profile: the posting check, the sheet, a notice. */
function Reader({ id }: { id: string }) {
  const { active } = useMyProfiles();
  return <p data-testid={id}>{active?.kind ?? "none"}</p>;
}

function Switcher() {
  const { profiles } = useMyProfiles();
  const switchProfile = useSwitchProfile();
  const player = profiles.find((p) => p.kind === "player");
  return (
    <button type="button" onClick={() => player && switchProfile.mutate(player)}>
      Switch to my player profile
    </button>
  );
}

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (readers: string[]) => (
    <QueryClientProvider client={qc}>
      <Switcher />
      {readers.map((id) => (
        <Reader key={id} id={id} />
      ))}
    </QueryClientProvider>
  );
  const view = render(tree(["first"]));
  return { showing: (readers: string[]) => view.rerender(tree(readers)) };
}

const says = (id: string) => screen.getByTestId(id).textContent;
const tapSwitch = () =>
  fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
/**
 * Lets whatever has been set off reach the screen: the query client tells its readers on a timer of its own, a
 * moment after the data changed. Used before every check that something did NOT change.
 */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
const release = async (which: number) => {
  await act(async () => db.held[which]());
  await settle();
};

beforeEach(() => {
  db.active = "p-team";
  db.hold = false;
  db.held = [];
  db.reads = 0;
  db.finishSave = null;
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

describe("a switch of profile, between the tap and the end of its save", () => {
  it("a read that was already on its way at the tap does not put the old profile back", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    // A second reader joins (the refusal dialog's notice, say) and reads as every mount does. Its read is still out
    // when the member taps the switch.
    db.hold = true;
    view.showing(["first", "second"]);
    await waitFor(() => expect(db.held).toHaveLength(1));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    // That read answers now, with what was stored when it began: the team.
    await release(0);
    expect(says("first")).toBe("player");
    expect(says("second")).toBe("player");
    // The save is stored, and its own read says the same.
    db.hold = false;
    await waitFor(() => expect(db.finishSave).toBeTruthy());
    await act(async () => db.finishSave!());
    await settle();
    expect(says("first")).toBe("player");
    expect(says("second")).toBe("player");
  });

  it("a reader that joins after the tap begins no read until the switch has ended", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    db.hold = true;
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    const before = db.reads;
    // Home puts the "I'm available" sheet on the page at this moment, and the sheet follows the active profile too.
    view.showing(["first", "sheet"]);
    await settle();
    expect(db.reads).toBe(before);
    expect(says("sheet")).toBe("player");
    expect(says("first")).toBe("player");
    // The save ends with a read of its own, for every reader.
    db.hold = false;
    await waitFor(() => expect(db.finishSave).toBeTruthy());
    await act(async () => db.finishSave!());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("sheet")).toBe("player");
  });

  it("coming back to the window, or back online, begins no read while the switch is on its way", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    db.hold = true;
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    const before = db.reads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await settle();
    expect(db.reads).toBe(before);
    expect(says("first")).toBe("player");
  });

  it("once the switch is saved, a reader that joins reads again as always", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.finishSave).toBeTruthy());
    await act(async () => db.finishSave!());
    await settle();
    expect(says("first")).toBe("player");
    const before = db.reads;
    view.showing(["first", "later"]);
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    // And the window coming back reads again too.
    const beforeFocus = db.reads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(db.reads).toBeGreaterThan(beforeFocus));
  });

  it("a switch that fails: the old profile is back, and the list is read again", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    await waitFor(() => expect(db.finishSave).toBeTruthy());
    const before = db.reads;
    await act(async () => db.finishSave!({ message: "connection reset by peer" }));
    await waitFor(() => expect(says("first")).toBe("team"));
    // The reads that were cancelled or held back meanwhile are owed: the list shown is from before the tap.
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
  });

  it("a save that was stored although its answer was lost: the read that follows shows the truth", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.finishSave).toBeTruthy());
    // Stored on the server; the answer never arrives.
    db.active = "p-player";
    db.hold = true;
    await act(async () => db.finishSave!({ message: "Failed to fetch" }));
    // Told that it failed, the app goes back to the team, and asks.
    await waitFor(() => expect(says("first")).toBe("team"));
    await waitFor(() => expect(db.held).toHaveLength(1));
    await release(0);
    expect(says("first")).toBe("player");
  });
});
