import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Restore in the moderation queue undoes only what this report's own action did (owner decisions 2026-11-28 a and b,
 * moderation-restore.ts), for every report type: the account's suspension or ban, and the hide on its game, reel or
 * post. A suspension, ban or hide that another report, a superadmin or anything else made stays, and the queue card
 * says so before Restore runs. These tests run Restore against a small in-memory database that applies each query's
 * filters the way PostgREST does, so they check what is left in the rows, not only which calls were made.
 */

// A server function is its handler for these tests: validate the input, then run it.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg?: { data?: unknown }) =>
          fn({ data: validate(arg?.data), context: { userId: "mod-1", supabase: {} } });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Row = Record<string, unknown>;
type Filter = [kind: "eq" | "in" | "like", column: string, value: unknown];
type Write = { table: string; set: Row; filters: Filter[] };

const h = vi.hoisted(() => ({
  db: {} as Record<string, Row[]>,
  writes: [] as Write[],
  /** Runs just before a write: what someone else does between Restore's read and its write. */
  beforeWrite: null as null | ((table: string) => void),
  failWrite: null as null | ((table: string) => boolean),
  failRead: null as null | ((table: string) => boolean),
  audit: vi.fn(async (..._args: unknown[]) => ({ logged: true })),
}));

vi.mock("@/lib/moderation.server", () => ({ assertModerator: async () => undefined }));
vi.mock("@/lib/audit-log.server", () => ({ logAdminAction: h.audit }));
vi.mock("@/integrations/supabase/client.server", () => {
  /** A timestamptz as Postgres compares it: one instant, to the microsecond, whatever its spelling. */
  const instant = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const m =
      /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
        v,
      );
    if (!m) return null;
    const z = m[4];
    const zone = z === "Z" ? "Z" : z.length === 3 ? `${z}:00` : `${z.slice(0, 3)}:${z.slice(-2)}`;
    return `${Date.parse(`${m[1]}T${m[2]}${zone}`)}.${(m[3] ?? "").padEnd(6, "0")}`;
  };
  const same = (a: unknown, b: unknown) => {
    const x = instant(a);
    const y = instant(b);
    return x !== null && y !== null ? x === y : a === b;
  };
  const like = (v: unknown, pattern: string) =>
    typeof v === "string" &&
    new RegExp(
      `^${pattern
        .split("%")
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    ).test(v);
  const matches = (row: Row, filters: Filter[]) =>
    filters.every(([kind, col, val]) =>
      kind === "eq"
        ? same(row[col], val)
        : kind === "in"
          ? (val as unknown[]).some((x) => same(row[col], x))
          : like(row[col], val as string),
    );

  const supabaseAdmin = {
    from(table: string) {
      let op: "select" | "update" | "insert" = "select";
      let set: Row = {};
      let returning = false;
      const filters: Filter[] = [];
      const run = async (single: boolean) => {
        const rows = (h.db[table] ??= []);
        if (op === "insert") {
          rows.push({ ...set });
          return { data: null, error: null };
        }
        if (op === "select") {
          if (h.failRead?.(table)) return { data: null, error: { message: "read failed" } };
          const found = rows.filter((r) => matches(r, filters)).map((r) => ({ ...r }));
          return { data: single ? (found[0] ?? null) : found, error: null };
        }
        h.beforeWrite?.(table);
        h.writes.push({ table, set, filters: [...filters] });
        if (h.failWrite?.(table)) return { data: null, error: { message: "write failed" } };
        const hit = rows.filter((r) => matches(r, filters));
        for (const r of hit) Object.assign(r, set);
        return { data: returning ? hit.map((r) => ({ id: r.id })) : null, error: null };
      };
      const q = {
        select() {
          if (op === "update") returning = true;
          return q;
        },
        update(values: Row) {
          op = "update";
          set = values;
          return q;
        },
        insert(values: Row) {
          op = "insert";
          set = values;
          return q;
        },
        eq(col: string, val: unknown) {
          filters.push(["eq", col, val]);
          return q;
        },
        in(col: string, vals: unknown[]) {
          filters.push(["in", col, vals]);
          return q;
        },
        like(col: string, pattern: string) {
          filters.push(["like", col, pattern]);
          return q;
        },
        order: () => q,
        limit: () => q,
        maybeSingle: () => run(true),
        then(resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) {
          return run(false).then(resolve, reject);
        },
      };
      return q;
    },
  };
  return { supabaseAdmin };
});

import { applyModerationAction, listReports } from "@/lib/moderation.functions";
import {
  MESSAGE_STAYS_REMOVED,
  RESTORE_KEEPS,
  RESTORE_READ_FAILED,
  keptSentence,
} from "@/lib/moderation-restore";

/** This report's action: the change's timestamp and the report's reviewed_at, as PostgREST returns them. */
const T_MINE = "2026-11-27T11:00:00.123+00:00";
/** Later: a superadmin, another moderator or another report, or a later change to this report. */
const T_LATER = "2026-11-27T12:30:00.456+00:00";
/** Earlier: what was in place before this report's action. */
const T_EARLIER = "2026-11-26T09:00:00.789+00:00";
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const report = (over: Row = {}): Row => ({
  id: ME,
  subject_type: "user",
  reason: "harassment",
  details: null,
  status: "resolved",
  created_at: "2026-11-27T10:00:00Z",
  reviewed_at: T_MINE,
  resolution_notes: null,
  reporter_id: "reporter",
  reported_id: "author",
  game_id: null,
  conversation_id: null,
  message_id: null,
  reel_id: null,
  post_id: null,
  post_body_md5: null,
  ...over,
});
/** Another report about the same account or content that a moderator acted on. */
const other = (over: Row = {}): Row => report({ id: OTHER, reviewed_at: T_LATER, ...over });
const author = (over: Row = {}): Row => ({
  id: "author",
  display_name: "Coach Al",
  suspended_at: null,
  suspended_reason: null,
  moderation_state: "active",
  ...over,
});
const banned = (at: string, state = "banned") =>
  author({ suspended_at: at, suspended_reason: "Moderation action: ban", moderation_state: state });

const row = (table: string, id: unknown) => h.db[table]?.find((r) => r.id === id);
const profileNow = () => row("profiles", "author");
const thisReport = () => row("user_reports", ME);
const writesTo = (table: string) => h.writes.filter((w) => w.table === table);
const auditEntry = () => h.audit.mock.calls.at(-1)?.[2] as Record<string, unknown>;

const restore = () =>
  applyModerationAction({ data: { reportId: ME, action: "restore", reason: "appeal upheld" } });
const act = (action: string, reportId = ME) =>
  applyModerationAction({ data: { reportId, action, reason: "abuse" } });

const accountStays = (state: "banned" | "suspended", why: string) =>
  keptSentence({ target: "account", state, why });
const WHO = RESTORE_KEEPS.account;

beforeEach(() => {
  h.db = {};
  h.writes = [];
  h.beforeWrite = null;
  h.failWrite = null;
  h.failRead = null;
  h.audit.mockClear();
});

describe("Restore on an account (a suspension or ban)", () => {
  it("lifts the ban this report's own Ban made", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    const out = await restore();
    expect(out.summary).toBe("Ban lifted.");
    expect(profileNow()).toMatchObject({
      suspended_at: null,
      suspended_reason: null,
      moderation_state: "active",
    });
    // only while suspended_at still holds this report's ban
    expect(writesTo("profiles")[0].filters).toEqual([
      ["eq", "id", "author"],
      ["eq", "suspended_at", T_MINE],
    ]);
    expect(thisReport()).toMatchObject({
      status: "dismissed",
      resolution_notes: "Ban lifted. — appeal upheld",
    });
    expect(auditEntry()).toMatchObject({
      action: "user.restore",
      metadata: { restore: { lifted: [{ what: "account", state: "banned" }], kept: [] } },
    });
  });

  it("lifts the suspension this report's own Suspend made", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account suspended" })];
    h.db.profiles = [banned(T_MINE, "suspended")];
    const out = await restore();
    expect(out.summary).toBe("Suspension lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });

  it("keeps a later ban by another report, and says where a superadmin lifts it", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account suspended — abuse" }),
      other({ resolution_notes: "Account banned — spam" }),
    ];
    h.db.profiles = [banned(T_LATER)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.otherReport)}`);
    expect(out.summary).toContain("/superadmin, Users & profiles, Restore account");
    expect(thisReport()?.status).toBe("dismissed");
  });

  it("keeps an earlier ban by another report that this report's own suspension overwrote", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account suspended — abuse" }),
      other({ resolution_notes: "Account banned — spam", reviewed_at: T_EARLIER }),
    ];
    // this report's Suspend rewrote suspended_at (and the state) over the other report's ban
    h.db.profiles = [banned(T_MINE, "suspended")];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_MINE, moderation_state: "suspended" });
    expect(out.summary).toBe(`Nothing undone. ${accountStays("suspended", WHO.otherReport)}`);
  });

  it("counts only another report whose action is in force and whose notes say it suspended or banned", async () => {
    h.db.user_reports = [
      report({ resolution_notes: "Account banned — abuse" }),
      other({ resolution_notes: "Account banned — spam", status: "dismissed" }),
      other({ id: "33333333-3333-4333-8333-333333333333", resolution_notes: "Game hidden" }),
      other({ id: "44444444-4444-4444-8444-444444444444", resolution_notes: null }),
    ];
    h.db.profiles = [banned(T_MINE)];
    expect((await restore()).summary).toBe("Ban lifted.");
  });

  it("keeps a ban a superadmin made, whatever this report's notes say", async () => {
    // a superadmin's suspension (superadminSuspendUser) writes suspended_at, not moderation_state
    for (const notes of ["Account banned — abuse", null, "Warning issued"]) {
      h.db.user_reports = [report({ resolution_notes: notes })];
      h.db.profiles = [banned(T_LATER, "active")];
      h.writes = [];
      const out = await restore();
      expect(writesTo("profiles")).toEqual([]);
      expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "active" });
      expect(out.summary).toBe(
        `Nothing undone. ${accountStays("suspended", notes?.startsWith("Account") ? WHO.changedSince : WHO.notThisReport)}`,
      );
    }
  });

  it("keeps a superadmin's later suspension of an account this report suspended", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account suspended — abuse" })];
    // the superadmin's suspension moved suspended_at; moderation_state is still this report's
    h.db.profiles = [banned(T_LATER, "suspended")];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "suspended" });
    expect(out.summary).toBe(`Nothing undone. ${accountStays("suspended", WHO.changedSince)}`);
  });

  it("keeps the ban once this report's reviewed_at changed after its Ban", async () => {
    // a status change or a second action on the report re-stamps reviewed_at: the rule fails safe
    h.db.user_reports = [
      report({
        resolution_notes: "Account banned — abuse",
        status: "escalated",
        reviewed_at: T_LATER,
      }),
    ];
    h.db.profiles = [banned(T_MINE)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`);
  });

  it("leaves moderation_state as it is once a superadmin lifted only the suspension", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [author({ moderation_state: "banned" })];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(profileNow()?.moderation_state).toBe("banned");
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`);
  });

  it("does not lift a suspension at the same instant that this report's notes do not claim", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    const out = await restore();
    expect(writesTo("profiles")).toEqual([]);
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.notThisReport)}`);
  });

  it("keeps a ban made between its read and its write", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.beforeWrite = (table) => {
      if (table === "profiles") Object.assign(profileNow()!, { suspended_at: T_LATER });
    };
    const out = await restore();
    expect(writesTo("profiles")).toHaveLength(1);
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.changedSince)}`);
  });

  it("says so when lifting the ban failed", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.failWrite = (table) => table === "profiles";
    const out = await restore();
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", "lifting it failed")}`);
    expect(thisReport()?.status).toBe("dismissed");
  });

  it("lifts no suspension on a report whose own action hid content", async () => {
    h.db.user_reports = [
      report({ subject_type: "game", game_id: "g-1", resolution_notes: "Game hidden" }),
    ];
    h.db.hosted_games = [{ id: "g-1", title: "Sunday run", hidden_at: T_MINE }];
    h.db.profiles = [banned(T_EARLIER)];
    const out = await restore();
    expect(row("hosted_games", "g-1")?.hidden_at).toBeNull();
    expect(profileNow()).toMatchObject({ suspended_at: T_EARLIER, moderation_state: "banned" });
    expect(out.summary).toBe(`Game unhidden. ${accountStays("banned", WHO.notThisReport)}`);
    expect(auditEntry()).toMatchObject({
      metadata: {
        restore: {
          lifted: [{ what: "game", state: "hidden" }],
          kept: [{ what: "account", state: "banned", why: WHO.notThisReport }],
        },
      },
    });
  });

  it("a second Restore of the same report undoes nothing more", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    await restore();
    // the account is banned again later; the report's notes no longer say it banned anyone
    Object.assign(profileNow()!, { suspended_at: T_LATER, moderation_state: "banned" });
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe(`Nothing undone. ${accountStays("banned", WHO.notThisReport)}`);
  });
});

