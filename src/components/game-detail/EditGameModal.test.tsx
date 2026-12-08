// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The host's game editor starts its payment fields from the game's settings row and Save sends every one of them back
 * (saveGamePaymentSettingsIfUnchanged, which writes only over the row Save's check read). When the game page's read of that row failed, the editor used to open on the defaults
 * (no accepted methods, no deadline, refund notes or instructions, approval on) and a Save to fix a typo in the title
 * overwrote the saved settings with them. Now, until a read has answered (`settingsLoaded`), the payment fields stay
 * closed and Save sends the game's own fields only, without the price (the entry fee the settings hold). When the read
 * answers, the payment fields open on it. Rendered, with the stores and server functions stubbed.
 */
const env = vi.hoisted(() => ({
  user: { id: "host-1" },
  // saveGamePaymentSettingsIfUnchanged: the settings sent, and the row they may be written over (null: none).
  write: vi.fn(
    async (_input: Record<string, unknown>, _readFrom: unknown): Promise<unknown> => undefined,
  ),
  getSettings: vi.fn(async (_gameId: string): Promise<unknown> => null),
  updateGame: vi.fn(async (_id: string, _patch: unknown): Promise<unknown> => ({ id: "g1" })),
  saved: vi.fn((_row: unknown) => undefined),
  unknown: vi.fn(() => undefined),
  listMethods: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/payments", () => ({
  getGamePaymentSettings: env.getSettings,
  saveGamePaymentSettingsIfUnchanged: env.write,
  listMyPaymentMethods: env.listMethods,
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
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const { EditGameModal } = await import("@/components/game-detail/EditGameModal");
const { act } = await import("@testing-library/react");
const { toast } = await import("sonner");
const { READ_RETRY_FIRST_MS } = await import("@/lib/read-retry");

const REPLACED =
  "This game's payment settings were just saved somewhere else, so the form now shows them. Your other changes are kept.";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const UNCHECKED =
  "Game updated, but its payment settings couldn't be checked, so they weren't changed. Please try again.";
const OVERTAKEN =
  "Game updated. Its payment settings were just saved somewhere else, so they weren't changed here. Check them and save again.";
const VENMO = {
  id: "m-venmo",
  payment_type: "venmo",
  label: "Venmo",
  username: "@host",
  is_enabled: true,
};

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

/** Two versions of a settings row (updated_at), with the microseconds PostgREST gives. */
const T1 = "2026-12-06T17:42:20.123456+00:00";
const T2 = "2026-12-06T17:50:01.654321+00:00";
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
  created_at: "2026-12-01T09:00:00.000001+00:00",
  updated_at: T1,
};
/** The row a write hands back: what it stored, at a new version. */
const WRITTEN = { ...SAVED, updated_at: T2 };

function modal(props: {
  settings: unknown;
  settingsLoaded: boolean;
  settingsRetrying?: boolean;
  game?: unknown;
  onClose?: () => void;
}) {
  return (
    <EditGameModal
      game={(props.game ?? GAME) as never}
      hostId="host-1"
      settings={props.settings as never}
      settingsLoaded={props.settingsLoaded}
      settingsRetrying={props.settingsRetrying}
      onClose={props.onClose ?? (() => {})}
      onSettingsSaved={env.saved}
      onSettingsUnknown={env.unknown}
    />
  ) as ReactNode;
}

beforeEach(() => {
  env.write.mockReset();
  env.write.mockImplementation(async () => ({ kind: "written", row: WRITTEN }));
  env.getSettings.mockReset();
  env.getSettings.mockResolvedValue(SAVED);
  env.updateGame.mockReset();
  env.updateGame.mockImplementation(async () => ({ id: "g1" }));
  env.saved.mockClear();
  env.unknown.mockClear();
  env.listMethods.mockReset();
  env.listMethods.mockResolvedValue([]);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.info).mockClear();
});
afterEach(cleanup);

const SETTINGS_RETRYING = "Couldn't load this game's payment settings yet. Trying again…";
const SAVE = { name: "Save changes" };
/** The game's own fields in the patch Save sends, and whether it carries the price. */
const patch = () => env.updateGame.mock.calls[0]![1] as Record<string, unknown>;
/**
 * The price Save wrote to the game, in whichever write carried it; undefined when none did. The price goes in its own
 * write once the payment settings are written, and only when it changes.
 */
const priceSent = () =>
  env.updateGame.mock.calls
    .map((call) => call[1] as Record<string, unknown>)
    .filter((p) => "price" in p)
    .map((p) => p.price)
    .at(-1);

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
    expect(env.write).not.toHaveBeenCalled();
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
    // The settings notice is gone, and opening once the read answers is no change made elsewhere. (The methods list has
    // its own loading line.)
    expect(screen.queryByText(SETTINGS_RETRYING)).toBeNull();
    expect(screen.queryByText(REPLACED)).toBeNull();
    expect(screen.getByText("Require my approval to join")).toBeTruthy();
    expect(screen.getByTestId("policy-fields").dataset.showPayment).toBe("true");
    expect(screen.getByDisplayValue("Friday Night Run (moved)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(patch()).toMatchObject({ title: "Friday Night Run (moved)", minPlayers: 4 });
    // The price goes with the settings, in a write of its own.
    expect(priceSent()).toBe(10);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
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
    expect(env.write).not.toHaveBeenCalled();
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
    expect(env.write).not.toHaveBeenCalled();
  });
});

