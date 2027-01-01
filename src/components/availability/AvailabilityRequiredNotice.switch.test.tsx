// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";

/**
 * "Switch to my player profile", from the tap to the end of the save.
 *
 * The switch is written into the app's memory before it is saved (useSwitchProfile), so the posting check answers for
 * the player profile at the tap. The save ends seconds later, once everything has been read again.
 *
 * - A page that shows the notice only while posting is refused (My availability) takes it away at the tap. How the
 *   switch ended must still be said: a notice that vanished with no word, or came back after a failed save with no
 *   error, would leave the member guessing.
 * - A page that keeps the notice (a dialog) must not show, while the save is on its way, the step the player profile
 *   needs next, or nothing at all: the notice keeps what it said, with the wait on its button.
 * - The page is told at the tap (`onSwitching`), and never again when the save ends: by then the member has moved on.
 *
 * The switch here is the real one (the real mutation, a real query client); only the database is a stand-in.
 */
const db = vi.hoisted(() => ({
  /** Settles the pending save: call with nothing to store it, or with an error to refuse it. */
  finish: null as null | ((error?: { message: string }) => void),
  updates: [] as unknown[],
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.mock("sonner", () => ({ toast: { success: db.toastSuccess, error: db.toastError } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, loading: false }) }));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({ next: "/availability" }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: "me" } } }) },
    from: (table: string) => {
      if (table !== "profiles") throw new Error(`unexpected table ${table}`);
      return {
        update: (patch: unknown) => ({
          eq: () =>
            new Promise((resolve) => {
              db.updates.push(patch);
              db.finish = (error) => resolve({ error: error ?? null });
            }),
        }),
      };
    },
  },
}));

import { myProfilesKey, type AccountProfile } from "@/lib/account-profiles";
import { AvailabilityRequiredNotice } from "./AvailabilityRequiredNotice";

const PLAYER = { id: "p-player", kind: "player", name: "Sam" } as AccountProfile;
const TEAM = { id: "p-team", kind: "team", name: "Buford Ballers" } as AccountProfile;
const asTeam = { profiles: [PLAYER, TEAM], active: TEAM, activeId: TEAM.id };
const asPlayer = { profiles: [PLAYER, TEAM], active: PLAYER, activeId: PLAYER.id };

/** What the server holds: read again by every refetch. */
let stored = asTeam;

/** My availability in small: the notice while another profile is active, the button once the player profile is. */
function Page({ onSwitching }: { onSwitching: () => void }) {
  const { data } = useQuery({
    queryKey: myProfilesKey("me"),
    queryFn: async () => stored,
    staleTime: Infinity,
  });
  if (!data) return null;
  return data.active.kind === "player" ? (
    <button type="button">I'm available</button>
  ) : (
    <AvailabilityRequiredNotice reason="wrong_profile" onSwitching={onSwitching} />
  );
}

/**
 * A dialog in small: the notice stays whatever the check says, and is given the reason as the check has it now.
 * `after` is what the check says once the player profile is the active one.
 */
function Dialog({
  after,
}: {
  after: { reason: null | "incomplete_profile"; missing?: { name: boolean; sportLevel: boolean } };
}) {
  const { data } = useQuery({
    queryKey: myProfilesKey("me"),
    queryFn: async () => stored,
    staleTime: Infinity,
  });
  if (!data) return null;
  const switched = data.active.kind === "player";
  return (
    <div role="dialog" aria-label="Post your availability">
      <AvailabilityRequiredNotice
        reason={switched ? after.reason : "wrong_profile"}
        missing={switched ? after.missing : undefined}
      />
      <p data-testid="check">{switched ? String(after.reason) : "wrong_profile"}</p>
    </div>
  );
}

function withClient(children: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(myProfilesKey("me"), asTeam);
  render(<QueryClientProvider client={qc}>{children}</QueryClientProvider>);
}

function show() {
  const onSwitching = vi.fn();
  withClient(<Page onSwitching={onSwitching} />);
  return { onSwitching };
}

const switchButton = () => screen.queryByRole("button", { name: /Switch to my player profile/ });

const tapSwitch = async () => {
  fireEvent.click(switchButton()!);
  // The switch shows before it is saved, and the notice is gone with it.
  await waitFor(() => expect(switchButton()).toBeNull());
  expect(screen.getByRole("button", { name: "I'm available" })).toBeTruthy();
  await waitFor(() => expect(db.finish).toBeTruthy());
};