describe("Restore and a warning", () => {
  it("clears a warning, as before, whatever issued it, while the account is not suspended", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    const out = await restore();
    expect(out.summary).toBe("Warning cleared.");
    expect(profileNow()?.moderation_state).toBe("active");
    expect(writesTo("profiles")[0]).toMatchObject({
      set: { moderation_state: "active" },
      filters: [
        ["eq", "id", "author"],
        ["eq", "moderation_state", "warned"],
      ],
    });
  });

  it("never turns a suspension or ban that lands meanwhile into active", async () => {
    h.db.user_reports = [report({ resolution_notes: "Warning issued — abuse" })];
    h.db.profiles = [author({ moderation_state: "warned" })];
    h.beforeWrite = (table) => {
      if (table === "profiles") Object.assign(profileNow()!, banned(T_LATER));
    };
    const out = await restore();
    expect(profileNow()).toMatchObject({ suspended_at: T_LATER, moderation_state: "banned" });
    expect(out.summary).toBe("Nothing to undo.");
  });
});

describe.each([
  { target: "game", table: "hosted_games", idCol: "game_id", notes: "Game hidden", noun: "Game" },
  {
    target: "reel",
    table: "highlight_reels",
    idCol: "reel_id",
    notes: "Reel hidden",
    noun: "Reel",
  },
  { target: "post", table: "posts", idCol: "post_id", notes: "Post hidden", noun: "Post" },
] as const)("Restore on a $target report", ({ target, table, idCol, notes, noun }) => {
  const ID = `${target}-1`;
  const mine = (over: Row = {}) =>
    report({ subject_type: target, [idCol]: ID, resolution_notes: `${notes} — abuse`, ...over });
  const content = (hidden_at: string | null) => ({
    id: ID,
    title: "Sunday run",
    body: "x",
    hidden_at,
  });
  const stays = (why: string) => keptSentence({ target, state: "hidden", why });
  const WHY = RESTORE_KEEPS[target];
  const hiddenNow = () => row(table, ID)?.hidden_at;

  it(`Remove content writes one timestamp to the ${target}'s hidden_at and the report's reviewed_at`, async () => {
    h.db.user_reports = [
      report({ subject_type: target, [idCol]: ID, status: "new", reviewed_at: null }),
    ];
    h.db[table] = [content(null)];
    expect((await act("remove_content")).summary).toBe(notes);
    expect(hiddenNow()).toEqual(expect.any(String));
    expect(thisReport()?.reviewed_at).toBe(hiddenNow());
  });

  it(`unhides the ${target} this report's own Remove content hid`, async () => {
    h.db.user_reports = [mine()];
    h.db[table] = [content(T_MINE)];
    const out = await restore();
    expect(out.summary).toBe(`${noun} unhidden.`);
    expect(hiddenNow()).toBeNull();
    expect(writesTo(table)[0].filters).toEqual([
      ["eq", "id", ID],
      ["eq", "hidden_at", T_MINE],
    ]);
  });

  it(`keeps a ${target} hidden that a superadmin hid later`, async () => {
    h.db.user_reports = [mine()];
    h.db[table] = [content(T_LATER)];
    const out = await restore();
    expect(writesTo(table)).toEqual([]);
    expect(hiddenNow()).toBe(T_LATER);
    expect(out.summary).toBe(`Nothing undone. ${stays(WHY.changedSince)}`);
  });

  it(`keeps a ${target} hidden that another report's Remove content hid later`, async () => {
    h.db.user_reports = [
      mine(),
      other({ subject_type: target, [idCol]: ID, resolution_notes: notes }),
    ];
    h.db[table] = [content(T_LATER)];
    const out = await restore();
    expect(writesTo(table)).toEqual([]);
    expect(out.summary).toBe(`Nothing undone. ${stays(WHY.otherReport)}`);
  });

  it(`keeps a ${target} hidden while another report about it is acted on, even with this report's own hide`, async () => {
    h.db.user_reports = [mine(), other({ subject_type: target, [idCol]: ID, status: "actioned" })];
    h.db[table] = [content(T_MINE)];
    const out = await restore();
    expect(hiddenNow()).toBe(T_MINE);
    expect(out.summary).toBe(`Nothing undone. ${stays(WHY.otherReport)}`);
  });

  it(`keeps a ${target} hidden that this report's notes do not say it hid, even at the same instant`, async () => {
    for (const n of [null, "Warning issued — abuse", `${noun} unhidden. — x`]) {
      h.db.user_reports = [mine({ resolution_notes: n })];
      h.db[table] = [content(T_MINE)];
      h.writes = [];
      const out = await restore();
      expect(writesTo(table)).toEqual([]);
      expect(out.summary).toBe(`Nothing undone. ${stays(WHY.notThisReport)}`);
    }
  });

  it(`keeps the ${target} hidden once this report's reviewed_at changed after its Remove content`, async () => {
    h.db.user_reports = [mine({ status: "investigating", reviewed_at: T_LATER })];
    h.db[table] = [content(T_MINE)];
    const out = await restore();
    expect(hiddenNow()).toBe(T_MINE);
    expect(out.summary).toBe(`Nothing undone. ${stays(WHY.changedSince)}`);
  });

  it(`keeps a hide on the ${target} made between its read and its write`, async () => {
    h.db.user_reports = [mine()];
    h.db[table] = [content(T_MINE)];
    h.beforeWrite = (t) => {
      if (t === table) row(table, ID)!.hidden_at = T_LATER;
    };
    const out = await restore();
    expect(hiddenNow()).toBe(T_LATER);
    expect(out.summary).toBe(`Nothing undone. ${stays(WHY.changedSince)}`);
  });

  it(`writes nothing to a ${target} that is not hidden`, async () => {
    h.db.user_reports = [mine()];
    h.db[table] = [content(null)];
    const out = await restore();
    expect(writesTo(table)).toEqual([]);
    expect(out.summary).toBe("Nothing to undo.");
  });
});

