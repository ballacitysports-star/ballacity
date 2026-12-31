// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { datetimeLocalValue } from "@/lib/datetime-local-value";
import { formatGameEnds } from "@/lib/format";
import { whenRangeToPlan } from "@/lib/game-schedule";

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
  listMethods: vi.fn(async (_signal?: AbortSignal): Promise<unknown[]> => []),
  // The game's roster, as the end-time notice reads it (game_participants), and the notices it sends.
  roster: [] as { user_id: string }[],
  notify: vi.fn(async (_n: Record<string, unknown>): Promise<unknown> => undefined),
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
vi.mock("@/lib/notifications", () => ({ createNotification: env.notify }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => ({
      select: (_cols: string) => ({
        eq: async (_col: string, _value: string) => ({
          data: table === "game_participants" ? env.roster : [],
          error: null,
        }),
      }),
    }),
  },
}));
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
const { READ_RETRY_FIRST_MS, READ_TRY_FIRST_DEADLINE_MS, READ_TRY_MAX_DEADLINE_MS } =
  await import("@/lib/read-retry");

const REPLACED =
  "This game's payment settings were just saved somewhere else, so the form now shows them. Your other changes are kept.";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const UNCHECKED =
  "Game updated, but its payment settings couldn't be checked, so they weren't changed. Please try again.";
const OVERTAKEN =
  "Game updated. Its payment settings were just saved somewhere else, so they weren't changed here. Check them and save again.";
const PAYMENT_TOAST = "Saved the game, but couldn't update its payment settings. Please try again.";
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
  env.roster = [];
  env.notify.mockClear();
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
  it("hands the page the row the write stored, with no read after it", async () => {
    const close = vi.fn();
    render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(env.saved).toHaveBeenCalledTimes(1));
    expect(env.saved).toHaveBeenCalledWith(WRITTEN);
    // Only the check before the write.
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    expect(env.unknown).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("Game updated.");
  });

  it("stays open with no success toast when the payment settings write fails, and the next Save writes them", async () => {
    env.write.mockRejectedValueOnce(new Error("connection lost"));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    // As the page does: told its copy is no longer known, it marks the settings unread.
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    fireEvent.change(screen.getByDisplayValue("Friday Night Run"), {
      target: { value: "Friday Night Run (moved)" },
    });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST));
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    // The game's own fields were saved and stay as the host typed them; no price went without the settings.
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(patch()).toMatchObject({ title: "Friday Night Run (moved)" });
    expect(priceSent()).toBeUndefined();
    expect(screen.getByDisplayValue("Friday Night Run (moved)")).toBeTruthy();
    // The payment fields wait for the page's read, then open on it, and the next Save writes them.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    view.rerender(modal({ settings: { ...SAVED }, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Game updated.");
  });

  it("stays open with no success toast when the price write fails after the settings were written", async () => {
    const PRICE_TOAST =
      "Saved the payment settings, but couldn't update the game's price. Please try again.";
    // The host turns approval on, so the stored row is not the one the editor opened on.
    const CHANGED = { ...SAVED, requires_approval: true, updated_at: T2 };
    env.write.mockResolvedValueOnce({ kind: "written", row: CHANGED });
    env.updateGame
      .mockResolvedValueOnce({ id: "g1" })
      .mockRejectedValueOnce(new Error("connection lost"));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    // As the page does: it holds the written row from the moment it is handed it, while the Save is still out.
    env.saved.mockImplementationOnce(() => {
      view.rerender(modal({ settings: CHANGED, settingsLoaded: true, onClose: close }));
      return undefined;
    });
    fireEvent.click(screen.getByText("Require my approval to join"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PRICE_TOAST));
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(env.saved).toHaveBeenCalledWith(CHANGED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    // The page's copy is the row this Save wrote: nothing was saved somewhere else, and the fields stay as they are.
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByText(REPLACED)).toBeNull();
    expect(screen.getByText("Require my approval to join")).toBeTruthy();
    // The next Save goes over the written row and sends the price again.
    env.getSettings.mockResolvedValue(CHANGED);
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![1]).toBe(CHANGED);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ requires_approval: true });
    expect(env.updateGame).toHaveBeenCalledTimes(4);
    expect(env.updateGame.mock.calls[3]![1]).toEqual({ price: 10 });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Game updated.");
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

  it("still tells players about a new end time when the payment settings write fails", async () => {
    env.roster = [{ user_id: "host-1" }, { user_id: "player-1" }];
    env.write.mockRejectedValueOnce(new Error("connection lost"));
    const close = vi.fn();
    render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    // Two hours long now, not one.
    fireEvent.click(screen.getByRole("button", { name: "2 h" }));
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST));
    // The new end time was written with the game's own fields, so the players on the roster hear of it; the host
    // doesn't.
    expect(patch()).toMatchObject({ duration: "120 min" });
    await waitFor(() => expect(env.notify).toHaveBeenCalledTimes(1));
    expect(env.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "player-1",
        type: "game_time_changed",
        link: "/games/g1",
      }),
    );
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

