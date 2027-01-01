// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
  useQuery,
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
  /** The same for every save, in the order they were sent: two switches can be on their way at once. */
  saves: [] as Array<(error?: { message: string }) => void>,
  /** The stored default profile. */
  defaultId: null as string | null,
  /** How often anything else the app has loaded was read. */
  others: 0,
  /** Who is signed in. */
  user: "me",
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: db.user }, loading: false }),
}));
vi.mock("@/integrations/supabase/client", () => {
  const rows = (table: string, cols: string): unknown[] => {
    if (table === "account_profiles") {
      return [
        { id: "p-player", kind: "player", ref_id: null, created_at: "2026-01-01" },
        { id: "p-team", kind: "team", ref_id: "team-1", created_at: "2026-02-01" },
        { id: "p-coach", kind: "trainer", ref_id: "team-2", created_at: "2026-03-01" },
      ];
    }
    if (table === "teams") {
      return cols === "id, kind"
        ? [
            { id: "team-1", kind: "team" },
            { id: "team-2", kind: "coach" },
          ]
        : [
            {
              id: "team-1",
              name: "Buford Ballers",
              handle: "ballers",
              avatar: "",
              avatar_url: null,
            },
            { id: "team-2", name: "Coach Sam", handle: "coachsam", avatar: "", avatar_url: null },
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
            default_profile_id: db.defaultId,
            account_type:
              db.active === "p-team" ? "team" : db.active === "p-coach" ? "trainer" : "player",
          },
          error: null,
        };
        if (!db.hold) return Promise.resolve(answer);
        return new Promise((resolve) => db.held.push(() => resolve(answer)));
      };
      return chain;
    },
    update: (patch: { active_profile_id?: string; default_profile_id?: string | null }) => ({
      eq: () =>
        new Promise((resolve) => {
          db.finishSave = (error) => {
            if (!error && patch.active_profile_id) db.active = patch.active_profile_id;
            if (!error && patch.default_profile_id !== undefined) {
              db.defaultId = patch.default_profile_id;
            }
            resolve({ error: error ?? null });
          };
          db.saves.push(db.finishSave);
        }),
    }),
  });
  return {
    supabase: { from, auth: { getUser: async () => ({ data: { user: { id: db.user } } }) } },
  };
});

import {
  useMyProfiles,
  useSetDefaultProfile,
  useSwitchProfile,
  type AccountProfile,
} from "@/lib/account-profiles";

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

/** Another place with a switch of its own, as the profile menu is beside a notice's button. */
function ProfileMenu() {
  const { profiles } = useMyProfiles();
  const switchProfile = useSwitchProfile();
  return (
    <>
      {profiles.map((p) => (
        <button key={p.id} type="button" onClick={() => switchProfile.mutate(p)}>
          Use my {p.kind} profile
        </button>
      ))}
    </>
  );
}

/** The star beside a profile in the menu, and what the list says the default is. */
function DefaultProfile() {
  const { profiles, defaultId } = useMyProfiles();
  const setDefault = useSetDefaultProfile();
  const team = profiles.find((p) => p.kind === "team");
  return (
    <>
      <button type="button" onClick={() => team && setDefault.mutate(team)}>
        Start in my team profile
      </button>
      <p data-testid="default">{defaultId ?? "none"}</p>
    </>
  );
}

/** Anything else the app has loaded. A switch that is stored has all of it read again. */
function SomethingElse() {
  useQuery({
    queryKey: ["something-else"],
    queryFn: async () => (db.others += 1),
  });
  return null;
}

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (readers: string[]) => (
    <QueryClientProvider client={qc}>
      <Switcher />
      <ProfileMenu />
      <DefaultProfile />
      <SomethingElse />
      {readers.map((id) => (
        <Reader key={id} id={id} />
      ))}
    </QueryClientProvider>
  );
  const view = render(tree(["first"]));
  return { qc, showing: (readers: string[]) => view.rerender(tree(readers)) };
}

const says = (id: string) => screen.getByTestId(id).textContent;
const tapSwitch = () =>
  fireEvent.click(screen.getByRole("button", { name: "Switch to my player profile" }));
