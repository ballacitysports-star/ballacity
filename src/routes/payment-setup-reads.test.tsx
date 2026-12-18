// @vitest-environment jsdom
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * /games/:id/payment-setup when a read fails. The form starts from the host's saved settings and Save sends every
 * field back (upsertGamePaymentSettings), so a failed read must never leave the form on its defaults: those overwrote
 * the saved methods, deadline, refund terms and instructions, and turned host approval off. And a failed game lookup
 * must not read as "Game not found" for the host's own live game. Both are now tried again until they answer
 * (src/lib/read-retry.ts). The host's payment methods and PayPal connection are read on their own: the page opens
 * without the part whose read failed, which says it is trying again, and that part writes nothing until it is read.
 * Rendered, with the stores stubbed.
 */
const GAME = { id: "g1", title: "Friday Night Run", price: 0, cancelCutoffMin: 120 };
const SAVED = {
  id: "s1",
  game_id: "g1",
  host_id: "host-1",
  entry_fee: 0,
  accepted_method_ids: ["m-venmo"],
  payment_deadline: null,
  refund_rule: "cutoff",
  late_refund_pct: 0,
  refund_policy: "Rain-outs are refunded in full.",
  payment_instructions: null,
  requires_approval: true,
  created_at: "2026-12-01T09:00:00.000001+00:00",
  updated_at: "2026-12-06T17:42:20.123456+00:00",
};
const PAYPAL = { host_id: "host-1", merchant_id: "ABC123DEF456G", email: null, connected_at: "" };