beforeEach(() => {
  stored = asTeam;
  db.finish = null;
  db.updates = [];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AvailabilityRequiredNotice: a switch that outlives the notice", () => {
  it("the page is told at the tap, once, and not again when the save ends", async () => {
    const { onSwitching } = show();
    fireEvent.click(switchButton()!);
    // At the tap itself, before anything has been saved or has changed on the page.
    expect(onSwitching).toHaveBeenCalledTimes(1);
    expect(db.updates).toEqual([]);
    await waitFor(() => expect(db.finish).toBeTruthy());
    stored = asPlayer;
    await act(async () => db.finish!());
    await waitFor(() => expect(db.toastSuccess).toHaveBeenCalled());
    expect(onSwitching).toHaveBeenCalledTimes(1);
  });

  it("saved: the member is told, though the notice is gone", async () => {
    show();
    await tapSwitch();
    expect(db.updates).toEqual([{ active_profile_id: "p-player", account_type: "player" }]);
    expect(db.toastSuccess).not.toHaveBeenCalled();

    stored = asPlayer;
    await act(async () => db.finish!());
    await waitFor(() => expect(db.toastSuccess).toHaveBeenCalledWith("Switched to Sam"));
    expect(db.toastSuccess).toHaveBeenCalledTimes(1);
    expect(db.toastError).not.toHaveBeenCalled();
  });

  it("refused: the notice comes back, and this time it says the switch failed", async () => {
    show();
    await tapSwitch();
    await act(async () => db.finish!({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.toastError).toHaveBeenCalledTimes(1));
    expect(switchButton()).toBeTruthy();
    expect(switchButton()).toHaveProperty("disabled", false);
    expect(db.toastError).toHaveBeenCalledWith("Couldn't switch profiles. Please try again.");
    expect(db.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("AvailabilityRequiredNotice: a switch on a page that keeps the notice", () => {
  const WRONG_PROFILE = "Availability is posted from your player profile.";
  const waiting = () => screen.getByRole("button", { name: "Switching…" });
  /** The check has moved on to the player profile, and the save is on its way. */
  const tap = async () => {
    fireEvent.click(switchButton()!);
    await waitFor(() => expect(screen.getByTestId("check").textContent).not.toBe("wrong_profile"));
    await waitFor(() => expect(db.finish).toBeTruthy());
  };

  it("a player profile that lacks only a level: no 'Complete my profile' while the save is on its way", async () => {
    // The check now says "incomplete profile". The page will put the sheet, which asks for the level, in the
    // dialog's place; a link to Edit profile in passing would send the member on the trip the sheet spares them.
    withClient(
      <Dialog
        after={{ reason: "incomplete_profile", missing: { name: false, sportLevel: true } }}
      />,
    );
    await tap();
    expect(screen.getByText(WRONG_PROFILE)).toBeTruthy();
    expect(screen.queryByText(/Add your sports and level/)).toBeNull();
    expect(waiting()).toHaveProperty("disabled", true);
    expect(switchButton()).toBeNull();
  });

  it("a player profile that may post: the notice does not go blank while the save is on its way", async () => {
    withClient(<Dialog after={{ reason: null }} />);
    await tap();
    expect(screen.getByText(WRONG_PROFILE)).toBeTruthy();
    expect(waiting()).toHaveProperty("disabled", true);
    // Saved: there is nothing left to say.
    stored = asPlayer;
    await act(async () => db.finish!());
    await waitFor(() => expect(db.toastSuccess).toHaveBeenCalledWith("Switched to Sam"));
    await waitFor(() => expect(screen.queryByText(WRONG_PROFILE)).toBeNull());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a player profile with no name: its own next step shows once the switch has been saved", async () => {
    withClient(
      <Dialog
        after={{ reason: "incomplete_profile", missing: { name: true, sportLevel: false } }}
      />,
    );
    await tap();
    expect(screen.getByText(WRONG_PROFILE)).toBeTruthy();
    expect(screen.queryByText("Add your name to post availability.")).toBeNull();
    stored = asPlayer;
    await act(async () => db.finish!());
    expect(await screen.findByText("Add your name to post availability.")).toBeTruthy();
    expect(screen.queryByText(WRONG_PROFILE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Switching…" })).toBeNull();
  });

  it("refused: back to the switch, ready for another try, and it says the switch failed", async () => {
    withClient(<Dialog after={{ reason: null }} />);
    await tap();
    await act(async () => db.finish!({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.toastError).toHaveBeenCalledTimes(1));
    expect(screen.getByText(WRONG_PROFILE)).toBeTruthy();
    expect(switchButton()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("button", { name: "Switching…" })).toBeNull();
  });
});