const tapMenu = (kind: "player" | "team" | "trainer") =>
  fireEvent.click(screen.getByRole("button", { name: `Use my ${kind} profile` }));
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
  db.saves = [];
  db.defaultId = null;
  db.others = 0;
  db.user = "me";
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

describe("a second switch tapped before the first one is saved", () => {
  /** The team's account taps the player profile, then the trainer profile in the menu, with both saves out. */
  const tapTwo = async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
  };

  it("the first one refused does not put its old profile back, and reads nothing", async () => {
    await tapTwo();
    const before = db.reads;
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await settle();
    // Not the team from before the first tap: the trainer profile is what the member chose last.
    expect(says("first")).toBe("trainer");
    expect(db.reads).toBe(before);
    // The second one ends with the read, as a switch on its own does.
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("trainer");
  });

  it("the first one stored does not read its own profile over the second", async () => {
    await tapTwo();
    const before = db.reads;
    await act(async () => db.saves[0]());
    await settle();
    // A read begun now would answer with the player profile, which is what is stored.
    expect(db.reads).toBe(before);
    expect(says("first")).toBe("trainer");
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("trainer");
  });

  it("a second switch tapped while the first one's own read is out: that switch reads nothing more", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // Stored, and its read of the list is on its way.
    db.hold = true;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.held).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
    await settle();
    // The first switch would have gone on to read everything, the profiles among it.
    expect(db.held).toHaveLength(1);
    await release(0);
    expect(says("first")).toBe("trainer");
    db.hold = false;
    await act(async () => db.saves[1]());
    await settle();
    expect(says("first")).toBe("trainer");
  });

  it("the first one refused after the second was saved does not roll back over it", async () => {
    await tapTwo();
    const atTheTaps = db.reads;
    await act(async () => db.saves[1]());
    // The second one does not wait for the first: it is saved, so it reads, and every page follows the new profile.
    await waitFor(() => expect(db.reads).toBeGreaterThan(atTheTaps));
    await settle();
    expect(says("first")).toBe("trainer");
    // The list is read again all the same, and until that read answers the trainer profile stays.
    db.hold = true;
    const before = db.reads;
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("trainer");
    await release(0);
    expect(says("first")).toBe("trainer");
  });

  it("the second one refused while the first is still being saved: the first one's profile shows, and nothing is read", async () => {
    await tapTwo();
    const before = db.reads;
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(says("first")).toBe("player"));
    await settle();
    // A read begun now would answer with the team, from before the first switch, on top of its player profile.
    expect(db.reads).toBe(before);
    expect(says("first")).toBe("player");
    // The first one, saved, reads for both.
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
  });

  it("the first one stored after the second: the list is read again, and shows what is stored", async () => {
    await tapTwo();
    await act(async () => db.saves[1]());
    await settle();
    expect(says("first")).toBe("trainer");
    // The first save reaches the database last, so the player profile is what the account now holds.
    const before = db.reads;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
  });

  it("both refused, one after the other: the profile from before both is back, before any read has answered", async () => {
    await tapTwo();
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await settle();
    expect(says("first")).toBe("trainer");
    db.hold = true;
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.held).toHaveLength(1));
    // Not the player profile, which the list showed at the second tap: its switch was refused a moment ago.
    expect(says("first")).toBe("team");
    await release(0);
    expect(says("first")).toBe("team");
  });

  // Two answers can arrive together. Each of them then finds the other one answered, not still on its way.
  it("both refused in the same moment: the list is read again, and shows what is stored", async () => {
    await tapTwo();
    const before = db.reads;
    await act(async () => {
      db.saves[0]({ message: "connection reset by peer" });
      db.saves[1]({ message: "connection reset by peer" });
    });
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("team");
  });

  it("the first stored and the second refused in the same moment: the list is read again", async () => {
    await tapTwo();
    const before = db.reads;
    await act(async () => {
      db.saves[0]();
      db.saves[1]({ message: "connection reset by peer" });
    });
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
  });
});

