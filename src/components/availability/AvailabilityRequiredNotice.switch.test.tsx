// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";

/**
 * "Switch to my player profile" on a page that takes the notice away the moment the switch shows.
 *
 * The switch is written into the app's memory before it is saved (useSwitchProfile), and My availability shows the
 * notice only while posting is refused. So the notice is gone while the save is still on its way. What it says
 * afterwards, and what it tells the page, must not go with it: a member would see the notice vanish with no word,
 * the sheet would not open, and a save that failed would bring the same notice back with no error.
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
function Page({ onSwitched }: { onSwitched: () => void }) {
  const { data } = useQuery({
    queryKey: myProfilesKey("me"),
    queryFn: async () => stored,
    staleTime: Infinity,
  });
  if (!data) return null;
  return data.active.kind === "player" ? (
    <button type="button">I'm available</button>
  ) : (
    <AvailabilityRequiredNotice reason="wrong_profile" onSwitched={onSwitched} />
  );
}

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(myProfilesKey("me"), asTeam);
  const onSwitched = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <Page onSwitched={onSwitched} />
    </QueryClientProvider>,
  );
  return { onSwitched };
}

const tapSwitch = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Switch to my player profile/ }));
  // The switch shows before it is saved, and the notice is gone with it.
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /Switch to my player profile/ })).toBeNull(),
  );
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
  it("saved: the member is told, and the page hears of it, though the notice is gone", async () => {
    const { onSwitched } = show();
    await tapSwitch();
    expect(db.updates).toEqual([{ active_profile_id: "p-player", account_type: "player" }]);
    expect(db.toastSuccess).not.toHaveBeenCalled();
    expect(onSwitched).not.toHaveBeenCalled();

    stored = asPlayer;
    await act(async () => db.finish!());
    await waitFor(() => expect(db.toastSuccess).toHaveBeenCalledWith("Switched to Sam"));
    expect(onSwitched).toHaveBeenCalledTimes(1);
    expect(db.toastError).not.toHaveBeenCalled();
  });

  it("refused: the notice comes back, and this time it says the switch failed", async () => {
    const { onSwitched } = show();
    await tapSwitch();
    await act(async () => db.finish!({ message: "connection reset by peer" }));
    await waitFor(() => expect(db.toastError).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /Switch to my player profile/ })).toBeTruthy();
    expect(db.toastError).toHaveBeenCalledWith("Couldn't switch profiles. Please try again.");
    expect(db.toastSuccess).not.toHaveBeenCalled();
    expect(onSwitched).not.toHaveBeenCalled();
  });
});
