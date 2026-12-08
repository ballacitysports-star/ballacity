import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * saveGamePaymentSettingsIfUnchanged: a host's save of a game's payment settings goes only over the row the save was
 * given to start from. It replaced upsertGamePaymentSettings, an INSERT ... ON CONFLICT DO UPDATE that wrote over
 * whatever was stored, so settings saved on another tab or device in the meantime were lost (the last write won).
 *
 * The update matches the row only while its `updated_at` is the one read. Every UPDATE moves it (trigger
 * trg_game_payment_settings_updated), so an update that matches nothing means the row was written since, or is gone or
 * hidden. The database side of this is pinned in supabase/tests/342_payment_settings_cas.test.sql.
 */
type Answer = { data: unknown; error: { code?: string; message?: string } | null };
type Call = {
  table: string;
  op: "select" | "insert" | "update";
  body?: Record<string, unknown>;
  filters: [string, string, unknown][];
  returning?: string;
  columns?: string;
  single?: boolean;
};
const env = vi.hoisted(() => ({
  userId: "host-1" as string | null,
  answers: [] as Answer[],
  calls: [] as Call[],
}));

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.userId }));
vi.mock("@/integrations/supabase/client", () => {
  // No upsert: a save that wrote over the stored row without matching it fails here.
  const from = (table: string) => {
    const call: Call = { table, op: "select", filters: [] };
    env.calls.push(call);
    const answer = async () => env.answers.shift() ?? { data: null, error: null };
    const b: Record<string, unknown> = {
      insert: (body: Record<string, unknown>) => ((call.op = "insert"), (call.body = body), b),
      update: (body: Record<string, unknown>) => ((call.op = "update"), (call.body = body), b),
      select: (cols: string) => {
        if (call.op !== "select") call.returning = cols;
        else call.columns = cols;
        return b;
      },
      eq: (c: string, v: unknown) => (call.filters.push(["eq", c, v]), b),
      maybeSingle: () => ((call.single = true), answer()),
      then: (ok: (a: Answer) => unknown, fail: (e: unknown) => unknown) => answer().then(ok, fail),
    };
    return b;
  };
  return { supabase: { from } };
});

const { saveGamePaymentSettingsIfUnchanged, sameSettingsContent } = await import("@/lib/payments");
type Settings = Parameters<typeof sameSettingsContent>[0];

// Versions as PostgREST hands them back: microseconds, which a trip through Date would cut to milliseconds.
const T1 = "2026-12-06T17:42:20.123456+00:00";
const T2 = "2026-12-06T17:50:01.654321+00:00";
const T3 = "2026-12-06T17:55:00.000002+00:00";
const ROW: Settings = {
  id: "s1",
  game_id: "g1",
  host_id: "host-1",
  entry_fee: 10,
  accepted_method_ids: ["m-venmo", "m-zelle"],
  payment_deadline: null,
  payment_hold_minutes: 60,
  refund_rule: "until_cutoff",
  late_refund_pct: 0,
  refund_policy: "Rain-outs are refunded.",
  payment_instructions: null,
  requires_approval: true,
  payment_mode: "direct_host",
  created_at: "2026-12-01T09:00:00.000001+00:00",
  updated_at: T1,
};
const INPUT = {
  game_id: "g1",
  entry_fee: 15,
  accepted_method_ids: ["m-venmo"],
  payment_deadline: null,
  refund_policy: "Rain-outs are refunded.",
  payment_instructions: "Name in the note.",
  requires_approval: false,
};
/** Every column of the row, named (the data gate forbids select("*")). */
const COLUMNS =
  "id, game_id, host_id, entry_fee, accepted_method_ids, payment_deadline, payment_hold_minutes, refund_rule, " +
  "late_refund_pct, refund_policy, payment_instructions, requires_approval, payment_mode, created_at, updated_at";
const ok = (data: unknown): Answer => ({ data, error: null });
const err = (code: string, message = code): Answer => ({ data: null, error: { code, message } });
const updates = () => env.calls.filter((c) => c.op === "update");

beforeEach(() => {
  env.userId = "host-1";
  env.answers = [];
  env.calls = [];
});

