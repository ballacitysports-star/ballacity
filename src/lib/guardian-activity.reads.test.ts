/**
 * listChildrenActivity, the Parent Center's "Your kids' games and teams". Only the overview read was checked: any
 * later read that failed became an empty section ("No upcoming games.", "Not on a team yet.", "No team invites."), a
 * signed waiver shown as unsigned ("Sign for …"), and a failed read of team_invite_suppressions showed the guardian
 * invitations suppressed because a block stood between the manager and the child. Every read is now checked: a
 * failure throws words, never the database's text, with the failure behind them for the error reporter. These run the
 * real server function with the database faked, as listings-reads.test.ts does. A server function is its handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const b = {
      middleware() {
        return b;
      },
      inputValidator() {
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg: { data?: unknown; context: unknown }) =>
          fn({ data: arg.data, context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

type Call = [string, unknown[]];
type Answer = { data: unknown; error: unknown };
/** What one awaited read answers, from its table and the calls that built it; undefined for the seeded rows. */
type Override = (table: string, calls: Call[]) => Answer | undefined;

const KID = "kid-1";
const NOW = Date.now();
const FUTURE = new Date(NOW + 7 * 864e5).toISOString();

let rows: Record<string, unknown[]> = {};
let override: Override = () => undefined;
let reads: { table: string; calls: Call[] }[] = [];

function seed() {
  rows = {
    team_members: [
      { team_id: "t1", user_id: KID, role: "player", jersey_number: 7, position: "guard" },
    ],
    game_participants: [{ game_id: "g1", user_id: KID }],
    join_requests: [],
    team_invites: [
      {
        id: "inv-open",
        team_id: "t2",
        invitee_id: KID,
        role: "player",
        status: "pending",
        created_at: "2026-12-01T00:00:00Z",
        guardian_approved_at: null,
      },
      {
        id: "inv-held",
        team_id: "t3",
        invitee_id: KID,
        role: "player",
        status: "pending",
        created_at: "2026-12-02T00:00:00Z",
        guardian_approved_at: null,
      },
    ],
    team_invite_suppressions: [{ invite_id: "inv-held" }],
    team_waivers: [{ id: "w1", team_id: "t1", title: "Season waiver", version: "1", content: "…" }],
    team_waiver_signatures: [
      { waiver_id: "w1", signer_user_id: KID, signed_by: "guardian-1", signed_at: "2026-12-03" },
    ],
    team_posts: [],
    tryout_rsvps: [{ id: "rs1", post_id: "p-try", team_id: "t1", user_id: KID, status: "going" }],
    tryout_evaluations: [{ rsvp_id: "rs1", attended: true, score: 8, notes: "private" }],
    teams: [
      { id: "t1", name: "Hawks" },
      { id: "t2", name: "Owls" },
      { id: "t3", name: "Blocked Manager FC" },
    ],
    hosted_games: [
      {
        id: "g1",
        title: "Saturday Run",
        sport: "basketball",
        date: FUTURE,
        location: null,
        cancelled_at: null,
      },
    ],
  };
}

/** The tryout's post and the team's updates both read team_posts: the tryout read asks by id. */
function postsFor(calls: Call[]) {
  const byId = calls.some(([m, a]) => m === "in" && a[0] === "id");
  return byId
    ? [{ id: "p-try", title: "Tryout", event_date: FUTURE, location: null, share_scores: true }]
    : [
        {
          id: "post-1",
          team_id: "t1",
          kind: "announcement",
          title: "Practice moved",
          body: null,
          event_date: null,
          created_at: "2026-12-04T00:00:00Z",
        },
      ];
}

const admin = {
  from(table: string) {
    const calls: Call[] = [];
    reads.push({ table, calls });
    const q: Record<string, unknown> = {};
    for (const m of ["select", "in", "eq", "is", "neq", "order", "limit"]) {
      q[m] = (...args: unknown[]) => {
        calls.push([m, args]);
        return q;
      };
    }
    q.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(
          () =>
            override(table, calls) ?? {
              data: table === "team_posts" ? postsFor(calls) : (rows[table] ?? []),
              error: null,
            },
        )
        .then(ok, ko);
    return q;
  },
};
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: admin }));

