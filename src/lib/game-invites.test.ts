import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * WP 2.0: the app sends invitations through the server functions only, with the fields they take, and turns every refusal
 * code into a sentence; a pending invitation to a game that already started is not offered.
 */
const server = vi.hoisted(() => ({
  calls: [] as { fn: string; args: Record<string, unknown> }[],
  result: null as unknown,
  error: null as { message: string } | null,
  reads: [] as { table: string; steps: unknown[][] }[],
  table: { data: null, error: null } as { data: unknown; error: unknown } | (() => never),
}));

/** A table read as a chain (select, eq, order...) that records its steps and resolves to server.table. */
function tableRead(table: string) {
  const read = { table, steps: [] as unknown[][] };
  server.reads.push(read);
  const chain: Record<string, unknown> = {};
  for (const step of ["select", "eq", "in", "order", "limit"]) {
    chain[step] = (...args: unknown[]) => {
      read.steps.push([step, ...args]);
      return chain;
    };
  }
  chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
    Promise.resolve()
      .then(() => (typeof server.table === "function" ? server.table() : server.table))
      .then(ok, bad);
  return chain;
}

// The guardian notice an accept off the roster asks for (guardian-push.functions); its own tests are elsewhere.
vi.mock("@/lib/guardian-push.functions", () => ({ pingGuardians: () => {} }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      server.calls.push({ fn, args });
      return { data: server.result, error: server.error };
    },
    from: (table: string) => tableRead(table),
  },
}));

const lib = await import("./game-invites");

beforeEach(() => {
  server.calls = [];
  server.result = null;
  server.error = null;
  server.reads = [];
  server.table = { data: null, error: null };
});

describe("sending and answering", () => {
  it("invites one player through game_invite_player, trimming the note", async () => {
    server.result = "inv-1";
    await expect(
      lib.inviteToGame("g1", "u2", { availabilityId: "p9", message: "  see you  " }),
    ).resolves.toBe("inv-1");
    expect(server.calls).toEqual([
      {
        fn: "game_invite_player",
        args: { _game: "g1", _invitee: "u2", _availability: "p9", _message: "see you" },
      },
    ]);
  });

  it("sends no note when it is blank", async () => {
    await lib.inviteToGame("g1", "u2", { message: "   " });
    expect(server.calls[0].args._message).toBeNull();
  });

  it("invites several through game_invite_players", async () => {
    server.result = { invited: 2, skipped: { GAME_FULL: 1 } };
    await expect(lib.invitePlayersToGame("g1", ["a", "b", "c"])).resolves.toEqual({
      invited: 2,
      skipped: { GAME_FULL: 1 },
    });
    expect(server.calls[0]).toEqual({
      fn: "game_invite_players",
      args: { _game: "g1", _invitees: ["a", "b", "c"], _message: null },
    });
  });

  it("answers and withdraws through their functions", async () => {
    server.result = { status: "accepted", join_request_id: "jr" };
    await expect(lib.respondToGameInvite("inv", true)).resolves.toEqual({
      status: "accepted",
      join_request_id: "jr",
    });
    await lib.cancelGameInvite("inv");
    expect(server.calls.map((c) => [c.fn, c.args])).toEqual([
      ["game_respond_invite", { _invite: "inv", _accept: true }],
      ["game_cancel_invite", { _invite: "inv" }],
    ]);
  });

  it("invites a removed player back with no post: _availability is null", async () => {
    server.result = "inv-2";
    await expect(lib.inviteToGame("g1", "u2")).resolves.toBe("inv-2");
    expect(server.calls).toEqual([
      {
        fn: "game_invite_player",
        args: { _game: "g1", _invitee: "u2", _availability: null, _message: null },
      },
    ]);
  });

  it("surfaces a refusal as an error", async () => {
    server.error = { message: "GAME_FULL: this game has no free places." };
    await expect(lib.inviteToGame("g1", "u2")).rejects.toThrow("GAME_FULL");
  });
});

describe("gameInviteErrorMessage", () => {
  it.each([
    ["NOT_GAME_HOST: only the game's host can invite players to it.", "Only the game's host"],
    ["GAME_NOT_OPEN: this game is not taking players now.", "isn't taking players"],
    ["GAME_FULL: this game has no free places.", "This game is full."],
    ["INVITE_NOT_AVAILABLE: this player can't be invited to this game.", "can't be invited"],
    ["MINOR_MESSAGING_BLOCKED:messaging_off:self", "can't be invited"],
    ["INVITE_LIMIT: at most 30 players at once.", "up to 30 players"],
    ["INVITE_LIMIT: at most 100 invitations a day.", "100 invites a day"],
    ["AGE_VERIFICATION_REQUIRED: add your date of birth", "date of birth"],
    ["something else entirely", "Something went wrong"],
  ])("%s", (raw, expected) => {
    expect(lib.gameInviteErrorMessage(new Error(raw))).toContain(expected);
  });

  it("never shows the raw code", () => {
    expect(lib.gameInviteErrorMessage(new Error("INVITE_NOT_AVAILABLE: x"))).not.toMatch(
      /[A-Z]{4,}_/,
    );
  });
});