describe("EditGameModal once the settings are read", () => {
  it("opens on the saved settings when the read answers, and Save keeps them", async () => {
    // The same element: the editor must not keep fields it started from the defaults while it waited.
    const view = render(modal({ settings: null, settingsLoaded: false, settingsRetrying: true }));
    view.rerender(modal({ settings: SAVED, settingsLoaded: true }));
    // Opening once the read answers is no change made elsewhere.
    expect(screen.queryByText(REPLACED)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      game_id: "g1",
      entry_fee: 10,
      accepted_method_ids: ["m-venmo"],
      payment_deadline: SAVED.payment_deadline,
      refund_policy: "Rain-outs are refunded in full.",
      payment_instructions: "Put your name in the note.",
      requires_approval: false,
    });
  });

  it("keeps approval off when the host saved it off", async () => {
    render(modal({ settings: SAVED, settingsLoaded: true }));
    expect(screen.queryByText("Loading this game's payment settings…")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ requires_approval: false });
  });

  it("starts the entry fee from the settings, not the game's price, so Save keeps the fee the host set", async () => {
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 15 });
    // The payment setup page saves the fee to the settings alone; the game's price can still be the old one.
    render(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    expect(screen.getByDisplayValue("15")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ entry_fee: 15 });
    await waitFor(() => expect(priceSent()).toBe(15));
  });

  it("opens the entry fee on the fee that was read when the read answers while the form is open", async () => {
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 15 });
    const view = render(modal({ settings: null, settingsLoaded: false }));
    view.rerender(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ entry_fee: 15 });
    await waitFor(() => expect(priceSent()).toBe(15));
  });

  it("starts a game with no settings row (a read answered none) on the defaults, approval on", async () => {
    env.getSettings.mockResolvedValue(null);
    render(modal({ settings: null, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      accepted_method_ids: [],
      requires_approval: true,
    });
  });
});

/**
 * After Save, the page is handed the row the write stored, so the editor next opens on it. A write that failed may
 * still have landed: the page is told its copy is no longer known (`onSettingsUnknown`) and reads the settings again
 * before the editor next opens.
 */
