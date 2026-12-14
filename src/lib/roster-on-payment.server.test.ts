/* eslint-disable @typescript-eslint/no-explicit-any -- hand-rolled Supabase stub */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The columns each table really has, read from the generated types. The stub
 * below refuses a select that names anything else, the way PostgREST does. A
 * select of `requires_approval` on hosted_games (it lives on
 * game_payment_settings) used to fail quietly, and nobody was ever rostered by
 * the server after paying.
 */
function columnsOf(table: string): string[] {
  const types = readFileSync(new URL("../integrations/supabase/types.ts", import.meta.url), "utf8");
  const start = types.indexOf(`      ${table}: {\n        Row: {`);
  if (start < 0) throw new Error(`no ${table} in types.ts`);
  const body = types.slice(start).split("\n        }\n")[0]!;
  return [...body.matchAll(/^ {10}(\w+)\??:/gm)].map((m) => m[1]!);
}

type Rows = Record<string, any>;
const db: {
  rows: Rows;
  inserts: { table: string; row: any }[];
  insertError: any;
  /** Writing a notification throws (the notifications table is unreachable). */
  notificationsDown: boolean;
  /** The game's payee, as `game_payee_id` answers it; null means nobody. */
  payee: string | null;
  /** Every .eq() the code made, so a test can see which settings row it asked for. */
  eqs: { table: string; col: string; val: unknown }[];
  /**
   * What `blocks_exist_between` would answer for the host and the player (a block either way). The code must not
   * refuse on it: the join gate refuses only the host's own block, which is a `user_blocks` row (db.rows.user_blocks).
   */
  blocked: boolean | "error";
  /** The arguments each blocks_exist_between call was made with. */
  blockChecks: unknown[];
  /** Tables whose reads fail. */
  failing: string[];
  /** The game_payee_id call fails. */
  payeeDown: boolean;
} = {
  rows: {},
  inserts: [],
  insertError: null,
  notificationsDown: false,
  payee: "host-1",
  eqs: [],
  blocked: false,
  blockChecks: [],
  failing: [],
  payeeDown: false,
};

function from(table: string) {
  const query: { cols: string[] } = { cols: [] };
  const chain: any = {
    select(cols: string) {
      query.cols = cols.split(",").map((c) => c.trim());
      const known = columnsOf(table);
      const unknown = query.cols.filter((c) => !known.includes(c));
      if (unknown.length) {
        chain.error = { code: "42703", message: `column ${table}.${unknown[0]} does not exist` };
      }
      return chain;
    },
    eq: (col: string, val: unknown) => {
      db.eqs.push({ table, col, val });
      return chain;
    },
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () =>
      chain.error
        ? { data: null, error: chain.error }
        : db.failing.includes(table)
          ? {
              data: null,
              error: { code: "57014", message: "canceling statement due to statement timeout" },
            }
          : { data: db.rows[table] ?? null, error: null },
    insert: async (row: any) => {
      if (table === "notifications" && db.notificationsDown) throw new Error("notifications down");
      db.inserts.push({ table, row });
      return { error: table === "game_participants" ? db.insertError : null };
    },
  };
  return chain;
}

const rpc = async (fn: string, args?: unknown) => {
  if (fn === "blocks_exist_between") {
    db.blockChecks.push(args);
    return db.blocked === "error"
      ? { data: null, error: { message: "unavailable" } }
      : { data: db.blocked, error: null };
  }
  if (fn === "game_payee_id" && db.payeeDown) {
    return { data: null, error: { code: "", message: "TypeError: fetch failed" } };
  }
  return { data: fn === "game_payee_id" ? db.payee : null, error: null };
};

vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { from, rpc } }));

/** What reached the app's error reports (app_error_events). */
const reports: string[] = [];
vi.mock("@/lib/error-report.server", () => ({
  saveErrorReport: async (report: { message: string }) => {
    reports.push(report.message);
    return true;
  },
}));

