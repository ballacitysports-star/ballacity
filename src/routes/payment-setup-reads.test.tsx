// @vitest-environment jsdom
import type { ReactNode } from "react";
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
  upsert: vi.fn(async (_input: Record<string, unknown>) => undefined),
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
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.sessionUserId }));
vi.mock("@/integrations/supabase/client", () => {
  const b: Record<string, unknown> = {
    select: () => b,
    eq: () => b,
    maybeSingle: async () => ({ data: env.row, error: null }),
  };
  return { supabase: { from: () => b } };
});
vi.mock("@/lib/payments", () => ({
  listMyPaymentMethods: env.listMethods,
  getMyGamePaymentSettings: env.getSettings,
  getMyPayPalAccount: env.getPayPal,
  upsertGamePaymentSettings: env.upsert,
  saveMyPayPalAccount: vi.fn(),
  disconnectMyPayPalAccount: vi.fn(),
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo" }),
}));
vi.mock("@/components/LegalNotice", () => ({ LegalNotice: () => null }));
vi.mock("@/components/RefundPolicyFields", () => ({ RefundPolicyFields: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { Route } = await import("@/routes/games.$gameId.payment-setup");
const { READ_RETRY_FIRST_MS } = await import("@/lib/read-retry");
const realPayments = await vi.importActual<typeof import("@/lib/payments")>("@/lib/payments");
const SetupPage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const SETTINGS_RETRYING = "Couldn't load this game's payment settings yet. Trying again…";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const PAYPAL_RETRYING = "Couldn't load your PayPal connection yet. Trying again…";
const GAME_RETRYING = "Couldn't load this game yet. Trying again…";
const SAVE = { name: "Save payment settings" };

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
  env.upsert.mockClear();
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
    expect(env.upsert).not.toHaveBeenCalled();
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({ requires_approval: false });
  });

  it("opens on the defaults, approval on, when the read answers that the game has no settings", async () => {
    // A game with no settings row requires approval on the server and in the game editor; the switch here starts on too.
    env.getSettings.mockResolvedValue(null);
    render(<SetupPage />);
    await advance(0);
    expect(status()).toBeNull();
    fireEvent.click(screen.getByRole("button", SAVE));
    await advance(0);
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert).toHaveBeenCalledTimes(1);
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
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
    expect(env.upsert.mock.calls[0]![0]).toMatchObject({
      payment_deadline: "2030-11-03T06:30:00.000Z",
    });
  });
});