describe("Restore on a message report", () => {
  it("never brings a removed message back, and says so", async () => {
    h.db.user_reports = [
      report({
        subject_type: "message",
        message_id: "m-1",
        resolution_notes: "Message removed — abuse",
      }),
    ];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: T_MINE, conversation_id: "c-1" }];
    const out = await restore();
    expect(writesTo("messages")).toEqual([]);
    expect(row("messages", "m-1")?.deleted_at).toBe(T_MINE);
    expect(out.summary).toBe(
      `Nothing undone. ${keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED })}`,
    );
  });
});

describe("Suspend and Ban", () => {
  it.each(["suspend", "ban"])(
    "%s writes one timestamp to suspended_at and the report's reviewed_at",
    async (a) => {
      h.db.user_reports = [report({ status: "new", reviewed_at: null })];
      h.db.profiles = [author()];
      await act(a);
      expect(profileNow()?.suspended_at).toEqual(expect.any(String));
      expect(thisReport()?.reviewed_at).toBe(profileNow()?.suspended_at);
    },
  );

  it("Ban then Restore of the same report lifts exactly that ban", async () => {
    h.db.user_reports = [report({ status: "new", reviewed_at: null })];
    h.db.profiles = [author()];
    await act("ban");
    expect(profileNow()?.moderation_state).toBe("banned");
    expect((await restore()).summary).toBe("Ban lifted.");
    expect(profileNow()).toMatchObject({ suspended_at: null, moderation_state: "active" });
  });
});

