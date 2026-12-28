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
  writes: [] as {
    table: string;
    op: "update" | "delete";
    patch?: unknown;
    // What the write asked to get back with .select(); without it postgrest-js answers no rows.
    returning?: unknown;
  }[],
}));

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.userId }));
vi.mock("@/integrations/supabase/client", () => {
  const builder = (table: string) => {
    const filters: unknown[] = [];
    env.reads.push({ table, filters });
    let write: (typeof env.writes)[number] | null = null;
    const b: Record<string, unknown> = {
      select: (columns: unknown) => {
        if (write) write.returning = columns;
        return b;
      },
      eq: (c: string, v: unknown) => (filters.push(["eq", c, v]), b),
      order: () => b,
      update: (patch: unknown) => {
        write = { table, op: "update", patch };
        env.writes.push(write);
        return b;
      },
      delete: () => {
        write = { table, op: "delete" };
        env.writes.push(write);
        return b;
      },
      maybeSingle: async () => env.answer,
      // A list read is awaited as is; a write answers its rows only when it asked for them with .select().
      then: (resolve: (a: Answer) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(
          write && write.returning === undefined
            ? { data: null, error: env.answer.error }
            : env.answer,
        ).then(resolve, reject),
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
  listMySubmissionsForGame,
  listHostSubmissions,
  listHostJoinRequests,
  listMyJoinRequests,
  updatePaymentMethod,
  deletePaymentMethod,
  saveReviewerNote,
} = await import("@/lib/payments");

beforeEach(() => {
  env.userId = "host-1";
  env.answer = { data: null, error: null };
  env.reads.length = 0;
  env.writes.length = 0;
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

/**
 * The payment lists. getCurrentUserId answers null when the session read fails; that used to come back as "no claims"
 * or "no requests", so the screens said "Not submitted yet" to a player the host had verified, or "No pending
 * submissions" to a host with proofs waiting. Each now throws instead, reading nothing, and a failed read throws.
 */
describe("the payment lists never answer empty for a failure", () => {
  const lists = [
    [
      "listMySubmissionsForGame",
      () => listMySubmissionsForGame("g1"),
      "Couldn't load your payments. Please try again.",
    ],
    [
      "listHostSubmissions",
      () => listHostSubmissions("pending"),
      "Couldn't load payments. Please try again.",
    ],
    [
      "listHostJoinRequests",
      () => listHostJoinRequests("pending"),
      "Couldn't load join requests. Please try again.",
    ],
    // Me's Upcoming list is built on it: read as "no requests", a requested game would drop out of the list.
    [
      "listMyJoinRequests",
      () => listMyJoinRequests("pending"),
      "Couldn't load your requests. Please try again.",
    ],
  ] as const;

  it.each(lists)(
    "%s throws, reading nothing, when it cannot tell who is signed in",
    async (_, list, words) => {
      env.userId = null;
      await expect(list()).rejects.toThrow(words);
      expect(env.reads).toEqual([]);
    },
  );

  it.each(lists)("%s throws on a failed read", async (_, list) => {
    env.answer = { data: null, error: { code: "PGRST003", message: "timeout" } };
    await expect(list()).rejects.toMatchObject({ code: "PGRST003" });
  });

  it.each(lists)(
    "%s answers the rows a read returns, and an empty list only from a read",
    async (_, list) => {
      env.answer = { data: [{ id: "r1", game_id: "g1", player_id: "p1" }], error: null };
      await expect(list()).resolves.toEqual([{ id: "r1", game_id: "g1", player_id: "p1" }]);
      env.answer = { data: [], error: null };
      await expect(list()).resolves.toEqual([]);
    },
  );
});

/**
 * A host's change to a payment method, and the note on a reviewed claim. A write that matches no row (the method is
 * gone, or row security hid it) used to return no error and count as done; each now asks for the row back and throws
 * when none came, so the host is told the change did not happen.
 */
describe("payment method and reviewer note writes confirm a row", () => {
  const writes = [
    [
      "updatePaymentMethod",
      () => updatePaymentMethod("m1", { is_enabled: false }),
      "host_payment_methods",
    ],
    ["deletePaymentMethod", () => deletePaymentMethod("m1"), "host_payment_methods"],
    ["saveReviewerNote", () => saveReviewerNote("s1", "Thanks!"), "payment_submissions"],
  ] as const;

  it.each(writes)("%s resolves when the row comes back", async (_, write, table) => {
    env.answer = { data: [{ id: "x" }], error: null };
    await expect(write()).resolves.toBeUndefined();
    expect(env.writes.map((w) => [w.table, w.returning])).toEqual([[table, "id"]]);
  });

  it.each(writes)("%s throws when no row came back", async (_, write) => {
    env.answer = { data: [], error: null };
    await expect(write()).rejects.toThrow(/^Couldn't save /);
  });

  it.each(writes)("%s throws on a failed write", async (_, write) => {
    env.answer = { data: null, error: { code: "42501", message: "permission denied" } };
    await expect(write()).rejects.toMatchObject({ code: "42501" });
  });

  it("the note write changes only the note, on that claim", async () => {
    env.answer = { data: [{ id: "s1" }], error: null };
    await saveReviewerNote("s1", "Thanks!");
    expect(env.writes).toEqual([
      {
        table: "payment_submissions",
        op: "update",
        patch: { reviewer_notes: "Thanks!" },
        returning: "id",
      },
    ]);
    expect(env.reads.at(-1)?.filters).toEqual([["eq", "id", "s1"]]);
  });
});