describe("EditGameModal after a save", () => {
  const PAYMENT_TOAST =
    "Saved the game, but couldn't update its payment settings. Please try again.";

  it("hands the page the row the write stored, with no read after it", async () => {
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.saved).toHaveBeenCalledTimes(1));
    expect(env.saved).toHaveBeenCalledWith(WRITTEN);
    // Only the check before the write.
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    expect(env.unknown).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("tells the page its settings are no longer known when the write fails, since it may have landed", async () => {
    env.write.mockRejectedValueOnce(new Error("connection lost"));
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    expect(env.saved).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST);
  });
});

/**
 * Save's check reads the stored settings, and the write goes only over the row it read
 * (saveGamePaymentSettingsIfUnchanged). Before, a save elsewhere that landed between the check and the write was
 * written over: the last write won.
 */
describe("EditGameModal: the payment write goes only over the row its check read", () => {
  it("sends the row the check read, at the version the check saw, not the page's copy", async () => {
    // The same settings, written again elsewhere since the page read them: a newer version, nothing to show.
    const rewritten = { ...SAVED, updated_at: T2 };
    env.getSettings.mockResolvedValue(rewritten);
    render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![1]).toBe(rewritten);
  });

  it("sends null, so the row is only created, when the check finds the game has no settings row", async () => {
    env.getSettings.mockResolvedValue(null);
    render(modal({ settings: null, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![1]).toBeNull();
  });

  it("writes nothing more, stays open and has the page read again when the settings changed after the check", async () => {
    const newer = { ...SAVED, entry_fee: 20, accepted_method_ids: [], updated_at: T2 };
    env.write.mockResolvedValueOnce({ kind: "changed" });
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OVERTAKEN));
    expect(env.write).toHaveBeenCalledTimes(1);
    // The price is the settings' fee: it goes only with a settings write that landed.
    expect(priceSent()).toBeUndefined();
    expect(env.unknown).toHaveBeenCalledTimes(1);
    expect(env.saved).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    // The game's own fields were saved before the payment part.
    expect(patch()).toMatchObject({ title: "Friday Night Run" });
    // The page's read lands: the fields open on the newer settings, and the next Save goes over that row.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    env.getSettings.mockResolvedValue(newer);
    view.rerender(modal({ settings: newer, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(2));
    expect(env.write.mock.calls[1]![1]).toBe(newer);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 20, accepted_method_ids: [] });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(priceSent()).toBe(20);
  });
});

/**
 * The page reads the settings again while the editor is open (on focus, and when they change) and hands it the answer.
 * Save sends every payment field, so fields left on the settings the editor opened on wrote them back over settings
 * saved somewhere else meanwhile, defaults included when the game had no settings row. Now the open fields are set
 * again from settings that differ, and kept as the host left them when a re-read answers the same.
 */
describe("EditGameModal when the page hands it other settings while it is open", () => {
  it("sets the payment fields from a settings row made after it opened on none, and keeps the host's other edits", async () => {
    const made = { ...SAVED, entry_fee: 15 };
    env.getSettings.mockResolvedValue(made);
    const view = render(modal({ settings: null, settingsLoaded: true }));
    fireEvent.change(screen.getByDisplayValue("Friday Night Run"), {
      target: { value: "Friday Night Run (moved)" },
    });
    view.rerender(modal({ settings: made, settingsLoaded: true }));
    expect(screen.getByText(REPLACED)).toBeTruthy();
    expect(screen.getByDisplayValue("Friday Night Run (moved)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      entry_fee: 15,
      accepted_method_ids: ["m-venmo"],
      refund_policy: "Rain-outs are refunded in full.",
      payment_instructions: "Put your name in the note.",
      requires_approval: false,
    });
    expect(patch()).toMatchObject({ title: "Friday Night Run (moved)" });
    await waitFor(() => expect(priceSent()).toBe(15));
  });

  it("sets them from a newer row when a save somewhere else changed the one it opened on", async () => {
    const newer = { ...SAVED, entry_fee: 20, accepted_method_ids: [], requires_approval: true };
    env.getSettings.mockResolvedValue(newer);
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    view.rerender(modal({ settings: newer, settingsLoaded: true }));
    expect(screen.getByText(REPLACED)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      entry_fee: 20,
      accepted_method_ids: [],
      requires_approval: true,
    });
  });

  it("keeps the host's payment edits when a re-read hands it the same settings in a new object", async () => {
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    // Saved off; the host turns it on.
    fireEvent.click(screen.getByText("Require my approval to join"));
    view.rerender(modal({ settings: { ...SAVED }, settingsLoaded: true }));
    expect(screen.queryByText(REPLACED)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ requires_approval: true });
  });
});