import { listChildrenActivity, type ChildActivity } from "./guardian-activity.functions";
import { failureBehind } from "./error-report";

const WORDS = "Couldn't load your children's activity. Please try again.";
/** The database's own text, which must never reach the browser. */
const RAW = {
  message: "permission denied for table team_invite_suppressions: Key (invite_id)=(secret-value)",
  code: "42501",
};

let overview: Answer;
const caller = {
  rpc: async (name: string) => {
    expect(name).toBe("guardian_children_overview");
    return overview;
  },
};
const run = () =>
  (listChildrenActivity as unknown as (a: { context: unknown }) => Promise<ChildActivity[]>)({
    context: { supabase: caller, userId: "guardian-1" },
  });

/** Runs the read, expecting it to throw WORDS with `behind` behind it and none of RAW's text. */
async function expectWords(behind: unknown = RAW) {
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(WORDS);
  expect((error as Error).message).not.toContain("permission denied");
  expect((error as Error).message).not.toContain("secret-value");
  expect(failureBehind(error)).toEqual(behind);
}

beforeEach(() => {
  seed();
  override = () => undefined;
  reads = [];
  overview = {
    data: [{ child_user_id: KID, display_name: "Kid Smith", avatar_url: null }],
    error: null,
  };
});

describe("listChildrenActivity: answers", () => {
  it("lists the child's teams, games, invites, waivers, updates and tryouts, leaving out a suppressed invite", async () => {
    const [kid] = await run();
    expect(kid.name).toBe("Kid Smith");
    expect(kid.teams.map((t) => t.name)).toEqual(["Hawks"]);
    expect(kid.upcoming.map((g) => g.title)).toEqual(["Saturday Run"]);
    expect(kid.invites.map((i) => [i.id, i.teamName])).toEqual([["inv-open", "Owls"]]);
    expect(kid.waivers.map((w) => [w.waiverId, w.signedAt, w.signedByGuardian])).toEqual([
      ["w1", "2026-12-03", true],
    ]);
    expect(kid.updates.map((u) => u.title)).toEqual(["Practice moved"]);
    expect(kid.tryouts.map((t) => [t.rsvpId, t.attended, t.score])).toEqual([["rs1", true, 8]]);
  });

  it("answers with no children only when the overview answered with none", async () => {
    overview = { data: [], error: null };
    await expect(run()).resolves.toEqual([]);
    expect(reads).toEqual([]);
  });
});

describe("listChildrenActivity: a failed read throws words, never an empty or false section", () => {
  it("the overview read", async () => {
    overview = { data: null, error: RAW };
    await expectWords();
    expect(reads).toEqual([]);
  });

  it.each([
    "team_members",
    "game_participants",
    "join_requests",
    "team_invites",
    "team_invite_suppressions",
    "team_waivers",
    "team_waiver_signatures",
    "tryout_rsvps",
    "tryout_evaluations",
    "teams",
    "hosted_games",
  ])("the %s read", async (table) => {
    override = (t) => (t === table ? { data: null, error: RAW } : undefined);
    await expectWords();
  });

  it.each([
    ["team updates", false],
    ["tryout posts", true],
  ])("the team_posts read for %s", async (_name, byId) => {
    override = (t, calls) =>
      t === "team_posts" && calls.some(([m, a]) => m === "in" && a[0] === "id") === byId
        ? { data: null, error: RAW }
        : undefined;
    await expectWords();
  });

  it("a failed suppressions read never shows an invitation a block suppressed", async () => {
    override = (t) => (t === "team_invite_suppressions" ? { data: null, error: RAW } : undefined);
    const result = await run().catch((e: unknown) => e);
    expect(result).toBeInstanceOf(Error);
    expect(JSON.stringify(result)).not.toContain("inv-held");
    expect(JSON.stringify(result)).not.toContain("Blocked Manager FC");
  });

  it("a suppressions read that answers no rows and no error is a failure too, not none held", async () => {
    override = (t) => (t === "team_invite_suppressions" ? { data: null, error: null } : undefined);
    const error = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(WORDS);
  });

  it("a failed signatures read never shows a signed waiver as unsigned", async () => {
    override = (t) => (t === "team_waiver_signatures" ? { data: null, error: RAW } : undefined);
    await expect(run()).rejects.toThrow(WORDS);
  });
});