describe("a switch still on its way when its member signed out", () => {
  /** Signing out takes every screen down and empties what was loaded. A save already sent is left to answer. */
  const signOut = (qc: QueryClient) => {
    cleanup();
    const queries = qc.getQueryCache();
    for (const query of queries.getAll()) {
      query.reset();
      queries.remove(query);
    }
  };
  /** What the next member has loaded: something that is not the profiles. */
  const nextMember = async (qc: QueryClient) => {
    const before = db.others;
    render(
      <QueryClientProvider client={qc}>
        <SomethingElse />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(db.others).toBeGreaterThan(before));
    await settle();
    return db.others;
  };

  it("stored after the next member arrived: nothing of theirs is read for it", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    signOut(view.qc);
    const loaded = await nextMember(view.qc);
    await act(async () => db.saves[0]());
    await settle();
    expect(db.others).toBe(loaded);
  });

  it("refused after the next member arrived, with a read of everything owed: that debt is not theirs", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(2));
    // The first is stored and leaves its reads to the second, which is still out at the sign-out.
    await act(async () => db.saves[0]());
    await settle();
    signOut(view.qc);
    const loaded = await nextMember(view.qc);
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await settle();
    expect(db.others).toBe(loaded);
  });
});

describe("a switch still on its way when its member signed out, and the next member's own reads", () => {
  it("holds none of them back: coming back to the window reads their profiles as always", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // Signed out, with that save still on its way: every screen goes, and what was loaded with it.
    cleanup();
    const queries = view.qc.getQueryCache();
    for (const query of queries.getAll()) {
      query.reset();
      queries.remove(query);
    }
    db.user = "next";
    const next = (readers: string[]) => (
      <QueryClientProvider client={view.qc}>
        {readers.map((id) => (
          <Reader key={id} id={id} />
        ))}
      </QueryClientProvider>
    );
    const theirs = render(next(["theirs"]));
    await waitFor(() => expect(says("theirs")).toBe("team"));
    await settle();
    // They changed profile on their phone meanwhile, and come back to this window.
    db.active = "p-coach";
    const before = db.reads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await waitFor(() => expect(says("theirs")).toBe("trainer"));
    // A screen that opens now reads as every mount does.
    const mounted = db.reads;
    theirs.rerender(next(["theirs", "opened"]));
    await waitFor(() => expect(db.reads).toBeGreaterThan(mounted));
    await settle();
    // The first member's save answers at last, refused: nothing of the next member's changes for it.
    const ended = db.reads;
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await settle();
    expect(db.reads).toBe(ended);
    expect(says("theirs")).toBe("trainer");
  });

  it("their own switch still holds their reads back, as any member's does", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    cleanup();
    const queries = view.qc.getQueryCache();
    for (const query of queries.getAll()) {
      query.reset();
      queries.remove(query);
    }
    db.user = "next";
    db.active = "p-team";
    render(
      <QueryClientProvider client={view.qc}>
        <ProfileMenu />
        <Reader id="theirs" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(says("theirs")).toBe("team"));
    tapMenu("trainer");
    await waitFor(() => expect(says("theirs")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
    const before = db.reads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(db.reads).toBe(before);
    expect(says("theirs")).toBe("trainer");
    // Their save is stored, and reads.
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("theirs")).toBe("trainer");
  });
});

describe("what one member's row of switches still owes", () => {
  it("is not the next member's to pay: their switch on its own, refused, reads the profiles only", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // The second switch waits for a connection. The first is stored, and leaves its reads to it.
    act(() => onlineManager.setOnline(false));
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await act(async () => db.saves[0]());
    await settle();
    // Signed out: a save that was never sent is dropped, so that row never ends.
    cleanup();
    view.qc.clear();
    act(() => onlineManager.setOnline(true));

    db.user = "next";
    db.active = "p-team";
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    await settle();
    const others = db.others;
    const reads = db.reads;
    const sent = db.saves.length;
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(sent + 1));
    await act(async () => db.saves[sent]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.reads).toBeGreaterThan(reads));
    await settle();
    expect(says("first")).toBe("team");
    expect(db.others).toBe(others);
  });
});

describe("a switch that was dropped with the member who made it", () => {
  it("is not waited for: a later switch that fails still reads the list again", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    // No connection: the switch shows, and its save waits. Signing out drops a save that was never sent
    // (dropLoadedQueries), so this one never answers.
    act(() => onlineManager.setOnline(false));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    const saves = view.qc.getMutationCache();
    act(() => {
      for (const save of saves.getAll()) saves.remove(save);
    });
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(says("first")).toBe("team"));
    // A switch made later is refused. Nothing else is on its way, so it reads the list as a switch on its own does.
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(1));
    const before = db.reads;
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await waitFor(() => expect(says("first")).toBe("team"));
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
  });
});