describe("saveGamePaymentSettingsIfUnchanged: over a row it read", () => {
  it("updates that row only while its updated_at is the exact one read, and hands back the stored row", async () => {
    const stored = { ...ROW, ...INPUT, updated_at: T2 };
    env.answers = [ok([stored])];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]).toMatchObject({
      table: "game_payment_settings",
      op: "update",
      returning: COLUMNS,
    });
    expect(env.calls[0]!.filters).toEqual([
      ["eq", "id", "s1"],
      ["eq", "game_id", "g1"],
      ["eq", "host_id", "host-1"],
      ["eq", "updated_at", T1],
    ]);
  });

  it("sends only the settings given, and payment_mode: never the row's id, host, game or timestamps", async () => {
    env.answers = [ok([ROW])];
    await saveGamePaymentSettingsIfUnchanged(
      { ...INPUT, ...({ id: "x", host_id: "someone", updated_at: T3, created_at: T3 } as object) },
      ROW,
    );
    expect(env.calls[0]!.body).toEqual({
      payment_mode: "direct_host",
      entry_fee: 15,
      accepted_method_ids: ["m-venmo"],
      payment_deadline: null,
      refund_policy: "Rain-outs are refunded.",
      payment_instructions: "Name in the note.",
      requires_approval: false,
    });
    // A field left out (here the hold) is not sent, so the stored value stays.
    expect(env.calls[0]!.body).not.toHaveProperty("payment_hold_minutes");
  });

  it("writes nothing more when the row now holds other settings: changed", async () => {
    env.answers = [ok([]), ok({ ...ROW, entry_fee: 20, updated_at: T2 })];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "changed",
    });
    expect(updates()).toHaveLength(1);
    // The read again is of this host's row for the game.
    expect(env.calls[1]).toMatchObject({ op: "select", columns: COLUMNS, single: true });
    expect(env.calls[1]!.filters).toEqual([
      ["eq", "game_id", "g1"],
      ["eq", "host_id", "host-1"],
    ]);
  });

  it("changed when the row is gone, and never creates one in its place", async () => {
    env.answers = [ok([]), ok(null)];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "changed",
    });
    expect(env.calls.map((c) => c.op)).toEqual(["update", "select"]);
  });

  it("changed when another row stands in its place", async () => {
    env.answers = [ok([]), ok({ ...ROW, id: "s2", updated_at: T2 })];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "changed",
    });
    expect(updates()).toHaveLength(1);
  });

  it("throws when the read after a write that matched nothing fails: the outcome is not known", async () => {
    env.answers = [ok([]), err("PGRST000", "Failed to fetch")];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).rejects.toMatchObject({
      message: "Failed to fetch",
    });
    expect(updates()).toHaveLength(1);
  });

  it("throws when the row is there unchanged at the same version: the write was refused, not overtaken", async () => {
    env.answers = [ok([]), ok({ ...ROW })];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).rejects.toThrow(
      "The payment settings write was refused.",
    );
    expect(updates()).toHaveLength(1);
  });

  it("tries again on the newer version when a save elsewhere wrote the same settings, and writes", async () => {
    const stored = { ...ROW, ...INPUT, updated_at: T3 };
    env.answers = [ok([]), ok({ ...ROW, updated_at: T2 }), ok([stored])];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
    expect(updates()).toHaveLength(2);
    expect(updates()[1]!.filters).toContainEqual(["eq", "updated_at", T2]);
  });

  it("written, with the stored row, when the row moved and already holds what this save sends (an earlier try landed, its answer lost)", async () => {
    // The first try of this save landed but its answer never came, so the page still holds the row read at T1.
    const stored = { ...ROW, ...INPUT, payment_mode: "direct_host", updated_at: T2 };
    env.answers = [ok([]), ok(stored)];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
    expect(env.calls.map((c) => c.op)).toEqual(["update", "select"]);
  });

  it("compares the deadline sent with the stored one as an instant, in the format the API hands back", async () => {
    const input = { ...INPUT, payment_deadline: "2026-12-10T18:00:00.000Z" };
    const stored = {
      ...ROW,
      ...input,
      payment_deadline: "2026-12-10T18:00:00+00:00",
      payment_mode: "direct_host",
      updated_at: T2,
    };
    env.answers = [ok([]), ok(stored)];
    await expect(saveGamePaymentSettingsIfUnchanged(input, ROW)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
  });

  it("changed when the moved row holds all but one of the values sent", async () => {
    env.answers = [ok([]), ok({ ...ROW, ...INPUT, payment_instructions: null, updated_at: T2 })];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "changed",
    });
    expect(updates()).toHaveLength(1);
  });

  it("still throws a refused write when the row holds what is sent but has not moved", async () => {
    const holding: Settings = { ...ROW, ...INPUT, payment_mode: "direct_host" };
    env.answers = [ok([]), ok({ ...holding })];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, holding)).rejects.toThrow(
      "The payment settings write was refused.",
    );
  });

  it("gives up as changed after 3 writes while the same settings keep being written elsewhere", async () => {
    env.answers = [
      ok([]),
      ok({ ...ROW, updated_at: T2 }),
      ok([]),
      ok({ ...ROW, updated_at: T3 }),
      ok([]),
      ok({ ...ROW, updated_at: "2026-12-06T18:00:00.000003+00:00" }),
    ];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).resolves.toEqual({
      kind: "changed",
    });
    expect(updates()).toHaveLength(3);
  });

  it.each([
    ["42501", "new row violates row-level security policy"],
    ["23514", "violates check constraint"],
    ["P0001", "ballaCity does not process game payments yet"],
  ])("throws the database's error %s", async (code, message) => {
    env.answers = [err(code, message)];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, ROW)).rejects.toMatchObject({ code });
    expect(env.calls).toHaveLength(1);
  });
});