const env = vi.hoisted(() => ({
  user: { id: "host-1" } as { id: string } | null,
  hosted: [] as unknown[],
  loader: { gameId: "g1", game: null as unknown },
  navigate: vi.fn(),
  fetchGame: vi.fn(),
  listMethods: vi.fn(),
  getSettings: vi.fn(),
  getPayPal: vi.fn(),
  // saveGamePaymentSettingsIfUnchanged: the settings sent, and the row they may be written over (null: none).
  write: vi.fn(
    async (_input: Record<string, unknown>, _readFrom: unknown): Promise<unknown> => undefined,
  ),
  // updateHostedGame: the game and the patch (its listed price, once its settings are written).
  updateGame: vi.fn(async (_id: string, _patch: Record<string, unknown>): Promise<unknown> => ({})),
  // For the real getMyGamePaymentSettings: who the session read says is signed in (null: the read failed), and the
  // settings row the database holds.
  sessionUserId: "host-1" as string | null,
  row: null as unknown,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useLoaderData: () => env.loader,
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/components/layout/RouteFallback", () => ({
  FALLBACK_ACTION_CLASS: "",
  RouteFallback: ({ title, message }: { title: string; message: string }) => (
    <div>
      <h1>{title}</h1>
      <p>{message}</p>
    </div>
  ),
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/sample-data", () => ({ GAMES: [] }));
vi.mock("@/lib/hosted-games-store", () => ({
  useHostedGames: () => env.hosted,
  fetchHostedGame: env.fetchGame,
  updateHostedGame: env.updateGame,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.sessionUserId }));
vi.mock("@/integrations/supabase/client", () => {
  const b: Record<string, unknown> = {
    select: () => b,
    eq: () => b,
    abortSignal: () => b,
    maybeSingle: async () => ({ data: env.row, error: null }),
  };
  return { supabase: { from: () => b } };
});
vi.mock("@/lib/payments", () => ({
  listMyPaymentMethods: env.listMethods,
  getMyGamePaymentSettings: env.getSettings,
  getMyPayPalAccount: env.getPayPal,
  saveGamePaymentSettingsIfUnchanged: env.write,
  saveMyPayPalAccount: vi.fn(),
  disconnectMyPayPalAccount: vi.fn(),
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo" }),
}));
vi.mock("@/components/LegalNotice", () => ({ LegalNotice: () => null }));
vi.mock("@/components/RefundPolicyFields", () => ({ RefundPolicyFields: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { Route } = await import("@/routes/games.$gameId.payment-setup");
const { toast } = await import("sonner");
const { READ_RETRY_FIRST_MS, READ_TRY_FIRST_DEADLINE_MS, READ_TRY_MAX_DEADLINE_MS } =
  await import("@/lib/read-retry");
const realPayments = await vi.importActual<typeof import("@/lib/payments")>("@/lib/payments");
const SetupPage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const SETTINGS_RETRYING = "Couldn't load this game's payment settings yet. Trying again…";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const PAYPAL_RETRYING = "Couldn't load your PayPal connection yet. Trying again…";
const GAME_RETRYING = "Couldn't load this game yet. Trying again…";
const SAVE = { name: "Save payment settings" };
const SAVE_FAILED = "Couldn't save your payment settings. Please try again.";
const PRICE_FAILED =
  "Saved the payment settings, but couldn't update the game's price. Please try again.";
const TO_GAME_1 = { to: "/games/$gameId", params: { gameId: "g1" } };

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const status = () => screen.queryByRole("status")?.textContent ?? null;
const statuses = () => screen.queryAllByRole("status").map((e) => e.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  env.user = { id: "host-1" };
  env.hosted = [GAME];
  env.loader = { gameId: "g1", game: null };
  env.navigate.mockReset();
  env.fetchGame.mockReset();
  env.listMethods.mockReset();
  env.listMethods.mockResolvedValue([
    { id: "m-venmo", payment_type: "venmo", label: "Venmo", username: "@host", is_enabled: true },
  ]);
  env.getSettings.mockReset();
  env.getSettings.mockResolvedValue(SAVED);
  env.getPayPal.mockReset();
  env.getPayPal.mockResolvedValue(PAYPAL);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  env.write.mockReset();
  env.write.mockImplementation(async () => ({
    kind: "written",
    row: { ...SAVED, updated_at: "2026-12-06T17:50:01.654321+00:00" },
  }));
  env.updateGame.mockReset();
  env.updateGame.mockResolvedValue({ id: "g1" });
  env.sessionUserId = "host-1";
  env.row = null;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("payment setup: the settings read", () => {
  it("shows no form and no Save while the read fails, says it is trying again, and writes nothing", async () => {
    env.getSettings.mockRejectedValue(new Error("504 PGRST003"));
    render(<SetupPage />);
    expect(status()).toBe("Loading…");
    await advance(0);
    expect(status()).toBe(SETTINGS_RETRYING);
    expect(screen.queryByRole("button", SAVE)).toBeNull();
    // Not the approval switch on its default (off), and not "Connect PayPal" for a connected account.
    expect(screen.queryByText("Require my approval to join")).toBeNull();
    expect(screen.queryByText("Connect PayPal")).toBeNull();
    await advance(READ_RETRY_FIRST_MS * 4);
    expect(env.getSettings.mock.calls.length).toBeGreaterThan(1);
    expect(screen.queryByRole("button", SAVE)).toBeNull();
    expect(env.write).not.toHaveBeenCalled();
  });

  it("opens on the saved settings once a retry answers, and Save keeps approval on", async () => {
    env.getSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<SetupPage />);
    await advance(0);
    expect(status()).toBe(SETTINGS_RETRYING);
    await advance(READ_RETRY_FIRST_MS);
    expect(status()).toBeNull();
    expect(screen.getByText("Connected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      game_id: "g1",
      accepted_method_ids: ["m-venmo"],
      refund_policy: "Rain-outs are refunded in full.",
      requires_approval: true,
    });
  });

  it("opens without the methods and PayPal parts whose reads failed, and Save keeps the saved methods", async () => {
    env.listMethods.mockRejectedValueOnce(new Error("Failed to fetch"));
    env.getPayPal.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<SetupPage />);
    await advance(0);
    // The settings answered: the form and Save are there. The two parts that failed say so, and offer nothing to write.
    expect(screen.getByRole("button", SAVE)).toBeTruthy();
    expect(statuses()).toEqual([PAYPAL_RETRYING, METHODS_RETRYING]);
    expect(screen.queryByText("Connect PayPal")).toBeNull();
    expect(screen.queryByText("Disconnect")).toBeNull();
    expect(screen.queryByText("No payment methods yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      accepted_method_ids: ["m-venmo"],
      requires_approval: true,
    });
  });

  it("shows each part once its read answers, without reading the settings again", async () => {
    env.listMethods.mockRejectedValueOnce(new Error("Failed to fetch"));
    env.getPayPal.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<SetupPage />);
    await advance(0);
    expect(statuses()).toHaveLength(2);
    await advance(READ_RETRY_FIRST_MS);
    expect(statuses()).toEqual([]);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Venmo")).toBeTruthy();
    expect(env.getSettings).toHaveBeenCalledTimes(1);
  });

  it("does not offer 'Connect PayPal' when the PayPal read cannot tell who is signed in", async () => {
    // The real getMyPayPalAccount, whose session read fails first (getCurrentUserId answers null), then answers.
    env.getPayPal.mockImplementation(realPayments.getMyPayPalAccount);
    env.sessionUserId = null;
    env.row = PAYPAL;
    render(<SetupPage />);
    await advance(0);
    expect(screen.getByRole("button", SAVE)).toBeTruthy();
    expect(statuses()).toEqual([PAYPAL_RETRYING]);
    expect(screen.queryByText("Connect PayPal")).toBeNull();
    env.sessionUserId = "host-1";
    await advance(READ_RETRY_FIRST_MS);
    expect(statuses()).toEqual([]);
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("does not take a read that cannot tell who is signed in as 'no settings'", async () => {
    // The real getMyGamePaymentSettings, whose session read fails first (getCurrentUserId answers null), then answers.
    env.getSettings.mockImplementation(realPayments.getMyGamePaymentSettings);
    env.sessionUserId = null;
    env.row = SAVED;
    render(<SetupPage />);
    await advance(0);
    expect(status()).toBe(SETTINGS_RETRYING);
    expect(screen.queryByRole("button", SAVE)).toBeNull();
    env.sessionUserId = "host-1";
    await advance(READ_RETRY_FIRST_MS);
    expect(status()).toBeNull();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      accepted_method_ids: ["m-venmo"],
      requires_approval: true,
    });
  });

  it("keeps the open form and the host's edits when the auth store hands out a new user object for the same host", async () => {
    const view = render(<SetupPage />);
    await advance(0);
    const reads = env.getSettings.mock.calls.length;
    // The host turns approval off (saved on), then the auth store replaces the user object.
    fireEvent.click(screen.getByText("Require my approval to join"));
    env.user = { id: "host-1" };
    view.rerender(<SetupPage />);
    expect(status()).toBeNull();
    await advance(0);
    expect(env.getSettings.mock.calls.length).toBe(reads);
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({ requires_approval: false });
  });

  it("opens on the defaults, approval on, when the read answers that the game has no settings", async () => {
    // A game with no settings row requires approval on the server and in the game editor; the switch here starts on too.
    env.getSettings.mockResolvedValue(null);
    render(<SetupPage />);
    await advance(0);
    expect(status()).toBeNull();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      accepted_method_ids: [],
      requires_approval: true,
    });
  });
});

describe("payment setup: a switch to another game", () => {
  it("starts every field on the defaults when the next game's read answers that it has no settings", async () => {
    // The same form stays mounted when the route's game changes; the last game's fields must not be saved onto this one.
    const OTHER = { id: "g2", title: "Sunday Pickup", price: 0, cancelCutoffMin: 120 };
    env.hosted = [GAME, OTHER];
    env.getSettings.mockReset();
    env.getSettings.mockImplementation(async (gameId: string) => (gameId === "g1" ? SAVED : null));
    const view = render(<SetupPage />);
    await advance(0);
    env.loader = { gameId: "g2", game: null };
    view.rerender(<SetupPage />);
    await advance(0);
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    // The next game has no row, so its settings are only created: never written over the last game's row.
    expect(env.write.mock.calls[0]![1]).toBeNull();
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      game_id: "g2",
      entry_fee: 0,
      accepted_method_ids: [],
      payment_deadline: null,
      refund_policy: null,
      payment_instructions: null,
      requires_approval: true,
    });
  });
});