/**
 * A settings write that fails may still have landed, so the page reads the settings again and the payment fields close
 * until it answers. They used to open on that answer whatever it was: the fee, methods, approval and other payment
 * values the host had typed were swapped for the stored ones without a word, and the Save the error toast asks for
 * wrote the stored ones back. Now the answer decides. The settings the fields were set from mean the write did not
 * land: the fields open as the host left them, edits typed while the Save was out included. Settings that hold what
 * was sent are that write, landed. Any others were saved somewhere else, and the form says so.
 */
describe("EditGameModal when the page's read answers after its payment settings write failed", () => {
  const CASH = {
    id: "m-cash",
    payment_type: "cashapp",
    label: "Cash App",
    username: "$host",
    is_enabled: true,
  };
  const deadlineField = () =>
    screen.getByLabelText("Payment deadline (optional)") as HTMLInputElement;

  /** The editor on the saved settings, with a write that fails, and a page that marks them unread when told. */
  function renderWithFailingWrite(close: () => void) {
    env.write.mockRejectedValueOnce(new Error("connection lost"));
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    return view;
  }

  async function saveAndFail() {
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST));
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );
    // Closed until the page's read answers.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
  }

  it("gives the host's values back when the read answers the settings they were set from, and the next Save writes them", async () => {
    env.listMethods.mockResolvedValue([VENMO, CASH]);
    const close = vi.fn();
    const view = renderWithFailingWrite(close);
    await screen.findByText("$host");
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "20" } });
    fireEvent.click(screen.getByText("Cash App"));
    fireEvent.click(screen.getByText("Require my approval to join"));
    fireEvent.change(deadlineField(), { target: { value: "2030-02-01T10:00" } });
    fireEvent.change(screen.getByDisplayValue("No auto-release"), { target: { value: "60" } });
    fireEvent.change(screen.getByDisplayValue("Put your name in the note."), {
      target: { value: "Venmo only, with your name." },
    });
    await saveAndFail();
    const sent = env.write.mock.calls[0]![0];
    expect(sent).toMatchObject({
      entry_fee: 20,
      accepted_method_ids: ["m-venmo", "m-cash"],
      payment_deadline: new Date("2030-02-01T10:00").toISOString(),
      payment_hold_minutes: 60,
      payment_instructions: "Venmo only, with your name.",
      requires_approval: true,
    });

    // The read answers the row the fields were set from: the write did not land.
    view.rerender(modal({ settings: { ...SAVED }, settingsLoaded: true, onClose: close }));
    expect(screen.getByDisplayValue("20")).toBeTruthy();
    expect(deadlineField().value).toBe("2030-02-01T10:00");
    expect(screen.getByDisplayValue("1 hour")).toBeTruthy();
    expect(screen.getByDisplayValue("Venmo only, with your name.")).toBeTruthy();
    expect(
      screen.getByText("Players send a pickup request and you approve or decline each one."),
    ).toBeTruthy();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByText(REPLACED)).toBeNull();

    // The next Save's check finds the settings it expects and sends the same values.
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![0]).toEqual(sent);
    expect(env.write.mock.calls[1]![1]).toBe(SAVED);
    expect(priceSent()).toBe(20);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Game updated.");
  });

  it("keeps a fee typed while the Save was out when the read answers the settings the fields were set from", async () => {
    let failWrite: (e: unknown) => void = () => {};
    env.write.mockImplementationOnce(() => new Promise((_resolve, reject) => (failWrite = reject)));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[0]![0]).toMatchObject({ entry_fee: 20 });
    // The payment fields stay open while the Save is out, and the host changes the fee again.
    fireEvent.change(screen.getByDisplayValue("20"), { target: { value: "30" } });
    await act(async () => failWrite(new Error("connection lost")));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST));
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByText("Require my approval to join")).toBeNull();

    // The read answers the row the fields were set from: they open on what the host last typed.
    view.rerender(modal({ settings: { ...SAVED }, settingsLoaded: true, onClose: close }));
    expect(screen.getByDisplayValue("30")).toBeTruthy();
    expect(screen.queryByDisplayValue("20")).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByText(REPLACED)).toBeNull();

    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![1]).toBe(SAVED);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 30 });
    expect(priceSent()).toBe(30);
  });

  it("keeps a fee typed while the Save was out when the read shows the failed write landed", async () => {
    let failWrite: (e: unknown) => void = () => {};
    env.write.mockImplementationOnce(() => new Promise((_resolve, reject) => (failWrite = reject)));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    env.unknown.mockImplementationOnce(() => {
      view.rerender(modal({ settings: SAVED, settingsLoaded: false, onClose: close }));
      return undefined;
    });
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(env.write).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue("20"), { target: { value: "30" } });
    await act(async () => failWrite(new Error("connection lost")));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PAYMENT_TOAST));
    await waitFor(() =>
      expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false),
    );

    // The write of 20 landed and its answer was lost; the host had typed 30 since.
    const landed = { ...SAVED, ...env.write.mock.calls[0]![0], updated_at: T2 };
    expect(landed).toMatchObject({ entry_fee: 20 });
    view.rerender(modal({ settings: landed, settingsLoaded: true, onClose: close }));
    expect(screen.getByDisplayValue("30")).toBeTruthy();
    expect(screen.queryByDisplayValue("20")).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByText(REPLACED)).toBeNull();

    env.getSettings.mockResolvedValue(landed);
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[1]![1]).toBe(landed);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 30 });
    expect(priceSent()).toBe(30);
  });

  it("opens with no notice when the read shows the failed write landed", async () => {
    const close = vi.fn();
    const view = renderWithFailingWrite(close);
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "20" } });
    await saveAndFail();
    // It landed and its answer was lost: the row holds what it sent. The API hands the deadline back in its own format.
    const landed = {
      ...SAVED,
      ...env.write.mock.calls[0]![0],
      payment_deadline: "2030-01-01T18:00:00+00:00",
      updated_at: T2,
    };
    expect(landed).toMatchObject({ entry_fee: 20 });
    view.rerender(modal({ settings: landed, settingsLoaded: true, onClose: close }));
    expect(screen.getByDisplayValue("20")).toBeTruthy();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.queryByText(REPLACED)).toBeNull();
    // The fields were set from that row, so the next Save's check finds it and writes over it.
    env.getSettings.mockResolvedValue(landed);
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[1]![1]).toBe(landed);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 20 });
  });

  it("opens on the stored row and says so when the read shows settings saved somewhere else", async () => {
    const close = vi.fn();
    const view = renderWithFailingWrite(close);
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "20" } });
    await saveAndFail();
    // Built from what the write sent, so the fee is the only value it does not hold.
    const other = { ...SAVED, ...env.write.mock.calls[0]![0], entry_fee: 25, updated_at: T2 };
    view.rerender(modal({ settings: other, settingsLoaded: true, onClose: close }));
    expect(screen.getByDisplayValue("25")).toBeTruthy();
    expect(screen.queryByDisplayValue("20")).toBeNull();
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(toast.info).toHaveBeenCalledWith(REPLACED);
    expect(screen.getByText(REPLACED)).toBeTruthy();
    env.getSettings.mockResolvedValue(other);
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(env.write.mock.calls[1]![1]).toBe(other);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 25 });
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

  it("cancels the request of each try that is let go, and the one still out when the editor closes", async () => {
    // Each try hands its request its AbortSignal (src/lib/read-retry.ts). While every request is lost, tries start at
    // 0, 8 and 24 s, and the one at 40 s lets the third go.
    vi.useFakeTimers();
    env.listMethods.mockImplementation(() => new Promise(() => {}));
    const { unmount } = render(modal({ settings: SAVED, settingsLoaded: true }));
    await advance(READ_TRY_FIRST_DEADLINE_MS + 2 * READ_TRY_MAX_DEADLINE_MS);
    const cancelled = () => env.listMethods.mock.calls.map(([signal]) => signal?.aborted);
    expect(cancelled()).toEqual([false, false, true, false]);
    unmount();
    expect(cancelled()).toEqual([true, true, true, true]);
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

/**
 * A Save goes on after its editor is closed, and still calls the page. The X stayed enabled while Cancel and Save
 * were not, so the host could close the editor, open it again on the settings from before the Save, and have the first
 * Save close the new one. Leaving the page (Back) during a Save and then its close navigated the host back to the game.
 */
describe("EditGameModal: closing while its Save is out", () => {
  const CLOSE = { name: "Close" };
  const closeButton = () => screen.getByRole("button", CLOSE) as HTMLButtonElement;

  it("disables the X while a Save is out, and enables it again when the Save ends", async () => {
    let failGameSave: (e: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failGameSave = reject)),
    );
    const close = vi.fn();
    render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    expect(closeButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", SAVE));
    expect(closeButton().disabled).toBe(true);
    fireEvent.click(closeButton());
    expect(close).not.toHaveBeenCalled();
    // The game write fails: the editor stays open and can be closed again.
    await act(async () => failGameSave(new Error("network down")));
    await waitFor(() => expect(closeButton().disabled).toBe(false));
    fireEvent.click(closeButton());
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not close the page's editor when the host left the page during the Save, and still hands it the row", async () => {
    let finishGameSave: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (finishGameSave = r)));
    const close = vi.fn();
    const view = render(modal({ settings: SAVED, settingsLoaded: true, onClose: close }));
    fireEvent.click(screen.getByRole("button", SAVE));
    view.unmount();
    await act(async () => finishGameSave({ id: "g1" }));
    await waitFor(() => expect(env.saved).toHaveBeenCalledTimes(1));
    expect(env.saved).toHaveBeenCalledWith(WRITTEN);
    // The Save ran to its end: everything was saved, and the host is told so wherever they are.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Game updated."));
    expect(priceSent()).toBe(10);
    expect(close).not.toHaveBeenCalled();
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

/** These notices are stored and pushed, and may be read on a later day, when a "Tomorrow" in them would be wrong. */
describe("EditGameModal tells players about a changed schedule, by its dates", () => {
  // Friday noon in New York. The timed game is on Saturday, 6 to 7 PM.
  const TIMED = { ...(GAME as object), date: "2026-12-19T23:00:00.000Z" };
  const ALL_DAY = {
    ...TIMED,
    allDay: true,
    date: "2026-12-19T05:00:00.000Z",
    duration: "1440 min",
  };
  type Edit = { start?: string; end?: string; toggle?: boolean };
  const close = vi.fn();
  const tz = process.env.TZ;
  beforeEach(() => {
    // The host's device is in New York: the days and times below are entered as it shows them.
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T17:00:00Z"));
    env.roster = [{ user_id: "host-1" }, { user_id: "player-1" }];
    close.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  const editor = (game: object) =>
    modal({ game, settings: SAVED, settingsLoaded: true, onClose: close });
  const edit = ({ start, end, toggle }: Edit) => {
    const [startField, endField] =
      document.querySelectorAll<HTMLInputElement>('input[type^="date"]');
    if (toggle) fireEvent.click(screen.getByRole("button", { name: "All-day event" }));
    // An all-day game is moved by its day alone.
    const value =
      start && datetimeLocalValue(start).slice(0, startField!.type === "date" ? 10 : 16);
    if (value) fireEvent.change(startField!, { target: { value } });
    if (end) fireEvent.change(endField!, { target: { value: datetimeLocalValue(end) } });
  };
  /** Saves, waits for the editor to close, and gives a notice time to go out. */
  const save = async () => {
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 0));
  };
  const sent = () => env.notify.mock.calls.map(([n]) => [n["user_id"], n["body"]]);

  it.each<[string, object, Edit, string]>([
    ["a new end", TIMED, { end: "2026-12-20T01:00:00Z" }, "New end time: Sat, Dec 19 · 8:00 PM."],
    [
      "a new start",
      TIMED,
      { start: "2026-12-19T22:00:00Z" },
      "New start time: Sat, Dec 19 · 5:00 PM.",
    ],
    [
      "another day",
      TIMED,
      { start: "2026-12-20T23:00:00Z", end: "2026-12-21T00:00:00Z" },
      "New start time: Sun, Dec 20 · 6:00 PM. New end time: Sun, Dec 20 · 7:00 PM.",
    ],
    [
      "a game made all-day",
      TIMED,
      { toggle: true },
      "Friday Night Run is now an all-day event on Sat, Dec 19.",
    ],
    [
      "a game made all-day and moved in one save",
      TIMED,
      { toggle: true, start: "2026-12-20T23:00:00Z" },
      "Friday Night Run is now an all-day event on Sun, Dec 20.",
    ],
    [
      "another day for an all-day game",
      ALL_DAY,
      { start: "2026-12-20T05:00:00Z" },
      "Friday Night Run is now an all-day event on Sun, Dec 20.",
    ],
    [
      "other days for a longer all-day game",
      { ...ALL_DAY, duration: "4320 min" },
      { start: "2026-12-25T05:00:00Z" },
      "Friday Night Run is now an all-day event starting Fri, Dec 25.",
    ],
    [
      "an all-day game given times",
      { ...TIMED, allDay: true },
      { toggle: true },
      "New start time: Sat, Dec 19 · 6:00 PM. New end time: Sat, Dec 19 · 7:00 PM.",
    ],
  ])("%s", async (_n, game, change, body) => {
    render(editor(game));
    edit(change);
    await save();
    expect(sent()).toEqual([["player-1", body]]);
  });

  it.each(["America/Los_Angeles", "Asia/Tokyo"])(
    "names the day the host picked, on a phone in %s",
    async (phone) => {
      process.env.TZ = phone;
      render(editor(ALL_DAY));
      const [day] = document.querySelectorAll<HTMLInputElement>('input[type^="date"]');
      // The form shows the game's own day, whatever day it is on the phone.
      expect(day!.value).toBe("2026-12-19");
      fireEvent.change(day!, { target: { value: "2026-12-20" } });
      await save();
      expect(sent()).toEqual([
        ["player-1", "Friday Night Run is now an all-day event on Sun, Dec 20."],
      ]);
    },
  );

  it("tells players when putting old times right moves the day they were shown", async () => {
    // Saturday 10 PM in Los Angeles, made all-day before its times were put right: the app shows New York's Sunday.
    const game = {
      ...ALL_DAY,
      date: "2026-12-20T06:00:00.000Z",
      duration: "60 min",
      timezone: "America/Los_Angeles",
    };
    render(editor(game));
    await save();
    expect(sent()).toEqual([
      ["player-1", "Friday Night Run is now an all-day event on Sat, Dec 19."],
    ]);
  });

  // Stored in whole days, as a game created all-day: 48 hours from Friday 6 PM are on three.
  it.each<[string, string, string, string]>([
    ["an evening", "60 min", "1440 min", "Today"],
    ["Friday 6 PM to Saturday 6 PM", "24 h", "2880 min", "Tomorrow"],
    ["Friday 6 PM to Sunday 6 PM", "2880 min", "4320 min", "Sun, Dec 20"],
    ["Friday 6 PM to Sunday 5 PM", "2820 min", "4320 min", "Sun, Dec 20"],
  ])("keeps the days of %s made all-day, however often it is saved", async (_n, was, is, ends) => {
    const game = { ...TIMED, date: "2026-12-18T23:00:00.000Z", duration: was };
    const view = render(editor(game));
    // The first save stores the game but not its payment settings, so the form stays open on the stored game.
    env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
    edit({ toggle: true });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(sent()).toHaveLength(1));
    const saved = { ...game, allDay: true, duration: is };
    expect(formatGameEnds(saved)).toBe(ends);
    view.rerender(editor(saved));
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", SAVE).disabled).toBe(false),
    );
    await save();
    const stored = env.updateGame.mock.calls.map(([, p]) => (p as { duration?: string }).duration);
    expect(stored.filter(Boolean)).toEqual([is, is]);
    const day = `${ends === "Today" ? "on" : "starting"} Fri, Dec 18`;
    expect(sent()).toEqual([["player-1", `Friday Night Run is now an all-day event ${day}.`]]);
  });

  it.each([
    ["an all-day game", ALL_DAY],
    ["a timed game of 48 hours", { ...TIMED, duration: "2880 min" }],
  ])("keeps the length of %s", async (_n, game) => {
    render(editor(game));
    await save();
    expect(env.updateGame.mock.calls[0]![1]).toMatchObject({ duration: game.duration });
  });

  it.each<[string, object, Edit]>([
    ["the times are the same", { ...TIMED, date: "2026-12-19T23:00:30.000Z" }, {}],
    ["the day is the same", ALL_DAY, {}],
    ["only an all-day game's clock time changes", ALL_DAY, { start: "2026-12-19T14:00:00Z" }],
    [
      "only the clock time of a Friday 6 PM to Saturday 2 PM game made all-day changes",
      { ...TIMED, allDay: true, date: "2026-12-18T23:00:00.000Z", duration: "1200 min" },
      { start: "2026-12-18T05:00:00Z" },
    ],
  ])("says nothing when %s", async (_n, game, change) => {
    render(editor(game));
    edit(change);
    await save();
    expect(sent()).toEqual([]);
  });

  // The page goes back to the stored game (undoOnError), which has the new schedule when only the save's answer was lost.
  describe("when the first save fails", () => {
    const failFirst = async (game: object, change: Edit, stored: object) => {
      const view = render(editor(game));
      env.updateGame.mockRejectedValueOnce(new Error("Failed to fetch"));
      edit(change);
      fireEvent.click(screen.getByRole("button", SAVE));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(env.updateGame).toHaveBeenCalledWith("g1", expect.anything(), { undoOnError: true });
      view.rerender(editor({ ...game, ...stored }));
      await waitFor(() =>
        expect(screen.getByRole<HTMLButtonElement>("button", SAVE).disabled).toBe(false),
      );
    };
    const END = "2026-12-20T01:00:00.000Z";
    const MOVED = "2026-12-20T05:00:00.000Z";

    it.each<[string, object, Edit, object, string]>([
      ["a new end", TIMED, { end: END }, {}, "New end time: Sat, Dec 19 · 8:00 PM."],
      [
        "a new end whose save landed",
        TIMED,
        { end: END },
        { endsAt: END },
        "New end time: Sat, Dec 19 · 8:00 PM.",
      ],
      [
        "another day whose save landed, for an all-day game",
        ALL_DAY,
        { start: MOVED },
        { date: MOVED },
        "Friday Night Run is now an all-day event on Sun, Dec 20.",
      ],
    ])("still tells them about %s on the next try", async (_n, game, change, stored, body) => {
      await failFirst(game, change, stored);
      expect(sent()).toEqual([]);
      await save();
      expect(sent()).toEqual([["player-1", body]]);
    });

    it("tells them once when the next try saves the game but not its payment settings", async () => {
      await failFirst(TIMED, { end: END }, { endsAt: END });
      env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
      fireEvent.click(screen.getByRole("button", SAVE));
      await waitFor(() => expect(sent()).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByRole<HTMLButtonElement>("button", SAVE).disabled).toBe(false),
      );
      expect(close).not.toHaveBeenCalled();
      await save();
      expect(sent()).toHaveLength(1);
    });

    it("says nothing when the host puts the day back", async () => {
      await failFirst(ALL_DAY, { start: MOVED }, { date: MOVED });
      edit({ start: "2026-12-19T05:00:00Z" });
      await save();
      expect(sent()).toEqual([]);
    });
  });
});