describe("three switches, the later ones refused while the first is still being saved", () => {
  const REFUSED = { message: "connection reset by peer" };
  /** The team's account taps its player profile, then the trainer, then the team again: three saves out. */
  const tapThree = async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(2));
    tapMenu("team");
    await waitFor(() => expect(db.saves).toHaveLength(3));
    await waitFor(() => expect(says("first")).toBe("team"));
  };

  it("the second refused, then the third: the app shows the first one's profile, not the refused second", async () => {
    await tapThree();
    const before = db.reads;
    await act(async () => db.saves[1](REFUSED));
    await settle();
    expect(says("first")).toBe("team");
    await act(async () => db.saves[2](REFUSED));
    await waitFor(() => expect(says("first")).toBe("player"));
    await settle();
    // The list from the third tap showed the trainer, whose save had been refused by then.
    expect(says("first")).toBe("player");
    expect(db.reads).toBe(before);
    // The first one ends the row, and reads.
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
  });

  it("the third refused, then the second: the second one's profile while it is out, then the first one's", async () => {
    await tapThree();
    const before = db.reads;
    await act(async () => db.saves[2](REFUSED));
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await act(async () => db.saves[1](REFUSED));
    await waitFor(() => expect(says("first")).toBe("player"));
    await settle();
    expect(says("first")).toBe("player");
    expect(db.reads).toBe(before);
    // The first one refused as well: nothing was stored. The team is back before the read has said so.
    db.hold = true;
    await act(async () => db.saves[0](REFUSED));
    await waitFor(() => expect(db.held).toHaveLength(1));
    expect(says("first")).toBe("team");
    await release(0);
    expect(says("first")).toBe("team");
  });

  it("the first refused, then the third: the second one's profile, and after its refusal the one from before them all", async () => {
    await tapThree();
    const before = db.reads;
    await act(async () => db.saves[0](REFUSED));
    await settle();
    expect(says("first")).toBe("team");
    await act(async () => db.saves[2](REFUSED));
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await settle();
    expect(db.reads).toBe(before);
    // The second one's tap came after the first one's, and its list showed the player profile, refused since.
    db.hold = true;
    await act(async () => db.saves[1](REFUSED));
    await waitFor(() => expect(db.held).toHaveLength(1));
    expect(says("first")).toBe("team");
    await release(0);
    expect(says("first")).toBe("team");
  });

  it("the second stored, then the third refused: the stored second one's profile shows, not the first one's", async () => {
    await tapThree();
    const before = db.reads;
    await act(async () => db.saves[1]());
    await settle();
    // Stored, and it left the reading to the third.
    expect(db.reads).toBe(before);
    await act(async () => db.saves[2](REFUSED));
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await settle();
    expect(says("first")).toBe("trainer");
    expect(db.reads).toBe(before);
    // The first one ends the row, and its read says what is stored.
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
  });

  it("a later one that was stored meanwhile is left alone by an earlier refusal", async () => {
    await tapThree();
    // The third is stored while the two before it are out: it leaves the reading to nobody, and shows the team.
    await act(async () => db.saves[2]());
    await settle();
    expect(says("first")).toBe("team");
    const before = db.reads;
    // The second is refused. The list shows the stored third, not this refused one, and stays as it is.
    await act(async () => db.saves[1](REFUSED));
    await settle();
    expect(says("first")).toBe("team");
    expect(db.reads).toBe(before);
  });
});

describe("what a row of switches still owes when it ends", () => {
  it("a stored switch that left its reads to a later one, which is then refused: everything is read all the same", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(2));
    const others = db.others;
    await act(async () => db.saves[0]());
    await settle();
    // Stored, and nothing read for it yet: the trainer's switch is still out.
    expect(db.others).toBe(others);
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.others).toBeGreaterThan(others));
    await settle();
    expect(says("first")).toBe("player");

    // That was paid once. A switch on its own that fails reads the profiles, and nothing else.
    const after = db.others;
    const reads = db.reads;
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(3));
    await act(async () => db.saves[2]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.reads).toBeGreaterThan(reads));
    await settle();
    expect(db.others).toBe(after);
  });
});