/**
 * The editor reads the host's payment methods to list them under "Accepted payment methods". The read ran once and a
 * failure was ignored, so a dropped connection read as "No payment methods yet" while the game's methods were saved,
 * and none could be picked until the editor was opened again. Now it is tried until it answers.
 */
describe("EditGameModal: the host's payment methods", () => {
  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says it is trying again, not 'No payment methods yet', when the read fails, and lists them once a retry answers", async () => {
    vi.useFakeTimers();
    env.listMethods.mockRejectedValueOnce(new Error("Failed to fetch")).mockResolvedValue([VENMO]);
    render(modal({ settings: SAVED, settingsLoaded: true }));
    await advance(0);
    expect(screen.getByText(METHODS_RETRYING)).toBeTruthy();
    expect(screen.queryByText("No payment methods yet")).toBeNull();
    await advance(READ_RETRY_FIRST_MS);
    expect(screen.queryByText(METHODS_RETRYING)).toBeNull();
    expect(screen.getByText("@host")).toBeTruthy();
    expect(env.listMethods).toHaveBeenCalledTimes(2);
  });

  it("says 'No payment methods yet' only once a read answers that there are none", async () => {
    vi.useFakeTimers();
    render(modal({ settings: SAVED, settingsLoaded: true }));
    expect(screen.getByText("Loading your payment methods…")).toBeTruthy();
    expect(screen.queryByText("No payment methods yet")).toBeNull();
    await advance(0);
    expect(screen.getByText("No payment methods yet")).toBeTruthy();
  });
});

describe("EditGameModal while its own Save is out", () => {
  it("keeps the host's payment edits when its Save puts a new price on a game with no settings row", async () => {
    env.getSettings.mockResolvedValue(null);
    const view = render(modal({ settings: null, settingsLoaded: true }));
    // No row: approval starts on; the host turns it off.
    fireEvent.click(screen.getByText("Require my approval to join"));
    // updateHostedGame puts the new price in the hosted-games store before it writes, and the page hands that game on.
    view.rerender(
      modal({ settings: null, settingsLoaded: true, game: { ...(GAME as object), price: 25 } }),
    );
    expect(screen.queryByText(REPLACED)).toBeNull();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ requires_approval: false });
  });

  it("takes settings that arrive during a Save once it is over, and the next Save sends them", async () => {
    let failGameSave: (e: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failGameSave = reject)),
    );
    const newer = { ...SAVED, entry_fee: 20, accepted_method_ids: [], requires_approval: true };
    env.getSettings.mockResolvedValue(newer);
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", SAVE));
    view.rerender(modal({ settings: newer, settingsLoaded: true }));
    // The open fields are what the Save is sending: not changed under it.
    expect(screen.queryByText(REPLACED)).toBeNull();
    await act(async () => failGameSave(new Error("network down")));
    await waitFor(() => expect(screen.getByText(REPLACED)).toBeTruthy());
    expect(env.write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      entry_fee: 20,
      accepted_method_ids: [],
      requires_approval: true,
    });
  });
});

