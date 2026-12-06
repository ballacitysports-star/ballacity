import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * getMyGamePaymentSettings: the host's own settings row, which the payment setup form starts from and saves back in
 * full. getCurrentUserId answers null when the session read fails; that used to come back as "no settings", so the form
 * opened on its defaults (approval off) and Save overwrote the saved row. It now throws, and the page reads again.
 */
type Answer = { data: unknown; error: { code?: string; message?: string } | null };
const env = vi.hoisted(() => ({
  userId: "host-1" as string | null,
  answer: { data: null, error: null } as Answer,
  reads: [] as { table: string; filters: unknown[] }[],
}));

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.userId }));
vi.mock("@/integrations/supabase/client", () => {
  const builder = (table: string) => {
    const filters: unknown[] = [];
    env.reads.push({ table, filters });
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (c: string, v: unknown) => (filters.push(["eq", c, v]), b),
      maybeSingle: async () => env.answer,
    };
    return b;
  };
  return { supabase: { from: builder } };
});

const {
  getMyGamePaymentSettings,
  getMyPayPalAccount,
  listMyPaymentMethods,
  disconnectMyPayPalAccount,
} = await import("@/lib/payments");

beforeEach(() => {
  env.userId = "host-1";
  env.answer = { data: null, error: null };
  env.reads.length = 0;
});

describe("getMyGamePaymentSettings", () => {
  it("answers the host's row for the game", async () => {
    env.answer = { data: { game_id: "g1", requires_approval: false }, error: null };
    await expect(getMyGamePaymentSettings("g1")).resolves.toEqual({
      game_id: "g1",
      requires_approval: false,
    });
    expect(env.reads).toEqual([
      {
        table: "game_payment_settings",
        filters: [
          ["eq", "game_id", "g1"],
          ["eq", "host_id", "host-1"],
        ],
      },
    ]);
  });

  it("answers null when the host has no row", async () => {
    await expect(getMyGamePaymentSettings("g1")).resolves.toBeNull();
  });

  it("throws on a failed read", async () => {
    env.answer = { data: null, error: { code: "PGRST003", message: "timeout" } };
    await expect(getMyGamePaymentSettings("g1")).rejects.toMatchObject({ code: "PGRST003" });
  });

  it("throws, reading nothing, when it cannot tell who is signed in", async () => {
    env.userId = null;
    await expect(getMyGamePaymentSettings("g1")).rejects.toThrow("Sign in to configure payments.");
    expect(env.reads).toEqual([]);
  });
});

/**
 * getMyPayPalAccount: the host's PayPal connection. Payment setup offers "Connect PayPal" when it answers none, and
 * connecting writes over the saved connection, so a read that cannot tell who is signed in throws rather than answer
 * "not connected".
 */
describe("getMyPayPalAccount", () => {
  it("answers the host's connection", async () => {
    env.answer = { data: { host_id: "host-1", merchant_id: "ABC123DEF456G" }, error: null };
    await expect(getMyPayPalAccount()).resolves.toEqual({
      host_id: "host-1",
      merchant_id: "ABC123DEF456G",
    });
    expect(env.reads).toEqual([
      { table: "host_paypal_accounts", filters: [["eq", "host_id", "host-1"]] },
    ]);
  });

  it("answers null when the host has no connection", async () => {
    await expect(getMyPayPalAccount()).resolves.toBeNull();
  });

  it("throws on a failed read", async () => {
    env.answer = { data: null, error: { code: "PGRST003", message: "timeout" } };
    await expect(getMyPayPalAccount()).rejects.toMatchObject({ code: "PGRST003" });
  });

  it("throws, reading nothing, when it cannot tell who is signed in", async () => {
    env.userId = null;
    await expect(getMyPayPalAccount()).rejects.toThrow("Sign in to connect PayPal.");
    expect(env.reads).toEqual([]);
  });
});

/**
 * The other helpers payment setup calls for the signed-in host. Without a known user they throw: the methods read must
 * not answer "no methods" (the page would settle on "No payment methods yet" and stop trying), and Disconnect must not
 * report a removal it never made.
 */
describe("the host's methods and PayPal disconnect without a known user", () => {
  it("listMyPaymentMethods throws, reading nothing", async () => {
    env.userId = null;
    await expect(listMyPaymentMethods()).rejects.toThrow("Sign in to see your payment methods.");
    expect(env.reads).toEqual([]);
  });

  it("disconnectMyPayPalAccount throws, deleting nothing", async () => {
    env.userId = null;
    await expect(disconnectMyPayPalAccount()).rejects.toThrow("Sign in to connect PayPal.");
    expect(env.reads).toEqual([]);
  });
});
