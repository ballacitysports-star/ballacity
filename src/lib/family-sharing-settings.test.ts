/**
 * The Parent Center's family sharing and public XP switches, on the server (family-clips.functions.ts,
 * public-xp.functions.ts). A failed read of the child's controls used to answer the default (links, team and public XP
 * off; the child's own view on), so a guardian could be shown OFF while it was ON. A failed read now throws words,
 * never the database's text, with the failure behind them for the error reporter; a read that finds no row still
 * answers the default. On the writes, a failed guardian check is an error, not the refusal. Turning a sharing switch
 * off saves OFF first; if stopping what it shared then fails, the error says OFF is saved but the stop did not finish,
 * never "couldn't save" and never a success. These run the real server functions with the database faked, as
 * listings-reads.test.ts does. A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CHILD = "66666666-6666-4666-8666-666666666666";
const USER = "77777777-7777-4777-8777-777777777777";

type Call = [string, unknown[]];
type Answer = { data?: unknown; error?: unknown };

const h = vi.hoisted(() => {
  const state = {
    /** What an awaited query on `table` answers, from the calls that built it. */
    table: {} as Record<
      string,
      (calls: [string, unknown[]][]) => { data?: unknown; error?: unknown }
    >,
    rpc: {} as Record<string, () => { data?: unknown; error?: unknown }>,
    built: [] as { client: string; table: string; calls: [string, unknown[]][] }[],
  };
  /** A query builder: every method chains and records itself; awaiting it gives the table's answer. */
  const client = (name: string) => ({
    from(table: string) {
      const calls: [string, unknown[]][] = [];
      state.built.push({ client: name, table, calls });
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "is", "maybeSingle", "upsert", "update", "insert"]) {
        q[m] = (...args: unknown[]) => {
          calls.push([m, args]);
          return q;
        };
      }
      q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => ({ data: null, error: null, ...(state.table[table]?.(calls) ?? {}) }))
          .then(ok, ko);
      return q;
    },
    async rpc(fn: string, args: unknown) {
      state.built.push({ client: name, table: `rpc:${fn}`, calls: [["rpc", [args]]] });
      return { data: null, error: null, ...(state.rpc[fn]?.() ?? {}) };
    },
  });
  return { state, admin: client("admin"), user: client("user") };
});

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
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: h.admin }));

import {
  getChildFamilySharing,
  getChildFamilyView,
  setChildFamilySharing,
  setChildFamilyView,
} from "./family-clips.functions";
import { getChildPublicXp, setChildPublicXp } from "./public-xp.functions";
import { failureBehind } from "./error-report";

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
const call = (fn: unknown, data: unknown) =>
  (fn as Run)({ data, context: { userId: USER, supabase: h.user } });

/** The database's own text, which must never reach the browser. */
const RAW = {
  message: "permission denied for table child_controls: Key (child_user_id)=(secret-value)",
  code: "42501",
};

const SHARING_WORDS = "Couldn't load your sharing settings. Please try again.";
const XP_WORDS = "Couldn't load this setting. Please try again.";
const SAVE_WORDS = "Couldn't save this setting. Please try again.";
const OFF_UNFINISHED =
  "Sharing is off, but some shared items couldn't be stopped. Please try again.";
const NOT_GUARDIAN = "Only a verified parent or guardian can change this.";

/** Runs `p`, expecting it to throw `words` with `behind` (RAW by default) behind it and none of RAW's text. */
async function expectWords(p: Promise<unknown>, words: string, behind: unknown = RAW) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(words);
  expect((error as Error).message).not.toContain("permission denied");
  expect((error as Error).message).not.toContain("secret-value");
  expect(failureBehind(error)).toEqual(behind);
}

const ran = (table: string, method?: string) =>
  h.state.built.some((b) => b.table === table && (!method || b.calls.some(([m]) => m === method)));
const controls = (answer: Answer) => {
  h.state.table.child_controls = () => answer;
};

beforeEach(() => {
  h.state.built = [];
  h.state.table = {};
  h.state.rpc = { is_guardian_of: () => ({ data: true, error: null }) };
});