/**
 * A game made all-day used to keep its old start and end, so its sign-ups closed at the old time. It is stored exactly
 * like one created all-day: from midnight in the game's zone, in whole days.
 */
describe("EditGameModal stores an all-day game like one created all-day", () => {
  const NY = "America/New_York";
  const tz = process.env.TZ;
  const close = vi.fn();
  beforeEach(() => {
    env.roster = [{ user_id: "host-1" }, { user_id: "player-1" }];
    close.mockClear();
  });
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  const open = (game: object) =>
    render(
      modal({
        game: { ...(GAME as object), timezone: NY, ...game },
        settings: SAVED,
        settingsLoaded: true,
        onClose: close,
      }),
    );
  const toggle = () => fireEvent.click(screen.getByRole("button", { name: "All-day event" }));
  const fields = () => [...document.querySelectorAll<HTMLInputElement>('input[type^="date"]')];
  const save = async () => {
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(close).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 0));
    const changes = env.updateGame.mock.calls[0]![1] as Record<string, unknown>;
    const { date, duration, endsAt, allDay } = changes;
    return { date, duration, endsAt, allDay };
  };
  /** What the create form stores for these days. */
  const created = (startDate: string, endDate: string, zone = NY) => {
    const plan = whenRangeToPlan(
      { startDate, endDate, startTime: "00:00", endTime: "00:00", allDay: true },
      zone,
    );
    return {
      date: plan.startIso,
      duration: `${plan.durationMin} min`,
      endsAt: plan.endIso,
      allDay: true,
    };
  };

  const MADE_ALL_DAY: [string, object, [string, string, string?]][] = [
    [
      "an evening",
      { date: "2030-06-07T22:00:00.000Z", endsAt: "2030-06-07T23:30:00.000Z" },
      ["2030-06-07", "2030-06-07"],
    ],
    [
      "one that runs past midnight",
      { date: "2030-06-08T01:00:00.000Z", endsAt: "2030-06-08T05:00:00.000Z" },
      ["2030-06-07", "2030-06-07"],
    ],
    [
      "one over two days",
      { date: "2030-06-07T22:00:00.000Z", endsAt: "2030-06-08T21:00:00.000Z" },
      ["2030-06-07", "2030-06-08"],
    ],
    [
      "one over the night the clocks go back",
      { date: "2030-11-02T22:00:00.000Z", endsAt: "2030-11-03T23:00:00.000Z" },
      ["2030-11-02", "2030-11-03"],
    ],
    [
      "one on the day the clocks go forward",
      { date: "2030-03-10T22:00:00.000Z", endsAt: "2030-03-10T23:00:00.000Z" },
      ["2030-03-10", "2030-03-10"],
    ],
    [
      "one in Los Angeles",
      {
        timezone: "America/Los_Angeles",
        date: "2030-06-08T04:00:00.000Z",
        endsAt: "2030-06-08T06:00:00.000Z",
      },
      ["2030-06-07", "2030-06-07", "America/Los_Angeles"],
    ],
    [
      "one without a zone",
      { timezone: null, date: "2030-06-07T22:00:00.000Z", endsAt: "2030-06-07T23:30:00.000Z" },
      ["2030-06-07", "2030-06-07"],
    ],
  ];
  // The days are the game's, whatever zone the host's phone is in.
  for (const phone of [NY, "America/Los_Angeles", "Asia/Tokyo"]) {
    it.each(MADE_ALL_DAY)(`%s, on a phone in ${phone}`, async (_n, game, [first, last, zone]) => {
      process.env.TZ = phone;
      open(game);
      toggle();
      expect(fields().slice(0, 2)).toMatchObject([
        { type: "date", value: first },
        { type: "date", value: last, disabled: true },
      ]);
      expect(await save()).toEqual(created(first, last, zone));
      expect(env.notify).toHaveBeenCalledTimes(1);
    });
  }

  it("keeps a game created all-day as it is, and tells nobody", async () => {
    process.env.TZ = "Asia/Tokyo";
    const game = created("2030-11-02", "2030-11-03");
    open(game);
    expect(await save()).toEqual(game);
    expect(env.notify).not.toHaveBeenCalled();
  });

  it("puts a game right that still has its old times, and tells nobody", async () => {
    open({
      allDay: true,
      date: "2030-06-07T22:00:00.000Z",
      duration: "90 min",
      endsAt: "2030-06-07T23:30:00.000Z",
    });
    expect(await save()).toEqual(created("2030-06-07", "2030-06-07"));
    expect(env.notify).not.toHaveBeenCalled();
  });

  it("moves all its days when the first one is changed", async () => {
    process.env.TZ = "America/Los_Angeles";
    open(created("2030-06-07", "2030-06-08"));
    fireEvent.change(fields()[0]!, { target: { value: "2030-06-14" } });
    expect(fields()[1]!.value).toBe("2030-06-15");
    expect(await save()).toEqual(created("2030-06-14", "2030-06-15"));
    expect(env.notify).toHaveBeenCalledTimes(1);
  });

  it("asks for a day instead of saving without one", async () => {
    open(created("2030-06-07", "2030-06-07"));
    fireEvent.change(fields()[0]!, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", SAVE));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Pick a start date."));
    expect(env.updateGame).not.toHaveBeenCalled();
  });

  it("gives a game its times back on the day that was picked", async () => {
    process.env.TZ = NY;
    open({ date: "2030-06-07T22:00:00.000Z", endsAt: "2030-06-07T23:30:00.000Z" });
    toggle();
    fireEvent.change(fields()[0]!, { target: { value: "2030-06-08" } });
    toggle();
    expect(fields().slice(0, 2)).toMatchObject([
      { type: "datetime-local", value: "2030-06-08T18:00" },
      { type: "datetime-local", value: "2030-06-08T19:30" },
    ]);
    expect(await save()).toEqual({
      date: "2030-06-08T22:00:00.000Z",
      duration: "90 min",
      endsAt: "2030-06-08T23:30:00.000Z",
      allDay: false,
    });
  });

  it("goes from all-day to a timed game", async () => {
    process.env.TZ = NY;
    open(created("2030-06-07", "2030-06-07"));
    toggle();
    fireEvent.change(fields()[0]!, { target: { value: "2030-06-07T18:00" } });
    fireEvent.change(fields()[1]!, { target: { value: "2030-06-07T20:00" } });
    expect(await save()).toEqual({
      date: "2030-06-07T22:00:00.000Z",
      duration: "120 min",
      endsAt: "2030-06-08T00:00:00.000Z",
      allDay: false,
    });
  });
});