const { addPaidPlayerToRoster, holdsPlace, notPlacedWhy, placedAfterVerify } =
  await import("./roster-on-payment.server");

const rostered = () => db.inserts.filter((i) => i.table === "game_participants");
/** The "payment_not_placed" notices written, flattened (one insert carries both). */
const notPlaced = () =>
  db.inserts
    .filter((i) => i.table === "notifications")
    .flatMap((i) => (Array.isArray(i.row) ? i.row : [i.row]))
    .filter((n) => n.type === "payment_not_placed");

beforeEach(() => {
  db.rows = {
    hosted_games: { id: "g1", host_id: "host-1", title: "Sunday Run", cancelled_at: null },
    profiles: { display_name: "Pat" },
  };
  db.inserts = [];
  db.insertError = null;
  db.notificationsDown = false;
  db.payee = "host-1";
  db.eqs = [];
  db.blocked = false;
  db.blockChecks = [];
  db.failing = [];
  db.payeeDown = false;
  reports.length = 0;
});

describe("addPaidPlayerToRoster", () => {
  it("only selects columns that exist on the tables it reads", () => {
    expect(columnsOf("hosted_games")).toContain("cancelled_at");
    expect(columnsOf("hosted_games")).not.toContain("requires_approval");
    expect(columnsOf("game_payment_settings")).toContain("requires_approval");
  });

  it("puts a paid player on the roster of an instant-join game and tells them", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
    expect(rostered()).toEqual([
      { table: "game_participants", row: { game_id: "g1", user_id: "p1" } },
    ]);
    expect(db.inserts.some((i) => i.table === "notifications")).toBe(true);
  });

  it("keeps the position the player picked", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    await addPaidPlayerToRoster("g1", "p1", "  Guard ");
    expect(rostered()[0]!.row).toEqual({ game_id: "g1", user_id: "p1", position: "Guard" });
  });

  it("does not roster an unapproved player on an approval-required game, and says so to both", async () => {
    db.rows.game_payment_settings = { requires_approval: true };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "approval_required",
      noticeSent: true,
    });
    expect(rostered()).toHaveLength(0);
    const [host, player] = notPlaced();
    expect(host).toMatchObject({ user_id: "host-1", link: "/games/g1" });
    expect(host.body).toMatch(/Pat's payment for Sunday Run is confirmed/);
    expect(host.body).toMatch(/haven't approved their request/);
    expect(player).toMatchObject({ user_id: "p1", link: "/games/g1" });
    expect(player.body).toMatch(/the host still has to approve your request/);
  });

  it("rosters an approved player on an approval-required game", async () => {
    db.rows.game_payment_settings = { requires_approval: true };
    db.rows.join_requests = { id: "r1" };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
  });

  it("treats a game with no settings row as request-to-join, like the game page", async () => {
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toMatchObject({
      added: false,
      reason: "approval_required",
    });
    db.rows.join_requests = { id: "r1" };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
  });

  it("does nothing for a missing game", async () => {
    db.rows.hosted_games = null;
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "game_missing",
    });
    expect(rostered()).toHaveLength(0);
    expect(db.inserts).toHaveLength(0);
  });

  it("does not roster anyone on a cancelled game, and tells the host and the player", async () => {
    db.rows.hosted_games = {
      id: "g1",
      host_id: "host-1",
      title: "Sunday Run",
      cancelled_at: "2026-10-01T00:00:00Z",
    };
    db.rows.game_payment_settings = { requires_approval: false };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "cancelled",
      noticeSent: true,
    });
    expect(rostered()).toHaveLength(0);
    const notices = notPlaced();
    expect(notices.map((n) => n.user_id)).toEqual(["host-1", "p1"]);
    expect(notices[0].body).toMatch(/the game was cancelled\. .*send their money back/);
    expect(notices[1].title).toBe("Payment confirmed, but you're not on the roster yet");
    expect(notices[1].body).toMatch(/Ask them for your spot or your money back/);
  });

  it("is quiet when the player is already on the roster", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = { code: "23505", message: "duplicate" };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    expect(result).toEqual({ added: false, reason: "already_on_roster" });
    expect(holdsPlace(result)).toBe(true);
    expect(db.inserts.some((i) => i.table === "notifications")).toBe(false);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("keeps a player already on the roster of an approval-required game without an approved request", async () => {
    // The host added them, or they joined before approval was switched on: no request, but the place is theirs.
    db.rows.game_payment_settings = { requires_approval: true };
    db.rows.game_participants = { user_id: "p1" };
    const result = await addPaidPlayerToRoster("g1", "p1");
    expect(result).toEqual({ added: false, reason: "already_on_roster" });
    expect(holdsPlace(result)).toBe(true);
    expect(rostered()).toHaveLength(0);
    expect(notPlaced()).toHaveLength(0);
    expect(db.eqs).toEqual(
      expect.arrayContaining([
        { table: "game_participants", col: "game_id", val: "g1" },
        { table: "game_participants", col: "user_id", val: "p1" },
      ]),
    );
  });

  it("keeps a player already on the roster of a game with no settings row", async () => {
    db.rows.game_participants = { user_id: "p1" };
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "already_on_roster",
    });
    expect(notPlaced()).toHaveLength(0);
  });

  it("tells the host of a removed player to invite them back or refund them, not to give them a spot (20261202100000)", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = {
      code: "P0001",
      message: "REMOVED_BY_HOST: the host removed you from this game.",
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    error.mockRestore();
    expect(result).toEqual({
      added: false,
      reason: "refused",
      code: "REMOVED_BY_HOST",
      noticeSent: true,
    });
    const [host, player] = notPlaced();
    expect(host.body).toMatch(/couldn't be added to the roster: you removed them from this game\./);
    expect(host.body).toMatch(/Invite them back or approve their request/);
    expect(host.body).toMatch(/send their money back/);
    expect(host.body).not.toMatch(/Give them a spot/);
    expect(player.body).toMatch(/the host removed you from this game/);
    expect(player.body).toMatch(/Ask them to let you back in, or for your money back\./);
  });

  it("reports a refusal from the join gate (full, ended) instead of pretending", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = { code: "P0001", message: "GAME_FULL: the roster is full." };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    expect(result).toEqual({
      added: false,
      reason: "refused",
      code: "GAME_FULL",
      noticeSent: true,
    });
    expect(holdsPlace(result)).toBe(false);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    // Not silent: the host and the player are both told, with the reason.
    const [host, player] = notPlaced();
    expect(host).toMatchObject({ user_id: "host-1", title: "Paid, not on the roster · Pat" });
    expect(host.body).toMatch(/couldn't be added to the roster: the roster is full\./);
    expect(player).toMatchObject({ user_id: "p1" });
    expect(player.body).toMatch(/Your payment for Sunday Run is confirmed.*the roster is full/);
    // And the "you're on the roster" notice is not sent.
    expect(
      db.inserts.some((i) => i.table === "notifications" && i.row?.type === "join_approved"),
    ).toBe(false);
  });

  it("names only the game's own state to the host, never a rule about the player", () => {
    expect(notPlacedWhy("GAME_FULL")).toBe("the roster is full");
    expect(notPlacedWhy("GAME_COMPLETED")).toBe("the game has ended");
    expect(notPlacedWhy("GAME_JOINS_CLOSED")).toBe("joining is closed");
    expect(notPlacedWhy("GAME_SIGNUP_CLOSED")).toBe("joining is closed");
    for (const code of [
      "AGE_REQUIREMENT_NOT_MET",
      "CHILD_GAME_PARTICIPATION_BLOCKED",
      "BLOCKED_BY_HOST",
      "AGE_VERIFICATION_REQUIRED",
      undefined,
    ]) {
      expect(notPlacedWhy(code)).toBe("the game's joining rules don't allow it");
    }
  });

  it("falls back to 'A player' when the player has no profile name", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.rows.profiles = null;
    db.insertError = { code: "P0001", message: "GAME_COMPLETED: this game has already ended." };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "refused",
      code: "GAME_COMPLETED",
      noticeSent: true,
    });
    expect(notPlaced()[0].title).toBe("Paid, not on the roster · A player");
    expect(notPlaced()[0].body).toMatch(/the game has ended/);
    error.mockRestore();
  });

  it("does not place a player the host blocked, as the join gate refuses them", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.rows.user_blocks = { blocker_id: "host-1" };
    db.blocked = true;
    const result = await addPaidPlayerToRoster("g1", "p1");
    expect(result).toEqual({ added: false, reason: "refused", noticeSent: true });
    expect(holdsPlace(result)).toBe(false);
    expect(rostered()).toHaveLength(0);
    // the gate's test: the host's own block of the player (blocker = host, blocked = player)
    expect(db.eqs).toContainEqual({ table: "user_blocks", col: "blocker_id", val: "host-1" });
    expect(db.eqs).toContainEqual({ table: "user_blocks", col: "blocked_id", val: "p1" });
    const [host, player] = notPlaced();
    // the host knows whom they blocked
    expect(host.title).toBe("Paid, not on the roster · Pat");
    expect(host.body).toMatch(/the game's joining rules don't allow it/);
    expect(player).toMatchObject({ user_id: "p1" });
  });

  it("places a player who blocked the host, as the join gate and the payment claim gate let them in", async () => {
    // enforce_host_block and payment_claim_block refuse only the host's block of the player; this one could request a
    // spot, be approved and pay, so the host's verification must not leave them paid and off the roster.
    db.rows.game_payment_settings = { requires_approval: false };
    db.rows.user_blocks = null;
    db.blocked = true;
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
    expect(rostered()).toHaveLength(1);
    expect(notPlaced()).toHaveLength(0);
    expect(db.blockChecks).toHaveLength(0);
  });

  it("names a player who blocked the host in a not-placed notice, as the host's screens do", async () => {
    // "A player" only for those who blocked the host would tell the host exactly who did (managed_profile_names names
    // them on every screen, 20261125100000).
    db.rows.game_payment_settings = { requires_approval: true };
    db.blocked = true;
    await addPaidPlayerToRoster("g1", "p1");
    expect(notPlaced()[0].title).toBe("Paid, not on the roster · Pat");
    expect(notPlaced()[0].body).toMatch(/^Pat's payment for Sunday Run/);
  });

  it("does not name a suspended player in a not-placed notice", async () => {
    db.rows.game_payment_settings = { requires_approval: true };
    db.rows.profiles = { display_name: "Pat", suspended_at: "2026-11-01T00:00:00Z" };
    await addPaidPlayerToRoster("g1", "p1");
    expect(notPlaced()[0].title).toBe("Paid, not on the roster · A player");
  });

  it("still places the player when the block check cannot be read", async () => {
    db.failing = ["user_blocks"];
    db.rows.game_payment_settings = { requires_approval: false };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
    expect(error).toHaveBeenCalledWith("[roster] block check before placing failed");
    error.mockRestore();
  });

  it("a notice that cannot be written never fails the caller", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = { code: "P0001", message: "GAME_FULL: the roster is full." };
    db.notificationsDown = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // noticeSent false: the caller must not tell the host a notice went out.
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "refused",
      code: "GAME_FULL",
      noticeSent: false,
    });
    expect(error).toHaveBeenCalledWith("[roster] not-placed notice failed", expect.any(Error));
    error.mockRestore();
  });

  it("only believes the settings row held by the game's payee, never just the newest one", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    await addPaidPlayerToRoster("g1", "p1");
    expect(
      db.eqs.filter((e) => e.table === "game_payment_settings" && e.col === "host_id"),
    ).toEqual([{ table: "game_payment_settings", col: "host_id", val: "host-1" }]);
  });

  it("with no payee it asks for no real settings row, so the game is request-to-join", async () => {
    db.payee = null;
    db.rows.game_payment_settings = null;
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toMatchObject({ added: false });
    const asked = db.eqs.find((e) => e.table === "game_payment_settings" && e.col === "host_id");
    expect(asked?.val).toBe("00000000-0000-0000-0000-000000000000");
  });
});