describe("reading the switches", () => {
  it("getChildFamilySharing throws words, not 'both off', when the read fails", async () => {
    controls({ data: null, error: RAW });
    await expectWords(call(getChildFamilySharing, { childUserId: CHILD }), SHARING_WORDS);
  });

  it("getChildFamilySharing answers off for a child with no row yet, and what is stored otherwise", async () => {
    controls({ data: null, error: null });
    expect(await call(getChildFamilySharing, { childUserId: CHILD })).toEqual({
      links: false,
      team: false,
    });
    controls({
      data: { family_posts_link_sharing: true, family_posts_team_sharing: false },
      error: null,
    });
    expect(await call(getChildFamilySharing, { childUserId: CHILD })).toEqual({
      links: true,
      team: false,
    });
  });

  it("getChildFamilyView throws words, not 'on', when the read fails", async () => {
    controls({ data: null, error: RAW });
    await expectWords(call(getChildFamilyView, { childUserId: CHILD }), SHARING_WORDS);
  });

  it("getChildFamilyView answers on for a child with no row yet, and what is stored otherwise", async () => {
    controls({ data: null, error: null });
    expect(await call(getChildFamilyView, { childUserId: CHILD })).toEqual({ enabled: true });
    controls({ data: { family_posts_child_view: false }, error: null });
    expect(await call(getChildFamilyView, { childUserId: CHILD })).toEqual({ enabled: false });
  });

  it("getChildPublicXp throws words, not 'off', when the read fails", async () => {
    controls({ data: null, error: RAW });
    await expectWords(call(getChildPublicXp, { childUserId: CHILD }), XP_WORDS);
  });

  it("getChildPublicXp answers off for a child with no row yet, and what is stored otherwise", async () => {
    controls({ data: null, error: null });
    expect(await call(getChildPublicXp, { childUserId: CHILD })).toEqual({ enabled: false });
    controls({ data: { public_xp: true }, error: null });
    expect(await call(getChildPublicXp, { childUserId: CHILD })).toEqual({ enabled: true });
  });

  it("reads with the guardian's own client, so row-level security still decides", async () => {
    controls({ data: null, error: null });
    await call(getChildFamilySharing, { childUserId: CHILD });
    await call(getChildFamilyView, { childUserId: CHILD });
    await call(getChildPublicXp, { childUserId: CHILD });
    expect(h.state.built.map((b) => b.client)).toEqual(["user", "user", "user"]);
  });
});

const WRITES = [
  ["setChildFamilyView", setChildFamilyView, { childUserId: CHILD, enabled: true }],
  [
    "setChildFamilySharing",
    setChildFamilySharing,
    { childUserId: CHILD, kind: "link", enabled: true },
  ],
  ["setChildPublicXp", setChildPublicXp, { childUserId: CHILD, enabled: true }],
] as const;

describe("saving the switches", () => {
  it.each(WRITES)(
    "%s: a failed guardian check is an error, not the refusal, and nothing is written",
    async (_name, fn, data) => {
      h.state.rpc.is_guardian_of = () => ({ data: null, error: RAW });
      await expectWords(call(fn, data), SAVE_WORDS);
      expect(ran("child_controls")).toBe(false);
      expect(ran("family_audit_log")).toBe(false);
    },
  );

  it.each(WRITES)(
    "%s: still refuses with the same words, and writes nothing, for someone who is not the guardian",
    async (_name, fn, data) => {
      h.state.rpc.is_guardian_of = () => ({ data: false, error: null });
      await expect(call(fn, data)).rejects.toThrow(NOT_GUARDIAN);
      expect(ran("child_controls")).toBe(false);
      h.state.rpc.is_guardian_of = () => ({ data: null, error: null });
      await expect(call(fn, data)).rejects.toThrow(NOT_GUARDIAN);
      expect(ran("child_controls")).toBe(false);
    },
  );

  it.each(WRITES)(
    "%s: a failed save throws words, never the database's text",
    async (_name, fn, data) => {
      controls({ error: RAW });
      await expectWords(call(fn, data), SAVE_WORDS);
      expect(ran("family_audit_log")).toBe(false);
    },
  );

  it.each(WRITES)("%s: a save that works answers as before", async (_name, fn, data) => {
    const answer = await call(fn, data);
    expect(ran("child_controls", "upsert")).toBe(true);
    expect(ran("family_audit_log", "insert")).toBe(true);
    expect(answer).toEqual(fn === setChildFamilySharing ? { ok: true } : { enabled: true });
  });
});