describe("what a row of switches still owes when it ends, in its other turns", () => {
  it("a stored switch whose own reading was cut short by a later tap: that one, refused, reads everything", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // Stored, and its read of the list is on its way when the trainer profile is tapped.
    db.hold = true;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.held).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(2));
    await settle();
    db.hold = false;
    const others = db.others;
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.others).toBeGreaterThan(others));
    await settle();
    expect(says("first")).toBe("player");
  });

  it("a stored switch that ends the row has paid it: a later one on its own, refused, reads the profiles only", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapMenu("trainer");
    await waitFor(() => expect(db.saves).toHaveLength(2));
    await act(async () => db.saves[0]());
    await settle();
    const others = db.others;
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.others).toBeGreaterThan(others));
    await settle();
    expect(says("first")).toBe("trainer");

    const after = db.others;
    const reads = db.reads;
    tapMenu("team");
    await waitFor(() => expect(db.saves).toHaveLength(3));
    await act(async () => db.saves[2]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.reads).toBeGreaterThan(reads));
    await settle();
    expect(db.others).toBe(after);
    expect(says("first")).toBe("trainer");
  });
});

describe("the default profile saved while a switch is on its way", () => {
  const tapStar = () =>
    fireEvent.click(screen.getByRole("button", { name: "Start in my team profile" }));

  it("begins no read, tells the list of the new default, and leaves the switch's profile showing", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
    const before = db.reads;
    // The star is stored first. A read begun now would answer with the team, from before the switch.
    await act(async () => db.saves[0]());
    await waitFor(() => expect(says("default")).toBe("p-team"));
    await settle();
    expect(db.reads).toBe(before);
    expect(says("first")).toBe("player");
    // The switch reads when it ends, and the stored default is there.
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("player");
    expect(says("default")).toBe("p-team");
  });

  it("a switch refused afterwards goes back to its profile only: the new default stays", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    tapSwitch();
    await waitFor(() => expect(db.saves).toHaveLength(2));
    await act(async () => db.saves[0]());
    await waitFor(() => expect(says("default")).toBe("p-team"));
    // The read that follows the refusal is held: what shows meanwhile is the list as the app has it.
    db.hold = true;
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.held).toHaveLength(1));
    expect(says("first")).toBe("team");
    expect(says("default")).toBe("p-team");
    await release(0);
    expect(says("default")).toBe("p-team");
  });

  it("with no switch on its way, it reads the list as before", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    const before = db.reads;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await waitFor(() => expect(says("default")).toBe("p-team"));
  });

  // Only a switch holds reads back: the star's own save, still on its way, is no switch.
  it("its own save holds no read of the profiles back", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    await settle();
    const before = db.reads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await act(async () => db.saves[0]());
    await waitFor(() => expect(says("default")).toBe("p-team"));
  });

  // The page can stay up while the account changes under it. The save is the first member's: it is not the next
  // member's default, and their list is neither told of it nor read for it.
  it("answered once another member is signed in on the same page, it tells their list nothing", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // Everything that was loaded goes with the first member, and the same screens read the next member's.
    const queries = view.qc.getQueryCache();
    for (const query of queries.getAll()) {
      query.reset();
      queries.remove(query);
    }
    db.user = "next";
    db.defaultId = "p-player";
    view.showing(["first"]);
    await waitFor(() => expect(says("default")).toBe("p-player"));
    await settle();
    // Reads are held from here on, so what shows is the list as the app has it.
    db.hold = true;
    const before = db.reads;
    await act(async () => db.saves[0]());
    await settle();
    expect(says("default")).toBe("p-player");
    expect(db.reads).toBe(before);
  });

  // The other order: the star is stored first, and a profile is tapped while the read after it is still out.
  it("stored, and its own read cut short by a switch tapped then: the new default shows all the same", async () => {
    show();
    await waitFor(() => expect(says("first")).toBe("team"));
    tapStar();
    await waitFor(() => expect(db.saves).toHaveLength(1));
    db.hold = true;
    const before = db.reads;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(db.reads).toBe(before + 1));
    // Known at once: the save said so, whatever becomes of the read.
    await waitFor(() => expect(says("default")).toBe("p-team"));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
    await settle();
    // The switch cancelled that read. No other may begin until the switch has ended, so the list is all there is.
    expect(db.reads).toBe(before + 1);
    expect(says("default")).toBe("p-team");
    // The cancelled read answers late, with the profile from before the switch: it changes nothing.
    await release(0);
    expect(says("first")).toBe("player");
    expect(says("default")).toBe("p-team");
    db.hold = false;
    await act(async () => db.saves[1]());
    await waitFor(() => expect(db.reads).toBeGreaterThan(before + 1));
    await settle();
    expect(says("first")).toBe("player");
    expect(says("default")).toBe("p-team");
  });

  it("a default taken off again is told the same way", async () => {
    db.defaultId = "p-team";
    function ClearDefault() {
      const setDefault = useSetDefaultProfile();
      return (
        <button type="button" onClick={() => setDefault.mutate(null)}>
          Start where I left off
        </button>
      );
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Switcher />
        <DefaultProfile />
        <ClearDefault />
        <Reader id="first" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(says("default")).toBe("p-team"));
    fireEvent.click(screen.getByRole("button", { name: "Start where I left off" }));
    await waitFor(() => expect(db.saves).toHaveLength(1));
    db.hold = true;
    await act(async () => db.saves[0]());
    await waitFor(() => expect(says("default")).toBe("none"));
    tapSwitch();
    await waitFor(() => expect(says("first")).toBe("player"));
    await settle();
    expect(says("default")).toBe("none");
  });
});