describe("addPaidPlayerToRoster when a check fails (a failed read is not an answer)", () => {
  /** Nothing placed, nothing sent, and the failure logged and reported. */
  async function expectCheckFailed(step: string) {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    expect(result).toEqual({ added: false, reason: "check_failed" });
    expect(holdsPlace(result)).toBe(false);
    expect(rostered()).toHaveLength(0);
    expect(db.inserts.filter((i) => i.table === "notifications")).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      `[roster] check before placing failed: ${step}`,
      expect.anything(),
    );
    expect(reports).toEqual([
      expect.stringMatching(new RegExp(`^Error: ROSTER_CHECK_FAILED: ${step}: `)),
    ]);
    error.mockRestore();
  }

  it("the payee cannot be read: not taken as a game with no settings (request-to-join)", async () => {
    db.payeeDown = true;
    db.rows.game_payment_settings = { requires_approval: false };
    await expectCheckFailed("payee");
    // Nothing more was asked on a guess.
    expect(db.eqs.filter((e) => e.table === "game_payment_settings")).toEqual([]);
  });

  it("the game cannot be read: not taken as a game that is gone", async () => {
    db.failing = ["hosted_games"];
    db.rows.game_payment_settings = { requires_approval: false };
    await expectCheckFailed("game");
  });

  it("the settings cannot be read: not taken as approval required, so no false 'not approved' notice", async () => {
    db.failing = ["game_payment_settings"];
    await expectCheckFailed("settings");
    expect(notPlaced()).toEqual([]);
  });

  it("the approval cannot be read: not taken as 'not approved'", async () => {
    db.rows.game_payment_settings = { requires_approval: true };
    db.failing = ["join_requests"];
    await expectCheckFailed("approval");
    expect(notPlaced()).toEqual([]);
  });

  it("the roster cannot be read: a refusal is told to nobody, as the player may hold the place already", async () => {
    db.rows.game_payment_settings = { requires_approval: true };
    db.failing = ["game_participants"];
    await expectCheckFailed("roster");
  });

  it("the roster cannot be read and the host blocked the player: told to nobody either", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.rows.user_blocks = { blocker_id: "host-1" };
    db.failing = ["game_participants"];
    await expectCheckFailed("roster");
  });

  it("the roster cannot be read and the join gate refuses the insert: told to nobody either", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.failing = ["game_participants"];
    db.insertError = { code: "P0001", message: "GAME_FULL: the roster is full." };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    error.mockRestore();
    expect(result).toEqual({ added: false, reason: "check_failed" });
    expect(notPlaced()).toEqual([]);
    expect(reports).toEqual([expect.stringMatching(/^Error: ROSTER_CHECK_FAILED: roster: /)]);
  });

  it("the roster cannot be read on an open game: the player is still placed (a duplicate would answer 23505)", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.failing = ["game_participants"];
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({ added: true });
    expect(rostered()).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it.each([
    ["a lost connection (empty code)", { code: "", message: "TypeError: fetch failed" }],
    ["a gateway page (no code)", { message: "502 Bad Gateway" }],
  ])(
    "an insert with no answer from the database (%s) is not a refusal: the row may be written",
    async (_label, insertError) => {
      db.rows.game_payment_settings = { requires_approval: false };
      db.insertError = insertError;
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await addPaidPlayerToRoster("g1", "p1");
      error.mockRestore();
      expect(result).toEqual({ added: false, reason: "check_failed" });
      expect(notPlaced()).toEqual([]);
      expect(reports).toEqual([expect.stringMatching(/^Error: ROSTER_CHECK_FAILED: insert: /)]);
    },
  );

  // A PostgREST code (PGRST + three digits) is longer than a SQLSTATE, but it is PostgREST's own answer to the insert, as
  // paypal.functions.ts reads it: the request was refused, nothing was written, so it is a refusal both sides are told.
  it("an insert PostgREST refused with its own PGRST code is a refusal, not a lost answer", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = {
      code: "PGRST204",
      message: "Could not find the 'position' column of 'game_participants' in the schema cache",
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await addPaidPlayerToRoster("g1", "p1");
    error.mockRestore();
    expect(result).toEqual({ added: false, reason: "refused", noticeSent: true });
    expect(holdsPlace(result)).toBe(false);
    expect(placedAfterVerify(result)).toBe(false);
    expect(reports).toEqual([]);
    const [host, player] = notPlaced();
    expect(host).toMatchObject({ user_id: "host-1", title: "Paid, not on the roster · Pat" });
    expect(host.body).toMatch(
      /couldn't be added to the roster: the game's joining rules don't allow it\./,
    );
    expect(player).toMatchObject({ user_id: "p1" });
    // PostgREST's own text reaches neither side.
    expect(JSON.stringify(notPlaced())).not.toMatch(/schema cache|PGRST/);
  });

  it("control: real answers are unchanged (no settings row is request-to-join, a real 'not approved' is told)", async () => {
    await expect(addPaidPlayerToRoster("g1", "p1")).resolves.toEqual({
      added: false,
      reason: "approval_required",
      noticeSent: true,
    });
    expect(notPlaced()).toHaveLength(2);
    expect(reports).toEqual([]);
  });

  it("the report names the check and the database's own error, scrubbed by buildErrorReport", async () => {
    db.failing = ["game_payment_settings"];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await addPaidPlayerToRoster("g1", "p1");
    error.mockRestore();
    expect(reports).toEqual([
      "Error: ROSTER_CHECK_FAILED: settings: canceling statement due to statement timeout (57014)",
    ]);
  });
});

