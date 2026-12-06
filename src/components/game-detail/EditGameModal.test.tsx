// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The host's game editor starts its payment fields from the game's settings row and Save sends every one of them back
 * (upsertGamePaymentSettings). When the game page's read of that row failed, the editor used to open on the defaults
 * (no accepted methods, no deadline, refund notes or instructions, approval on) and a Save to fix a typo in the title
 * overwrote the saved settings with them. Now, until a read has answered (`settingsLoaded`), the payment fields stay
 * closed and Save sends the game's own fields only, without the price (the entry fee the settings hold). When the read
 * answers, the payment fields open on it. Rendered, with the stores and server functions stubbed.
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
vi.mock("@/components/games/GamePolicyFields", () => ({
  // Shows whether the editor asked for the policy's payment and refund part, and lets a test edit one of the game's
  // own policy fields (the minimum to play).
  GamePolicyFields: ({
    value,
    onChange,
    showPayment,
  }: {
    value: Record<string, unknown>;
    onChange: (next: Record<string, unknown>) => void;
    showPayment?: boolean;
  }) => (
    <div data-testid="policy-fields" data-show-payment={String(showPayment ?? true)}>
      <button type="button" onClick={() => onChange({ ...value, minPlayers: 4 })}>
        Set minimum to 4
      </button>
    </div>
  ),
}));
vi.mock("@/components/games/AgeRequirementFields", () => ({ AgeRequirementFields: () => null }));
vi.mock("@/components/sports/TierChips", () => ({ TierChips: () => null }));
vi.mock("@/components/PositionsPicker", () => ({
  PositionsPicker: () => null,
  positionsCleanup: (v: unknown) => v,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { EditGameModal } = await import("@/components/game-detail/EditGameModal");
const { act } = await import("@testing-library/react");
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
  env.upsert.mockReset();
  env.upsert.mockImplementation(async () => undefined);
  env.getSettings.mockReset();
  env.getSettings.mockResolvedValue(SAVED);
  env.updateGame.mockReset();
  env.updateGame.mockImplementation(async () => ({ id: "g1" }));
  env.saved.mockClear();
  env.unknown.mockClear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});
afterEach(cleanup);

const SETTINGS_RETRYING = "Couldn't load this game's payment settings yet. Trying again…";
const SAVE = { name: "Save changes" };
/** The game's own fields in the patch Save sends, and whether it carries the price. */
const patch = () => env.updateGame.mock.calls[0]![1] as Record<string, unknown>;

describe("EditGameModal before the settings are read", () => {
  it("opens with the payment fields closed and says it is loading them", () => {
    render(modal({ settings: null, settingsLoaded: false }));
    expect(screen.getByRole("status").textContent).toBe("Loading this game's payment settings…");
    // None of the payment fields that would start from the defaults.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    expect(screen.queryByText("Paid game")).toBeNull();
    expect(screen.queryByText("Accepted payment methods")).toBeNull();
    // The game is paid (price 10): its deadline, hold and instructions would show on blank defaults.
    expect(screen.queryByText("Payment deadline (optional)")).toBeNull();
    expect(screen.queryByText("Hold approved spots for")).toBeNull();
    expect(screen.queryByText("Payment instructions (optional)")).toBeNull();
    expect(screen.getByTestId("policy-fields").dataset.showPayment).toBe("false");
    // The game's own fields, Save and Close are offered.
    expect(screen.getByDisplayValue("Friday Night Run")).toBeTruthy();
    expect(screen.getByRole("button", SAVE)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("is a dialog named after its heading", () => {
    render(modal({ settings: null, settingsLoaded: false }));
    expect(screen.getByRole("dialog", { name: "Edit game" })).toBeTruthy();
  });

  it("says it is trying again once a read has failed", () => {
    render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    expect(screen.getByRole("status").textContent).toBe(SETTINGS_RETRYING);
  });

  it("saves the game's own fields only: no payment settings and no price", async () => {
    render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    fireEvent.change(screen.getByDisplayValue("Friday Night Run"), {
      target: { value: "Friday Night Run (moved)" },
    });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(patch()).toMatchObject({
      title: "Friday Night Run (moved)",
      location: "Main St Courts",
    });
    expect(patch()).not.toHaveProperty("price");
    expect(env.upsert).not.toHaveBeenCalled();
    expect(env.getSettings).not.toHaveBeenCalled();
    // The settings were not touched, so the page's copy needs neither a new row nor to be marked unknown.
    expect(env.saved).not.toHaveBeenCalled();
    expect(env.unknown).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(
      "Game updated. Its payment settings weren't changed.",
    );
  });

  it("opens the payment fields on what the read answered, keeping the host's edits to the game's fields", async () => {
    const view = render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    fireEvent.change(screen.getByDisplayValue("Friday Night Run"), {
      target: { value: "Friday Night Run (moved)" },
    });
    // The form wraps each field in a <label>, which names the button after the field; find it by its text.
    fireEvent.click(screen.getByText("Set minimum to 4"));
    view.rerender(modal({ settings: SAVED, settingsLoaded: true }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Require my approval to join")).toBeTruthy();
    expect(screen.getByTestId("policy-fields").dataset.showPayment).toBe("true");
    expect(screen.getByDisplayValue("Friday Night Run (moved)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(patch()).toMatchObject({ title: "Friday Night Run (moved)", minPlayers: 4, price: 10 });
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
      entry_fee: 10,
      accepted_method_ids: ["m-venmo"],
      refund_policy: "Rain-outs are refunded in full.",
      payment_instructions: "Put your name in the note.",
      requires_approval: false,
    });
    expect(toast.success).toHaveBeenCalledWith("Game updated.");
  });

  it("keeps a Save tapped while they were closed game-only, even when the read answers during it", async () => {
    let finishGameSave: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (finishGameSave = r)));
    const view = render(modal({ settings: null, settingsLoaded: false }));
    fireEvent.click(screen.getByRole("button", SAVE));
    view.rerender(modal({ settings: SAVED, settingsLoaded: true }));
    await act(async () => finishGameSave({ id: "g1" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(patch()).not.toHaveProperty("price");
    expect(env.upsert).not.toHaveBeenCalled();
  });

  it("closes them again when the settings stop being known while the form is open", async () => {
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    expect(screen.getByText("Require my approval to join")).toBeTruthy();
    view.rerender(modal({ settings: SAVED, settingsLoaded: false, settingsRetrying: true }));
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(SETTINGS_RETRYING);
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.updateGame).toHaveBeenCalledTimes(1));
    expect(patch()).not.toHaveProperty("price");
    expect(env.upsert).not.toHaveBeenCalled();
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

  it("starts the entry fee from the settings, not the game's price, so Save keeps the fee the host set", async () => {
    // The payment setup page saves the fee to the settings alone; the game's price can still be the old one.
    render(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    expect(screen.getByDisplayValue("15")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({ entry_fee: 15 });
    expect(patch()).toMatchObject({ price: 15 });
  });

  it("opens the entry fee on the fee that was read when the read answers while the form is open", async () => {
    const view = render(modal({ settings: null, settingsLoaded: false }));
    view.rerender(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.upsert).toHaveBeenCalledTimes(1));
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({ entry_fee: 15 });
    expect(patch()).toMatchObject({ price: 15 });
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