describe("a switch of another account that is still on its way", () => {
  it("is none of this account's: a refused switch goes back to its own list, and reads it", async () => {
    const view = show();
    await waitFor(() => expect(says("first")).toBe("team"));
    // The member before this one signed out with a switch on its way. The client keeps it until it answers.
    view.qc.getMutationCache().build(
      view.qc,
      { mutationKey: ["switch-active-profile"], mutationFn: () => new Promise(() => {}) },
      {
        context: { key: ["my-account-profiles", "someone-else"], turn: 0, back: null },
        data: undefined,
        error: null,
        failureCount: 0,
        failureReason: null,
        isPaused: false,
        status: "pending",
        variables: { id: "x-gym", kind: "gym" },
        submittedAt: 0,
      },
    );
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(1));
    const before = db.reads;
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.reads).toBeGreaterThan(before));
    await settle();
    expect(says("first")).toBe("team");
  });
});

describe("a switch tapped where there was no list to show it in", () => {
  /** A switch from a screen that has not read the profiles: nothing can be shown for it. */
  function BlindSwitch() {
    const switchProfile = useSwitchProfile();
    return (
      <button
        type="button"
        onClick={() => switchProfile.mutate({ id: "p-player", kind: "player" } as AccountProfile)}
      >
        Switch before the list is there
      </button>
    );
  }

  it("is never gone back to, and takes nothing from the switch that follows it", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (withList: boolean) => (
      <QueryClientProvider client={qc}>
        <BlindSwitch />
        {withList ? (
          <>
            <ProfileMenu />
            <Reader id="first" />
          </>
        ) : null}
      </QueryClientProvider>
    );
    const view = render(tree(false));
    fireEvent.click(screen.getByRole("button", { name: "Switch before the list is there" }));
    await waitFor(() => expect(db.saves).toHaveLength(1));
    // The list arrives: a first read is never held back. It shows what is stored, the team.
    view.rerender(tree(true));
    await waitFor(() => expect(says("first")).toBe("team"));
    tapMenu("trainer");
    await waitFor(() => expect(says("first")).toBe("trainer"));
    await waitFor(() => expect(db.saves).toHaveLength(2));
    // The first is refused. It showed nothing, so there is nothing of it to hand on.
    await act(async () => db.saves[0]({ message: "connection reset by peer" }));
    await settle();
    expect(says("first")).toBe("trainer");
    // The second is refused too: back to what it found, at once, before the read that follows has answered.
    db.hold = true;
    await act(async () => db.saves[1]({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.held).toHaveLength(1));
    expect(says("first")).toBe("team");
    await release(0);
    expect(says("first")).toBe("team");
  });
});