describe("EditGameModal when other settings arrive during a Save that succeeds", () => {
  it("leaves out the payment write, stays open on the newer settings, and the next Save sends them", async () => {
    let finishGameSave: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (finishGameSave = r)));
    const close = vi.fn();
    const newer = { ...SAVED, entry_fee: 20, accepted_method_ids: [], requires_approval: true };
    env.getSettings.mockResolvedValue(newer);
    // As the game page does: told its copy is out of date, it marks the settings unread (settingsLoaded false) in the
    // same update that ends the Save, and its fresh read lands later.
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: newer, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    fireEvent.click(screen.getByRole("button", SAVE));
    // Saved somewhere else while the game write is out.
    view.rerender(modal({ settings: newer, settingsLoaded: true, onClose: close }));
    await act(async () => finishGameSave({ id: "g1" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OVERTAKEN));
    expect(env.write).not.toHaveBeenCalled();
    // The price is the settings' fee: it was left out with them. The page is told its copy is out of date.
    expect(priceSent()).toBeUndefined();
    expect(env.unknown).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    // The payment fields close until the page's fresh read lands; they are not replaced in place.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    expect(screen.queryByText(REPLACED)).toBeNull();
    // The read lands: they open on the newer settings, as on a first open, with no replacement note or toast.
    view.rerender(modal({ settings: { ...newer }, settingsLoaded: true, onClose: close }));
    expect(screen.getByText("Require my approval to join")).toBeTruthy();
    expect(screen.queryByText(REPLACED)).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      entry_fee: 20,
      accepted_method_ids: [],
      requires_approval: true,
    });
    await waitFor(() => expect(priceSent()).toBe(20));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("writes the payment fields and closes when the settings it gets during the Save are the same", async () => {
    let finishGameSave: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (finishGameSave = r)));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    view.rerender(modal({ settings: { ...SAVED }, settingsLoaded: true, onClose: close }));
    await act(async () => finishGameSave({ id: "g1" }));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("EditGameModal: the price goes with the payment settings", () => {
  it("writes no price when the payment settings write fails", async () => {
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 15 });
    env.write.mockRejectedValueOnce(new Error("connection lost"));
    render(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(priceSent()).toBeUndefined();
  });
});

describe("EditGameModal: taps on notes and headings", () => {
  // A <label> hands a tap on its text to the first control inside it: tapping a note or "Entry fee" flipped "Paid game".
  it("keeps the game paid when the host taps the 'Entry fee' text or the Details heading", async () => {
    // 15: a tap that turned the game free and one that turned it back on would leave 10.
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 15 });
    render(modal({ settings: { ...SAVED, entry_fee: 15 }, settingsLoaded: true }));
    expect(screen.getByRole("group", { name: "Details" })).toBeTruthy();
    fireEvent.click(screen.getByText("Entry fee"));
    fireEvent.click(screen.getByText("Details"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ entry_fee: 15 });
  });

  it("keeps the newer fee when the host taps the notice that it was saved somewhere else", async () => {
    const newer = { ...SAVED, entry_fee: 20 };
    env.getSettings.mockResolvedValue(newer);
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    view.rerender(modal({ settings: newer, settingsLoaded: true }));
    fireEvent.click(screen.getByText(REPLACED));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ entry_fee: 20 });
  });

  it("keeps the sport and the cover when the host taps their headings", async () => {
    const cover = "https://example.com/cover.jpg";
    render(
      modal({ settings: SAVED, settingsLoaded: true, game: { ...(GAME as object), image: cover } }),
    );
    fireEvent.click(screen.getByText("Sport"));
    fireEvent.click(screen.getByText("Cover photo"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.updateGame).toHaveBeenCalled());
    expect(patch()).toMatchObject({ sport: "Basketball", image: cover });
  });

  it("keeps 'Indoor venue' as it was when the host taps the payment settings notice", async () => {
    render(modal({ settings: null, settingsLoaded: false }));
    fireEvent.click(screen.getByText("Loading this game's payment settings…"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.updateGame).toHaveBeenCalledTimes(1));
    expect(patch()).toMatchObject({ indoor: false });
  });
});