/**
 * Save writes only over the row the form was set from (saveGamePaymentSettingsIfUnchanged). Before, it wrote over
 * whatever was stored: settings saved on another tab or device while this page was open were lost without a word.
 */
describe("payment setup: Save writes only over the settings it read", () => {
  const CHANGED =
    "This game's payment settings were just saved somewhere else, so yours weren't saved. The form now shows them: check them and save again.";
  const fee = () => screen.getByRole("spinbutton") as HTMLInputElement;

  it("sends the row the form was set from, as read", async () => {
    render(<SetupPage />);
    await advance(0);
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![1]).toBe(SAVED);
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });

  it("sends null, so the row is only created, when the read answered that the game has none", async () => {
    env.getSettings.mockResolvedValue(null);
    render(<SetupPage />);
    await advance(0);
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write.mock.calls[0]![1]).toBeNull();
  });

  it("when they were saved somewhere else: says so, stays, reads only the settings again and shows them", async () => {
    const newer = { ...SAVED, entry_fee: 12, updated_at: "2026-12-06T17:55:00.000002+00:00" };
    render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "7" } });
    env.write.mockResolvedValueOnce({ kind: "changed" });
    env.getSettings.mockResolvedValue(newer);
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(toast.error).toHaveBeenCalledWith(CHANGED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
    // Nothing was written, so the game's price stays with the settings it has.
    expect(env.updateGame).not.toHaveBeenCalled();
    // The settings are read again (and only they): the form shows the newer fee, not the one typed over the old.
    expect(env.getSettings).toHaveBeenCalledTimes(2);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
    expect(env.getPayPal).toHaveBeenCalledTimes(1);
    expect(fee().value).toBe("12");
    // The next Save goes over the newer row.
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![1]).toBe(newer);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 12 });
  });

  it("keeps the form and the host's edits when the write fails, with no read again", async () => {
    render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "7" } });
    env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(env.navigate).not.toHaveBeenCalled();
    expect(env.updateGame).not.toHaveBeenCalled();
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    expect(fee().value).toBe("7");
  });

  it("saves on the next Save after a write that failed, over the same row read", async () => {
    render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "7" } });
    env.write.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    // The failed write may have landed (its answer lost); the helper answers `written` when the row holds this save.
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![1]).toBe(SAVED);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ entry_fee: 7 });
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(env.navigate).toHaveBeenCalledTimes(1);
  });

  it("sends one write for two Saves fired before the first is answered", async () => {
    let answer: (v: unknown) => void = () => {};
    env.write.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    render(<SetupPage />);
    await advance(0);
    const form = screen.getByRole("button", SAVE).closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    await act(async () => answer({ kind: "written", row: SAVED }));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });
});