describe("saveGamePaymentSettingsIfUnchanged: a game with no settings row", () => {
  it("only creates the row (an INSERT), for the signed-in host, and hands it back", async () => {
    const stored = { ...ROW, ...INPUT };
    env.answers = [ok([stored])];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, null)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]).toMatchObject({ op: "insert", returning: COLUMNS });
    expect(env.calls[0]!.body).toMatchObject({
      game_id: "g1",
      host_id: "host-1",
      payment_mode: "direct_host",
    });
    for (const key of ["id", "created_at", "updated_at"])
      expect(env.calls[0]!.body).not.toHaveProperty(key);
  });

  it("changed when a row was made since (a unique violation) with other settings, and writes nothing over it", async () => {
    env.answers = [
      err("23505", "duplicate key value violates unique constraint"),
      ok({ ...ROW, updated_at: T2 }),
    ];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, null)).resolves.toEqual({
      kind: "changed",
    });
    expect(env.calls.map((c) => c.op)).toEqual(["insert", "select"]);
    // The row read is this host's for the game.
    expect(env.calls[1]).toMatchObject({ columns: COLUMNS, single: true });
    expect(env.calls[1]!.filters).toEqual([
      ["eq", "game_id", "g1"],
      ["eq", "host_id", "host-1"],
    ]);
  });

  it("written, with the stored row, when the row made since holds what this save sends (an earlier try landed)", async () => {
    const stored = { ...ROW, ...INPUT, payment_mode: "direct_host", updated_at: T2 };
    env.answers = [err("23505", "duplicate key value violates unique constraint"), ok(stored)];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, null)).resolves.toEqual({
      kind: "written",
      row: stored,
    });
    expect(env.calls.map((c) => c.op)).toEqual(["insert", "select"]);
  });

  it.each([
    ["the row cannot be read", err("PGRST000", "Failed to fetch")],
    ["the read finds no row", ok(null)],
  ])("changed after a unique violation when %s", async (_name, readAnswer) => {
    env.answers = [err("23505", "duplicate key value violates unique constraint"), readAnswer];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, null)).resolves.toEqual({
      kind: "changed",
    });
    expect(env.calls.map((c) => c.op)).toEqual(["insert", "select"]);
  });

  it("throws any other error", async () => {
    env.answers = [err("42501", "new row violates row-level security policy")];
    await expect(saveGamePaymentSettingsIfUnchanged(INPUT, null)).rejects.toMatchObject({
      code: "42501",
    });
  });
});

describe("saveGamePaymentSettingsIfUnchanged: refused before anything is sent", () => {
  it.each([
    [
      "no signed-in user",
      (): void => {
        env.userId = null;
      },
      ROW,
      "Sign in to configure payments.",
    ],
    ["a processed payment mode", () => {}, ROW, "BallaCity does not process game payments yet"],
    ["a row for another game", () => {}, { ...ROW, game_id: "g2" }, "for another game"],
    ["a row with no version", () => {}, { ...ROW, updated_at: "" }, "no updated_at"],
  ] as const)("%s", async (name, arrange, readFrom, message) => {
    arrange();
    const input =
      name === "a processed payment mode"
        ? { ...INPUT, payment_mode: "ballacity_processed" as const }
        : INPUT;
    await expect(saveGamePaymentSettingsIfUnchanged(input, readFrom as Settings)).rejects.toThrow(
      message,
    );
    expect(env.calls).toHaveLength(0);
  });

  it("another host's row: refused as the database would (42501), and nothing is sent", async () => {
    await expect(
      saveGamePaymentSettingsIfUnchanged(INPUT, { ...ROW, host_id: "someone-else" }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(env.calls).toHaveLength(0);
  });
});

describe("sameSettingsContent", () => {
  it("is the same when only the row's id or timestamps differ", () => {
    expect(sameSettingsContent(ROW, { ...ROW, id: "s9", created_at: T2, updated_at: T3 })).toBe(
      true,
    );
  });

  it("differs on any setting, the accepted methods' order, null against a value, or a column on one side only", () => {
    expect(sameSettingsContent(ROW, { ...ROW, entry_fee: 11 })).toBe(false);
    expect(sameSettingsContent(ROW, { ...ROW, accepted_method_ids: ["m-zelle", "m-venmo"] })).toBe(
      false,
    );
    expect(sameSettingsContent(ROW, { ...ROW, payment_instructions: "" })).toBe(false);
    const { payment_hold_minutes: _hold, ...noHold } = ROW;
    expect(sameSettingsContent(ROW, noHold as Settings)).toBe(false);
  });

  it("takes a missing column and null as the same", () => {
    const { payment_deadline: _deadline, ...noDeadline } = ROW;
    expect(sameSettingsContent(ROW, noDeadline as Settings)).toBe(true);
  });
});