describe("Restore when it cannot read", () => {
  it("changes nothing, keeps the report as it was, and says so", async () => {
    h.db.user_reports = [report({ resolution_notes: "Account banned — abuse" })];
    h.db.profiles = [banned(T_MINE)];
    h.failRead = (table) => table === "profiles";
    await expect(restore()).rejects.toThrow(RESTORE_READ_FAILED);
    expect(h.writes).toEqual([]);
    expect(thisReport()?.status).toBe("resolved");
  });
});

describe("listReports: what the card says Restore keeps", () => {
  it("gives every report the sentences Restore would keep, from the same rule", async () => {
    const id = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`;
    h.db.user_reports = [
      // this report's own ban: nothing kept
      report({ id: id(1), resolution_notes: "Account banned — abuse", reported_id: "a1" }),
      // a superadmin's later suspension
      report({ id: id(2), resolution_notes: "Account suspended", reported_id: "a2" }),
      // a game this report did not hide, whose host another report banned
      report({
        id: id(3),
        subject_type: "game",
        game_id: "g-1",
        resolution_notes: null,
        reported_id: "a3",
      }),
      other({ id: id(4), resolution_notes: "Account banned — spam", reported_id: "a3" }),
      // a reel hidden again later
      report({
        id: id(5),
        subject_type: "reel",
        reel_id: "r-1",
        resolution_notes: "Reel hidden",
        reported_id: "a4",
      }),
      // a removed message
      report({ id: id(6), subject_type: "message", message_id: "m-1", reported_id: "a4" }),
      // this report's own hide on a game and on a reel, each with another report about it acted on
      report({
        id: id(7),
        subject_type: "game",
        game_id: "g-2",
        resolution_notes: "Game hidden",
        reported_id: "a5",
      }),
      other({ id: id(8), subject_type: "game", game_id: "g-2", reported_id: "a5" }),
      report({
        id: id(9),
        subject_type: "reel",
        reel_id: "r-2",
        resolution_notes: "Reel hidden",
        reported_id: "a5",
      }),
      other({
        id: "99999999-0000-4000-8000-000000000001",
        subject_type: "reel",
        reel_id: "r-2",
        status: "actioned",
        reported_id: "a5",
      }),
    ];
    h.db.profiles = [
      author({ id: "a1", suspended_at: T_MINE, moderation_state: "banned" }),
      author({ id: "a2", suspended_at: T_LATER, moderation_state: "suspended" }),
      author({ id: "a3", suspended_at: T_LATER, moderation_state: "banned" }),
      author({ id: "a4", moderation_state: "warned" }),
      author({ id: "a5" }),
    ];
    h.db.hosted_games = [
      { id: "g-1", title: "Sunday run", hidden_at: T_EARLIER },
      { id: "g-2", title: "Friday run", hidden_at: T_MINE },
    ];
    h.db.highlight_reels = [
      { id: "r-1", title: "Clip", hidden_at: T_LATER },
      { id: "r-2", title: "Clip 2", hidden_at: T_MINE },
    ];
    h.db.messages = [{ id: "m-1", body: "x", deleted_at: T_MINE, conversation_id: "c-1" }];

    const out = await listReports({ data: { status: "all", subjectType: "all" } });
    const keeps = Object.fromEntries(out.reports.map((r) => [r.id, r.restoreKeeps]));
    expect(keeps).toEqual({
      [id(1)]: [],
      [id(2)]: [accountStays("suspended", WHO.changedSince)],
      [id(3)]: [
        accountStays("banned", WHO.otherReport),
        keptSentence({ target: "game", state: "hidden", why: RESTORE_KEEPS.game.notThisReport }),
      ],
      // the other report's own ban, still in place: Restore on that report would lift it
      [id(4)]: [],
      [id(5)]: [
        keptSentence({ target: "reel", state: "hidden", why: RESTORE_KEEPS.reel.changedSince }),
      ],
      [id(6)]: [keptSentence({ target: "message", state: "removed", why: MESSAGE_STAYS_REMOVED })],
      [id(7)]: [
        keptSentence({ target: "game", state: "hidden", why: RESTORE_KEEPS.game.otherReport }),
      ],
      [id(8)]: [
        keptSentence({ target: "game", state: "hidden", why: RESTORE_KEEPS.game.otherReport }),
      ],
      [id(9)]: [
        keptSentence({ target: "reel", state: "hidden", why: RESTORE_KEEPS.reel.otherReport }),
      ],
      "99999999-0000-4000-8000-000000000001": [
        keptSentence({ target: "reel", state: "hidden", why: RESTORE_KEEPS.reel.otherReport }),
      ],
    });
  });
});

describe("the audit entry", () => {
  it("records what Restore lifted and what it kept, unredacted", async () => {
    const { sanitizeAuditValue } =
      await vi.importActual<typeof import("@/lib/audit-log.server")>("@/lib/audit-log.server");
    h.db.user_reports = [
      report({ subject_type: "reel", reel_id: "r-1", resolution_notes: "Reel hidden — abuse" }),
    ];
    h.db.highlight_reels = [{ id: "r-1", title: "Clip", hidden_at: T_MINE }];
    h.db.profiles = [author({ moderation_state: "warned", suspended_at: T_LATER })];
    await restore();
    const meta = auditEntry().metadata;
    expect(meta).toEqual({
      restore: {
        lifted: [
          { what: "warning", state: "warned" },
          { what: "reel", state: "hidden" },
        ],
        kept: [{ what: "account", state: "suspended", why: WHO.notThisReport }],
      },
    });
    expect(sanitizeAuditValue(meta)).toEqual(meta);
  });
});