describe("EditGameModal: the stored settings are checked before the payment write", () => {
  it("leaves out the payment write when the stored settings changed, even before the page hears of it", async () => {
    const newer = { ...SAVED, entry_fee: 20, accepted_method_ids: [], requires_approval: true };
    env.getSettings.mockResolvedValue(newer);
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OVERTAKEN));
    expect(env.write).not.toHaveBeenCalled();
    expect(priceSent()).toBeUndefined();
    // The game's own fields were saved, and the editor stays open. The page is told its copy is out of date (it then
    // reads the settings again, numbering that read when it sends it); it isn't handed the check's answer.
    expect(patch()).toMatchObject({ title: "Friday Night Run" });
    expect(env.unknown).toHaveBeenCalledTimes(1);
    expect(env.saved).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    // As the page does: the payment fields close while it reads, and open on its answer.
    view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    view.rerender(modal({ settings: newer, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      entry_fee: 20,
      accepted_method_ids: [],
      requires_approval: true,
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("leaves it out when the editor is closed during the Save and the stored settings change meanwhile", async () => {
    let finishGameSave: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (finishGameSave = r)));
    const view = render(modal({ settings: SAVED, settingsLoaded: true }));
    fireEvent.click(screen.getByRole("button", SAVE));
    view.unmount();
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 20 });
    await act(async () => finishGameSave({ id: "g1" }));
    await waitFor(() => expect(env.unknown).toHaveBeenCalledTimes(1));
    expect(env.write).not.toHaveBeenCalled();
  });

  it("leaves it out and says so when the check can't read the stored settings; the next Save writes them", async () => {
    env.getSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    const close = vi.fn();
    render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNCHECKED));
    expect(env.write).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("sends the price with the settings even when this browser's copy of the game already has it", async () => {
    // updateHostedGame sets the price here before its write, and keeps it when the write fails.
    env.getSettings.mockResolvedValue({ ...SAVED, entry_fee: 15 });
    render(
      modal({
        settings: { ...SAVED, entry_fee: 15 },
        settingsLoaded: true,
        game: { ...(GAME as object), price: 15 },
      }),
    );
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(priceSent()).toBe(15));
  });
});

describe("EditGameModal: telling the host the payment fields were replaced", () => {
  it("says so in a toast each time, and not when the fields first open", () => {
    const view = render(modal({ settings: null, settingsLoaded: false }));
    view.rerender(modal({ settings: SAVED, settingsLoaded: true }));
    expect(toast.info).not.toHaveBeenCalled();
    view.rerender(modal({ settings: { ...SAVED, entry_fee: 20 }, settingsLoaded: true }));
    view.rerender(modal({ settings: { ...SAVED, entry_fee: 25 }, settingsLoaded: true }));
    expect(toast.info).toHaveBeenCalledTimes(2);
    expect(toast.info).toHaveBeenCalledWith(REPLACED);
  });
});

describe("EditGameModal: the payment deadline", () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it("shows the saved deadline in local time and Save keeps it, on a device that is not on UTC", async () => {
    process.env.TZ = "America/New_York";
    render(modal({ settings: SAVED, settingsLoaded: true }));
    // 18:00 UTC is 13:00 in New York.
    expect(screen.getByDisplayValue("2030-01-01T13:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      payment_deadline: "2030-01-01T18:00:00.000Z",
    });
  });

  it("sends an untouched deadline back as saved, even in the hour that repeats when clocks go back", async () => {
    process.env.TZ = "America/New_York";
    env.getSettings.mockResolvedValue({ ...SAVED, payment_deadline: "2030-11-03T06:30:00+00:00" });
    // 06:30 UTC on 3 Nov 2030 is the second 01:30 in New York; new Date("2030-11-03T01:30") would take the first.
    render(
      modal({
        settings: { ...SAVED, payment_deadline: "2030-11-03T06:30:00+00:00" },
        settingsLoaded: true,
      }),
    );
    expect(screen.getByDisplayValue("2030-11-03T01:30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      payment_deadline: "2030-11-03T06:30:00.000Z",
    });
  });
});