describe("placedAfterVerify (what the host's verify call reports)", () => {
  it("is true when the player holds the place", () => {
    expect(placedAfterVerify({ added: true })).toBe(true);
    expect(placedAfterVerify({ added: false, reason: "already_on_roster" })).toBe(true);
  });

  it("is false only when both sides were sent the notice", () => {
    expect(
      placedAfterVerify({ added: false, reason: "refused", code: "GAME_FULL", noticeSent: true }),
    ).toBe(false);
    expect(placedAfterVerify({ added: false, reason: "approval_required", noticeSent: true })).toBe(
      false,
    );
  });

  it("is null when no notice went out, so the caller sends the usual verified notice", () => {
    expect(placedAfterVerify({ added: false, reason: "game_missing" })).toBeNull();
    expect(placedAfterVerify({ added: false, reason: "check_failed" })).toBeNull();
    expect(
      placedAfterVerify({ added: false, reason: "refused", code: "GAME_FULL", noticeSent: false }),
    ).toBeNull();
  });

  it("follows addPaidPlayerToRoster end to end", async () => {
    db.rows.game_payment_settings = { requires_approval: false };
    db.insertError = { code: "P0001", message: "GAME_FULL: the roster is full." };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(placedAfterVerify(await addPaidPlayerToRoster("g1", "p1"))).toBe(false);
    db.notificationsDown = true;
    expect(placedAfterVerify(await addPaidPlayerToRoster("g1", "p1"))).toBeNull();
    db.rows.hosted_games = null;
    expect(placedAfterVerify(await addPaidPlayerToRoster("g1", "p1"))).toBeNull();
    // A check that failed: never "not placed" (false), which the host's screens read as "we've sent you both a notice".
    db.rows.hosted_games = { id: "g1", host_id: "host-1", title: "Sunday Run", cancelled_at: null };
    db.notificationsDown = false;
    db.insertError = null;
    db.rows.game_payment_settings = { requires_approval: true };
    db.failing = ["join_requests"];
    expect(placedAfterVerify(await addPaidPlayerToRoster("g1", "p1"))).toBeNull();
    error.mockRestore();
  });
});