describe("turning a sharing switch off", () => {
  const reels = (answer: Answer) => {
    h.state.table.highlight_reels = (calls) =>
      calls.some(([m]) => m === "update") ? { error: null } : answer;
  };

  it("revokes the live private links of the child's clips", async () => {
    reels({ data: [{ id: "r1" }, { id: "r2" }], error: null });
    expect(
      await call(setChildFamilySharing, { childUserId: CHILD, kind: "link", enabled: false }),
    ).toEqual({
      ok: true,
    });
    const links = h.state.built.find((b) => b.table === "family_post_links");
    expect(links?.calls.map(([m]) => m)).toEqual(["update", "in", "is"]);
    expect(links?.calls[1]).toEqual(["in", ["reel_id", ["r1", "r2"]]]);
  });

  /** OFF was saved, then the stop failed: the guardian is told both, and the change is logged as made. */
  async function expectSavedButUnfinished(kind: "link" | "team") {
    await expectWords(
      call(setChildFamilySharing, { childUserId: CHILD, kind, enabled: false }),
      OFF_UNFINISHED,
    );
    const column = kind === "link" ? "family_posts_link_sharing" : "family_posts_team_sharing";
    const save = h.state.built.find((b) => b.table === "child_controls");
    expect(save?.calls[0]).toEqual([
      "upsert",
      [{ child_user_id: CHILD, [column]: false }, { onConflict: "child_user_id" }],
    ]);
    // OFF is saved before the clips are read or stopped: the database's own check ends access first.
    const order = h.state.built.map((b) => b.table);
    expect(order.indexOf("child_controls")).toBeLessThan(order.indexOf("highlight_reels"));
    expect(ran("family_audit_log", "insert")).toBe(true);
  }

  it("says OFF is saved but the stop did not finish, never 'couldn't save' or 'stopped', when the child's clips cannot be read", async () => {
    reels({ data: null, error: RAW });
    await expectSavedButUnfinished("link");
    expect(ran("family_post_links")).toBe(false);
  });

  it("says OFF is saved but the stop did not finish when the links cannot be revoked", async () => {
    reels({ data: [{ id: "r1" }], error: null });
    h.state.table.family_post_links = () => ({ error: RAW });
    await expectSavedButUnfinished("link");
    expect(ran("family_post_links", "update")).toBe(true);
  });

  it("says OFF is saved but the stop did not finish when the clips cannot be taken off the team", async () => {
    h.state.table.highlight_reels = (calls) =>
      calls.some(([m]) => m === "update") ? { error: RAW } : { data: [{ id: "r1" }], error: null };
    await expectSavedButUnfinished("team");
    expect(ran("highlight_reels", "update")).toBe(true);
  });

  it("says it couldn't save, and stops nothing, when OFF itself cannot be saved", async () => {
    reels({ data: [{ id: "r1" }], error: null });
    controls({ error: RAW });
    await expectWords(
      call(setChildFamilySharing, { childUserId: CHILD, kind: "link", enabled: false }),
      SAVE_WORDS,
    );
    expect(ran("highlight_reels")).toBe(false);
    expect(ran("family_post_links")).toBe(false);
    expect(ran("family_audit_log")).toBe(false);
  });

  it("stops what was shared and answers as before when everything works", async () => {
    h.state.table.highlight_reels = (calls) =>
      calls.some(([m]) => m === "update") ? { error: null } : { data: [{ id: "r1" }], error: null };
    expect(
      await call(setChildFamilySharing, { childUserId: CHILD, kind: "team", enabled: false }),
    ).toEqual({ ok: true });
    const off = h.state.built.find(
      (b) => b.table === "highlight_reels" && b.calls.some(([m]) => m === "update"),
    );
    expect(off?.calls).toEqual([
      ["update", [{ team_share_team_id: null }]],
      ["in", ["id", ["r1"]]],
    ]);
    expect(ran("family_audit_log", "insert")).toBe(true);
  });
});