describe("pendingFor", () => {
  const NOW = new Date("2026-11-20T12:00:00Z");
  const row = (id: string, status: string, date: string | null) =>
    ({
      id,
      status,
      game: date
        ? {
            id: "g",
            title: "Run",
            sport: "basketball",
            date,
            location: null,
            timezone: null,
            host_id: "h",
          }
        : null,
    }) as unknown as Parameters<typeof lib.pendingFor>[0][number];

  it("keeps pending invitations to games still ahead", () => {
    const out = lib.pendingFor(
      [
        row("ahead", "pending", "2026-11-21T18:00:00Z"),
        row("started", "pending", "2026-11-20T11:00:00Z"),
        row("answered", "accepted", "2026-11-21T18:00:00Z"),
        row("nogame", "pending", null),
      ],
      NOW,
    );
    expect(out.map((r) => r.id)).toEqual(["ahead"]);
  });
});

describe("listGameRemovals", () => {
  it("reads the game's removal records, newest first", async () => {
    server.table = {
      data: [
        { user_id: "u2", removed_at: "2026-11-28T18:00:00Z" },
        { user_id: "u1", removed_at: "2026-11-27T18:00:00Z" },
      ],
      error: null,
    };
    await expect(lib.listGameRemovals("g1")).resolves.toEqual([
      { user_id: "u2", removed_at: "2026-11-28T18:00:00Z" },
      { user_id: "u1", removed_at: "2026-11-27T18:00:00Z" },
    ]);
    expect(server.reads).toEqual([
      {
        table: "game_removals",
        steps: [
          ["select", "user_id, removed_at"],
          ["eq", "game_id", "g1"],
          ["order", "removed_at", { ascending: false }],
        ],
      },
    ]);
  });

  it("answers none when there are none", async () => {
    server.table = { data: null, error: null };
    await expect(lib.listGameRemovals("g1")).resolves.toEqual([]);
  });

  it("answers none on a failed read or a missing table, so the section stays hidden", async () => {
    server.table = { data: null, error: { code: "42P01", message: "relation does not exist" } };
    await expect(lib.listGameRemovals("g1")).resolves.toEqual([]);
    server.table = () => {
      throw new Error("network down");
    };
    await expect(lib.listGameRemovals("g1")).resolves.toEqual([]);
  });

  it("asks for nothing without a game", async () => {
    await expect(lib.listGameRemovals("")).resolves.toEqual([]);
    expect(server.reads).toEqual([]);
  });
});

describe("readableProfileNames and inviteeNames", () => {
  it("answers only the profiles the viewer could read, a blank name as Player", async () => {
    // u3's row did not come back: a block either way, a suspension or a private profile hides it.
    server.table = {
      data: [
        { id: "u1", display_name: "  Ana " },
        { id: "u2", display_name: "Player" },
        { id: "u4", display_name: "  " },
      ],
      error: null,
    };
    await expect(lib.readableProfileNames(["u1", "u2", "u3", "u4", "u1"])).resolves.toEqual({
      u1: "Ana",
      u2: "Player",
      u4: "Player",
    });
    expect(server.reads).toEqual([
      {
        table: "profiles",
        steps: [
          ["select", "id, display_name"],
          ["in", "id", ["u1", "u2", "u3", "u4"]],
        ],
      },
    ]);
  });

  it("throws when the read fails, so a caller can fail closed", async () => {
    server.table = { data: null, error: { message: "boom" } };
    await expect(lib.readableProfileNames(["u1"])).rejects.toEqual({ message: "boom" });
  });

  it("reads nothing for no ids", async () => {
    await expect(lib.readableProfileNames([])).resolves.toEqual({});
    expect(server.reads).toEqual([]);
  });

  it("inviteeNames keeps its answer: every id, an unreadable one as Player, a failed read as all Player", async () => {
    server.table = {
      data: [
        { id: "u1", display_name: "  Ana " },
        { id: "u4", display_name: null },
      ],
      error: null,
    };
    await expect(lib.inviteeNames(["u1", "u3", "u4"])).resolves.toEqual({
      u1: "Ana",
      u3: "Player",
      u4: "Player",
    });
    server.table = { data: null, error: { message: "boom" } };
    await expect(lib.inviteeNames(["u1", "u3"])).resolves.toEqual({ u1: "Player", u3: "Player" });
    await expect(lib.inviteeNames([])).resolves.toEqual({});
  });
});