/**
 * The game's listed price (hosted_games.price) is its entry fee: cards, the feed's Free/Paid filter and the approval
 * notice read it, while players are charged the fee the settings hold. Save here wrote the settings alone, so the two
 * drifted apart. Once the settings are written, the price goes to the game too, as the game editor does.
 */
describe("payment setup: Save sets the game's price to the fee", () => {
  const fee = () => screen.getByRole("spinbutton") as HTMLInputElement;
  const saveButton = () => screen.getByRole("button", SAVE) as HTMLButtonElement;

  it("writes the price from the fee once the settings are written, then says so and opens the game", async () => {
    let priceAnswer: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (priceAnswer = r)));
    render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "15" } });
    fireEvent.click(saveButton());
    await advance(0);
    expect(env.write.mock.calls[0]![0]).toMatchObject({ game_id: "g1", entry_fee: 15 });
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 15 });
    expect(env.write.mock.invocationCallOrder[0]!).toBeLessThan(
      env.updateGame.mock.invocationCallOrder[0]!,
    );
    // Not done until the price is written.
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
    await act(async () => priceAnswer({ id: "g1" }));
    await advance(0);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });

  it("when the price write fails: says so, stays on the form, and the next Save sends both again", async () => {
    const written = { ...SAVED, entry_fee: 15, updated_at: "2026-12-06T17:50:01.654321+00:00" };
    env.write.mockReset();
    env.write.mockResolvedValue({ kind: "written", row: written });
    env.updateGame.mockRejectedValueOnce(new Error("connection lost"));
    render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "15" } });
    fireEvent.click(saveButton());
    await advance(0);
    expect(toast.error).toHaveBeenCalledWith(PRICE_FAILED);
    expect(toast.error).not.toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(false);
    expect(fee().value).toBe("15");
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(saveButton());
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(2);
    // Over the row the first Save wrote: the one the form was set from would now read as saved somewhere else.
    expect(env.write.mock.calls[1]![1]).toBe(written);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ game_id: "g1", entry_fee: 15 });
    expect(env.updateGame).toHaveBeenCalledTimes(2);
    expect(env.updateGame.mock.calls[1]).toEqual(["g1", { price: 15 }]);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });

  it("still opens the game after a Save in StrictMode, which mounts the form twice", async () => {
    render(
      <StrictMode>
        <SetupPage />
      </StrictMode>,
    );
    await advance(0);
    fireEvent.click(saveButton());
    await advance(0);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 0 });
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });

  // The page asks again where the host is once the price is written: they can leave while it is out, after the
  // settings answer found them still on the form.
  async function saveThenLeaveDuringPrice(
    leave: (view: ReturnType<typeof render>) => void | Promise<void>,
  ) {
    let priceAnswer: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (priceAnswer = r)));
    const view = render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "15" } });
    fireEvent.click(saveButton());
    await advance(0);
    // The settings answered while the host was still on the form; only the price write is out.
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 15 });
    expect(toast.success).not.toHaveBeenCalled();
    await leave(view);
    await advance(0);
    await act(async () => priceAnswer({ id: "g1" }));
    await advance(0);
  }

  it("when the host leaves while the price write is out: says the settings are saved, and moves no one", async () => {
    await saveThenLeaveDuringPrice((view) => view.unmount());
    expect(env.navigate).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("when the page moves to another game while the price write is out: says nothing, and leaves its form alone", async () => {
    const OTHER = { id: "g2", title: "Sunday Pickup", price: 0, cancelCutoffMin: 120 };
    env.hosted = [GAME, OTHER];
    env.getSettings.mockReset();
    env.getSettings.mockImplementation(async (gameId: string) =>
      gameId === "g1" ? SAVED : { ...SAVED, id: "s2", game_id: "g2", entry_fee: 4 },
    );
    await saveThenLeaveDuringPrice(async (view) => {
      env.loader = { gameId: "g2", game: null };
      view.rerender(<SetupPage />);
      await advance(0);
      fireEvent.change(fee(), { target: { value: "9" } });
    });
    expect(env.navigate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText("Sunday Pickup")).toBeTruthy();
    expect(fee().value).toBe("9");
    expect(env.getSettings.mock.calls.map((c) => c[0])).toEqual(["g1", "g2"]);
  });
});

