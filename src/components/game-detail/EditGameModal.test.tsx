// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The host's game editor starts its payment fields from the game's settings row and Save sends every one of them back
 * (upsertGamePaymentSettings). When the game page's read of that row failed, the editor used to open on the defaults
 * (no accepted methods, no deadline, refund notes or instructions, approval on) and a Save to fix a typo in the title
 * overwrote the saved settings with them. Now the form opens only once a read has answered (`settingsLoaded`); before
 * that there is no form and no Save. Rendered, with the stores and server functions stubbed.
 */
const env = vi.hoisted(() => ({
  user: { id: "host-1" },
  upsert: vi.fn(async (_input: Record<string, unknown>) => undefined),
  getSettings: vi.fn(async (_gameId: string): Promise<unknown> => null),
  updateGame: vi.fn(async (_id: string, _patch: unknown): Promise<unknown> => ({ id: "g1" })),
  saved: vi.fn((_row: unknown) => undefined),
  unknown: vi.fn(() => undefined),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: env.getSettings,
  upsertGamePaymentSettings: env.upsert,
  listMyPaymentMethods: async () => [],
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo" }),
}));
vi.mock("@/lib/hosted-games-store", () => ({ updateHostedGame: env.updateGame }));
vi.mock("@/lib/geocode.functions", () => ({ geocodeAddress: vi.fn() }));
vi.mock("@/lib/teams.functions", () => ({ listMyTeams: vi.fn(async () => []) }));
vi.mock("@/lib/trainer-orgs.functions", () => ({ listMyOrgs: vi.fn(async () => []) }));
vi.mock("@/lib/image-uploads.functions", () => ({ finalizeImageUpload: vi.fn() }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [] }) }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/moderation", () => ({
  useBlockedUsersList: () => ({ users: [], loading: false, unblock: vi.fn(), unblocking: false }),
}));
vi.mock("@/components/LocationAutocomplete", () => ({ LocationAutocomplete: () => null }));
vi.mock("@/components/games/GamePolicyFields", () => ({ GamePolicyFields: () => null }));
vi.mock("@/components/games/AgeRequirementFields", () => ({ AgeRequirementFields: () => null }));
vi.mock("@/components/sports/TierChips", () => ({ TierChips: () => null }));
vi.mock("@/components/PositionsPicker", () => ({
  PositionsPicker: () => null,
  positionsCleanup: (v: unknown) => v,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { EditGameModal } = await import("@/components/game-detail/EditGameModal");
const { toast } = await import("sonner");

// A week ahead, on the minute, so the end time the editor shows is the saved one and nothing is sent to players.
const START = new Date(Date.now() + 7 * 24 * 3600_000);
START.setSeconds(0, 0);
const GAME = {
  id: "g1",
  title: "Friday Night Run",
  sport: "Basketball",
  skill: "Any",
  location: "Main St Courts",
  neighborhood: "",
  date: START.toISOString(),
  duration: "60 min",
  maxPlayers: 10,
  price: 10,
  description: "Full court.",
  hostUserId: "host-1",
} as never;

/** The row the host saved: approval off, one accepted app, a deadline, refund notes and instructions. */
const SAVED = {
  id: "s1",
  game_id: "g1",
  host_id: "host-1",
  entry_fee: 10,
  accepted_method_ids: ["m-venmo"],
  payment_deadline: "2030-01-01T18:00:00.000Z",
  refund_rule: "cutoff",
  late_refund_pct: 0,
  refund_policy: "Rain-outs are refunded in full.",
  payment_instructions: "Put your name in the note.",
  requires_approval: false,
};

function modal(props: { settings: unknown; settingsLoaded: boolean; settingsRetrying?: boolean }) {
  return (
    <EditGameModal
      game={GAME}
      hostId="host-1"
      settings={props.settings as never}
      settingsLoaded={props.settingsLoaded}
      settingsRetrying={props.settingsRetrying}
      onClose={() => {}}
      onSettingsSaved={env.saved}
      onSettingsUnknown={env.unknown}
    />
  ) as ReactNode;
}

beforeEach(() => {
  env.upsert.mockClear();
  env.getSettings.mockReset();
  env.getSettings.mockResolvedValue(SAVED);
  env.updateGame.mockClear();
  env.saved.mockClear();
  env.unknown.mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(cleanup);

describe("EditGameModal before the settings are read", () => {
  it("shows no form and no Save, and writes nothing", async () => {
    render(modal({ settings: null, settingsLoaded: false }));
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    // None of the payment fields that would start from the defaults.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    expect(screen.queryByText("Paid game")).toBeNull();
    // Closing is still offered.
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 0));
    expect(env.updateGame).not.toHaveBeenCalled();
    expect(env.upsert).not.toHaveBeenCalled();
  });

  it("is a dialog named after its heading", () => {
    render(modal({ settings: null, settingsLoaded: false }));
    expect(screen.getByRole("dialog", { name: "Edit game" })).toBeTruthy();
  });

  it("says it is trying again once a read has failed", () => {
    render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    expect(screen.getByRole("status").textContent).toBe(
      "Couldn't load this game's payment settings yet. Trying again…",
    );
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("EditGameModal once the settings are read", () => {
  it("opens on the saved settings when the read answers, and Save keeps them", async () => {
    // The same element: the editor must not keep fields it started from the defaults while it waited.
    const view = render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    view.rerender(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
      game_id: "g1",
      entry_fee: 10,
      accepted_method_ids: ["m-venmo"],
      payment_deadline: new Date(SAVED.payment_deadline.slice(0, 16)).toISOString(),
      refund_policy: "Rain-outs are refunded in full.",
      payment_instructions: "Put your name in the note.",
      requires_approval: false,
    });
  });

  it("keeps approval off when the host saved it off", async () => {
    render(modal({ settings: SAVED, settingsLoaded: true }));
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({ requires_approval: false });
  });

  it("starts a game with no settings row (a read answered none) on the defaults, approval on", async () => {
    env.getSettings.mockResolvedValue(null);
    render(modal({ settings: null, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
      accepted_method_ids: [],
      requires_approval: true,
    });
  });
});

/**
 * After Save, the editor reads the settings back and hands the row to the page. When that read failed, the page kept
 * the settings from before the save, still marked read: the editor reopened on the old values, and a second Save wrote
 * them back over the save that landed. Now the editor tells the page its copy is no longer known (`onSettingsUnknown`),
 * and the page reads the settings again before the editor next opens.
 */
describe("EditGameModal after a save", () => {
  const PAYMENT_TOAST =
    "Saved the game, but couldn't update its payment settings. Please try again.";

  it("hands the page the row the read after the save answered", async () => {
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.saved).toHaveBeenCalledTimes(1));
    expect(env.saved).toHaveBeenCalledWith(SAVED);
    expect(env.unknown).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("tells the page its settings are no longer known when the read after the save fails, and keeps the toast", async () => {
    env.getSettings.mockRejectedValue(new Error("network down"));
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.saved).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST);
  });

  it("tells the page too when the read after the save answers nothing", async () => {
    env.getSettings.mockResolvedValue(null);
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(env.saved).not.toHaveBeenCalled();
  });

  it("tells the page too when the save of the settings fails, since it may have landed", async () => {
    env.upsert.mockRejectedValueOnce(new Error("connection lost"));
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(env.getSettings).not.toHaveBeenCalled();
    expect(env.saved).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST);
  });
});