/**
 * The same form stays mounted when the route's game changes. A Save sent for one game and answered after the page moved
 * to another must not reset that game's form, read its settings again, or make the row it was read from the first
 * game's (its next Save would then go over the wrong row).
 */
describe("payment setup: a Save answered after a switch to another game", () => {
  const OTHER = { id: "g2", title: "Sunday Pickup", price: 0, cancelCutoffMin: 120 };
  const OTHER_SAVED = {
    ...SAVED,
    id: "s2",
    game_id: "g2",
    entry_fee: 4,
    updated_at: "2026-12-06T18:01:00.000003+00:00",
  };
  const fee = () => screen.getByRole("spinbutton") as HTMLInputElement;

  async function saveThenSwitch(answer: unknown) {
    env.hosted = [GAME, OTHER];
    env.getSettings.mockReset();
    env.getSettings.mockImplementation(async (gameId: string) =>
      gameId === "g1" ? SAVED : OTHER_SAVED,
    );
    let reply: (v: unknown) => void = () => {};
    env.write.mockImplementationOnce(() => new Promise((r) => (reply = r)));
    const view = render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    env.loader = { gameId: "g2", game: null };
    view.rerender(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "9" } });
    await act(async () => reply(answer));
    await advance(0);
    return view;
  }

  it("on `changed`: keeps the shown game's form and edits, reads nothing again, and says the save failed", async () => {
    await saveThenSwitch({ kind: "changed" });
    expect(env.getSettings.mock.calls.map((c) => c[0])).toEqual(["g1", "g2"]);
    expect(fee().value).toBe("9");
    expect(toast.error).toHaveBeenCalledWith(
      "Couldn't save your payment settings. Please try again.",
    );
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining("saved somewhere else"));
    expect(env.updateGame).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("on `written`: prices the game it saved, and leaves the host on the shown game's form", async () => {
    await saveThenSwitch({
      kind: "written",
      row: { ...SAVED, entry_fee: 6, updated_at: "2026-12-06T18:02:00.000004+00:00" },
    });
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    // Not taken to the first game's page, and no "Settings saved" over the other game's form.
    expect(env.navigate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText("Sunday Pickup")).toBeTruthy();
    expect(fee().value).toBe("9");
    expect(env.getSettings.mock.calls.map((c) => c[0])).toEqual(["g1", "g2"]);
    expect((screen.getByRole("button", SAVE) as HTMLButtonElement).disabled).toBe(false);
  });

  it("on `written` with a price write that fails: says so, and leaves the shown game's form alone", async () => {
    env.updateGame.mockRejectedValueOnce(new Error("connection lost"));
    await saveThenSwitch({
      kind: "written",
      row: { ...SAVED, entry_fee: 6, updated_at: "2026-12-06T18:02:00.000004+00:00" },
    });
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    expect(toast.error).toHaveBeenCalledWith(PRICE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
    expect(fee().value).toBe("9");
  });

  it("on `written`: the shown game's next Save still goes over its own row", async () => {
    await saveThenSwitch({
      kind: "written",
      row: { ...SAVED, updated_at: "2026-12-06T18:02:00.000004+00:00" },
    });
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(2);
    expect(env.write.mock.calls[1]![0]).toMatchObject({ game_id: "g2", entry_fee: 9 });
    expect(env.write.mock.calls[1]![1]).toBe(OTHER_SAVED);
  });

  it("on `written`, with the page back on the saved game before its price is written: says so and opens that game", async () => {
    // The page asks where the host is again once the price is written: by then they can be back on the saved game,
    // after its settings answered on the other game's form.
    const written = { ...SAVED, entry_fee: 6, updated_at: "2026-12-06T18:02:00.000004+00:00" };
    let priceAnswer: (v: unknown) => void = () => {};
    env.updateGame.mockImplementationOnce(() => new Promise((r) => (priceAnswer = r)));
    const view = await saveThenSwitch({ kind: "written", row: written });
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    expect(toast.success).not.toHaveBeenCalled();
    // The settings write landed, so the form shown again on this game reads the fee it sent.
    env.getSettings.mockImplementation(async (gameId: string) =>
      gameId === "g1" ? written : OTHER_SAVED,
    );
    env.loader = { gameId: "g1", game: null };
    view.rerender(<SetupPage />);
    await advance(0);
    expect(screen.getByText("Friday Night Run")).toBeTruthy();
    expect(fee().value).toBe("6");
    expect(env.getSettings.mock.calls.map((c) => c[0])).toEqual(["g1", "g2", "g1"]);
    await act(async () => priceAnswer({ id: "g1" }));
    await advance(0);
    // The form on screen is this game's again: the Save ends as one made on it does, not as one answered elsewhere.
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(toast.error).not.toHaveBeenCalled();
    expect(env.navigate).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith(TO_GAME_1);
  });
});

/**
 * A Save goes on after the host leaves payment setup (Back, a tab, or a game the page has to look up first). Its
 * answer came back to a form no longer on screen: it took the host to the game's page from wherever they were, or said
 * the form now showed newer settings. A save that landed is still reported, as no other form is on screen to take it
 * for; the host just stays where they went.
 */
describe("payment setup: a Save answered after the form has gone", () => {
  const fee = () => screen.getByRole("spinbutton") as HTMLInputElement;

  async function saveThenLeave(answer: unknown, leave: (view: ReturnType<typeof render>) => void) {
    let reply: (v: unknown) => void = () => {};
    env.write.mockImplementationOnce(() => new Promise((r) => (reply = r)));
    const view = render(<SetupPage />);
    await advance(0);
    fireEvent.change(fee(), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    leave(view);
    await advance(0);
    await act(async () => reply(answer));
    await advance(0);
  }
  const unmount = (view: ReturnType<typeof render>) => view.unmount();
  // The next game is not in the live list, so the page shows "Loading…" while it is looked up.
  const toUnheldGame = (view: ReturnType<typeof render>) => {
    env.fetchGame.mockImplementation(() => new Promise(() => {}));
    env.loader = { gameId: "g2", game: null };
    view.rerender(<SetupPage />);
  };
  const WRITTEN = {
    kind: "written",
    row: { ...SAVED, entry_fee: 6, updated_at: "2026-12-06T18:02:00.000004+00:00" },
  };

  it("on `written` after the page went away: prices the game, says the settings are saved, and moves no one", async () => {
    await saveThenLeave(WRITTEN, unmount);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    expect(env.navigate).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("on `written` after a switch to a game being looked up: prices the game, says the settings are saved, and moves no one", async () => {
    await saveThenLeave(WRITTEN, toUnheldGame);
    expect(status()).toBe("Loading…");
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    expect(env.navigate).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Settings saved");
  });

  it("on `written` after the looked-up game's form opened: prices the game, says nothing over that form, and moves no one", async () => {
    const OTHER = { id: "g2", title: "Sunday Pickup", price: 0, cancelCutoffMin: 120 };
    env.getSettings.mockImplementation(async (gameId: string) =>
      gameId === "g1" ? SAVED : { ...SAVED, id: "s2", game_id: "g2", entry_fee: 4 },
    );
    await saveThenLeave(WRITTEN, (view) => {
      // The next game is not in the live list: the page looks it up, then opens a new form for it.
      env.fetchGame.mockImplementation(async () => OTHER);
      env.loader = { gameId: "g2", game: null };
      view.rerender(<SetupPage />);
    });
    expect(screen.getByText("Sunday Pickup")).toBeTruthy();
    expect(env.updateGame).toHaveBeenCalledTimes(1);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    // "Settings saved" over g2's form would read as g2's.
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
    expect(fee().value).toBe("4");
  });

  it("on `written` after the page went away, with a price write that fails: says so, and moves no one", async () => {
    env.updateGame.mockRejectedValueOnce(new Error("connection lost"));
    await saveThenLeave(WRITTEN, unmount);
    expect(env.updateGame).toHaveBeenCalledWith("g1", { price: 6 });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(PRICE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("on `changed` after the page went away: says the save failed, not that a form shows the newer settings", async () => {
    await saveThenLeave({ kind: "changed" }, toUnheldGame);
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining("saved somewhere else"));
    expect(env.getSettings).toHaveBeenCalledTimes(1);
    expect(env.updateGame).not.toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
  });
});

describe("payment setup: the game lookup", () => {
  it("does not take a failed lookup as 'Game not found': it says it is trying again and asks again", async () => {
    env.hosted = [];
    env.fetchGame.mockRejectedValueOnce(new Error("504 PGRST003")).mockResolvedValueOnce(GAME);
    render(<SetupPage />);
    expect(status()).toBe("Loading…");
    await advance(0);
    expect(screen.queryByText("Game not found")).toBeNull();
    expect(status()).toBe(GAME_RETRYING);
    await advance(READ_RETRY_FIRST_MS);
    expect(screen.queryByText("Game not found")).toBeNull();
    expect(screen.getByRole("button", SAVE)).toBeTruthy();
    expect(env.fetchGame).toHaveBeenCalledTimes(2);
  });

  it("says 'Game not found' when the lookup answers that there is no such game", async () => {
    env.hosted = [];
    env.fetchGame.mockResolvedValue(null);
    render(<SetupPage />);
    await advance(0);
    expect(screen.getByText("Game not found")).toBeTruthy();
  });
});

/**
 * Each read hands its request the AbortSignal of the try it belongs to (src/lib/read-retry.ts), so a try that is let go
 * ends its HTTP request instead of leaving it open. While every request is lost, tries start at 0, 8 and 24 s, and the
 * one at 40 s lets the third go.
 */
describe("payment setup: a try that is let go ends its request", () => {
  it("cancels the request of each read's try that is let go, and every request still out when the page goes away", async () => {
    const lost = () => new Promise<never>(() => {});
    env.getSettings.mockImplementation(lost);
    env.listMethods.mockImplementation(lost);
    env.getPayPal.mockImplementation(lost);
    const { unmount } = render(<SetupPage />);
    await advance(READ_TRY_FIRST_DEADLINE_MS + 2 * READ_TRY_MAX_DEADLINE_MS);
    // Whether each request's signal is aborted, by try; getMyGamePaymentSettings takes the game first.
    const cancelled = () => ({
      settings: env.getSettings.mock.calls.map((c) => (c[1] as AbortSignal | undefined)?.aborted),
      methods: env.listMethods.mock.calls.map((c) => (c[0] as AbortSignal | undefined)?.aborted),
      paypal: env.getPayPal.mock.calls.map((c) => (c[0] as AbortSignal | undefined)?.aborted),
    });
    const thirdLetGo = [false, false, true, false];
    expect(cancelled()).toEqual({ settings: thirdLetGo, methods: thirdLetGo, paypal: thirdLetGo });
    unmount();
    const all = [true, true, true, true];
    expect(cancelled()).toEqual({ settings: all, methods: all, paypal: all });
  });
});

/**
 * Each read's request carries its own try's signal, never another read's. The test above loses every request of all
 * three reads on the same schedule, so their signals are aborted alike, and a read sent the signal of another read's
 * try sent just before it passes it. Here the other reads answer at once, which stops them and aborts their signals,
 * while the read checked is out on a request that its signal ends, as fetch does. The page sends the settings read
 * first, then the methods, then PayPal. Once the others have answered, the methods and PayPal reads are checked on
 * their first try, whose request fails ANSWER_MS after it is sent, and on the retry that follows. When the page opens,
 * the settings read is sent before any other, so its first try cannot carry another read's signal: its first request
 * fails at once, and its retry is checked. (The settings read again after a Save found them changed is not covered.)
 */
describe("payment setup: each read's request carries its own try's signal", () => {
  const ANSWER_MS = 2_000;
  /** A request that answers `value` ANSWER_MS after it is sent, unless its signal is aborted first (it then fails). */
  function request<T>(signal: AbortSignal | undefined, value: T): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      setTimeout(() => resolve(value), ANSWER_MS);
    });
  }
  /** A request that fails ANSWER_MS after it is sent, unless its signal is aborted first (it then fails at once). */
  const failing = (signal: AbortSignal | undefined) =>
    request(signal, null).then(() => Promise.reject(new Error("Failed to fetch")));

  it("the settings and methods reads answering cancel neither PayPal's first request nor its retry, and PayPal shows once the retry answers", async () => {
    env.getPayPal.mockImplementationOnce((signal?: AbortSignal) => failing(signal));
    env.getPayPal.mockImplementation((signal?: AbortSignal) => request(signal, PAYPAL));
    render(<SetupPage />);
    await advance(0);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Venmo")).toBeTruthy();
    expect(env.getPayPal).toHaveBeenCalledTimes(1);
    const first = env.getPayPal.mock.calls[0]![0] as AbortSignal | undefined;
    expect(first).toBeInstanceOf(AbortSignal);
    expect(first!.aborted).toBe(false);
    await advance(ANSWER_MS);
    expect(statuses()).toEqual([PAYPAL_RETRYING]);
    await advance(READ_RETRY_FIRST_MS);
    expect(env.getPayPal).toHaveBeenCalledTimes(2);
    const retry = env.getPayPal.mock.calls[1]![0] as AbortSignal | undefined;
    expect(retry).toBeInstanceOf(AbortSignal);
    expect(retry!.aborted).toBe(false);
    await advance(ANSWER_MS);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(statuses()).toEqual([]);
    expect(env.getPayPal).toHaveBeenCalledTimes(2);
  });

  it("the settings and PayPal reads answering cancel neither the methods read's first request nor its retry, and the methods show once the retry answers", async () => {
    const methods = [
      { id: "m-venmo", payment_type: "venmo", label: "Venmo", username: "@host", is_enabled: true },
    ];
    env.listMethods.mockImplementationOnce((signal?: AbortSignal) => failing(signal));
    env.listMethods.mockImplementation((signal?: AbortSignal) => request(signal, methods));
    render(<SetupPage />);
    await advance(0);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(env.listMethods).toHaveBeenCalledTimes(1);
    const first = env.listMethods.mock.calls[0]![0] as AbortSignal | undefined;
    expect(first).toBeInstanceOf(AbortSignal);
    expect(first!.aborted).toBe(false);
    await advance(ANSWER_MS);
    expect(statuses()).toEqual([METHODS_RETRYING]);
    await advance(READ_RETRY_FIRST_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    const retry = env.listMethods.mock.calls[1]![0] as AbortSignal | undefined;
    expect(retry).toBeInstanceOf(AbortSignal);
    expect(retry!.aborted).toBe(false);
    await advance(ANSWER_MS);
    expect(screen.getByText("Venmo")).toBeTruthy();
    expect(statuses()).toEqual([]);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
  });

  it("the methods and PayPal reads answering do not cancel the settings request, and the form opens once it answers", async () => {
    env.getSettings.mockRejectedValueOnce(new Error("Failed to fetch"));
    env.getSettings.mockImplementation((_gameId: string, signal?: AbortSignal) =>
      request(signal, SAVED),
    );
    render(<SetupPage />);
    await advance(0);
    expect(status()).toBe(SETTINGS_RETRYING);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
    expect(env.getPayPal).toHaveBeenCalledTimes(1);
    await advance(READ_RETRY_FIRST_MS);
    expect(env.getSettings).toHaveBeenCalledTimes(2);
    const signal = env.getSettings.mock.calls[1]![1] as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
    await advance(ANSWER_MS);
    expect(screen.getByRole("button", SAVE)).toBeTruthy();
    // The methods and PayPal answered while the settings were out: both show, and neither was read again.
    expect(statuses()).toEqual([]);
    expect(screen.getByText("Venmo")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(env.getSettings).toHaveBeenCalledTimes(2);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
    expect(env.getPayPal).toHaveBeenCalledTimes(1);
  });
});

describe("payment setup: the payment deadline", () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it("keeps the saved deadline on Save, on a device that is not on UTC", async () => {
    process.env.TZ = "America/New_York";
    env.getSettings.mockResolvedValue({ ...SAVED, payment_deadline: "2030-01-01T18:00:00+00:00" });
    render(<SetupPage />);
    await advance(0);
    // 18:00 UTC is 13:00 in New York; a deadline opens the advanced section.
    expect(screen.getByDisplayValue("2030-01-01T13:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write).toHaveBeenCalledTimes(1);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      payment_deadline: "2030-01-01T18:00:00.000Z",
    });
  });

  it("sends an untouched deadline back as saved, even in the hour that repeats when clocks go back", async () => {
    process.env.TZ = "America/New_York";
    env.getSettings.mockResolvedValue({ ...SAVED, payment_deadline: "2030-11-03T06:30:00+00:00" });
    render(<SetupPage />);
    await advance(0);
    expect(screen.getByDisplayValue("2030-11-03T01:30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.write.mock.calls[0]![0]).toMatchObject({
      payment_deadline: "2030-11-03T06:30:00.000Z",
    });
  });
});
