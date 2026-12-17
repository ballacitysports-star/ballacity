/**
 * The tryout reads (tryouts.functions.ts) when the database read fails.
 *
 * A failed read is not an answer. emailRosterPrintout used to drop the guardian-links error, so every minor on the
 * roster was emailed the printout at their own address; a failed roster read answered "0 sent". getTryoutResults
 * dropped the evaluations error, so the check-in screen showed blank scores and notes, and saving one field wrote the
 * blanks over the stored row. The other reads turned a failure into "No upcoming tryouts yet.", "not registered",
 * "no waiver published", "not signed", "no guardian needed" or default sharing settings. Each now throws fixed words
 * with the failure behind them (errorInsteadOf), and the printout sends nothing at all until the roster and the
 * guardian links are read. These run the real server functions with the database faked. A server function is its
 * handler here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureBehind } from "@/lib/error-report";
import { NOT_A_TEAM_MANAGER, isTeamManagerRefusal } from "@/lib/team-manager-refusal";

const USER = "44444444-4444-4444-8444-444444444444";
const TEAM = "team-1";
const POST = "55555555-5555-4555-8555-555555555555";
const MINOR = "66666666-6666-4666-8666-666666666666";
const PARENT = "77777777-7777-4777-8777-777777777777";
const ADULT = "88888888-8888-4888-8888-888888888888";

type Read = { data: unknown; error: unknown };

const h = vi.hoisted(() => ({
  /** Each read's answer, by `table(columns)`, for every client; a read with none answers no rows. */
  reads: {} as Record<string, Read>,
  /** Each rpc's answer, by name, for every client. */
  rpcs: {} as Record<string, Read>,
  /** The reads made, by `table(columns)`, in order. */
  asked: [] as string[],
  /** The auth email of each account. */
  emails: {} as Record<string, string>,
  /** The accounts whose auth record was read. */
  lookedUp: [] as string[],
  /** The emails sent. */
  sent: [] as { template: string; to: string }[],
}));

/** A PostgREST query that answers its `table(columns)` read once awaited, whatever filters it was given. */
function query(table: string) {
  let columns = "";
  let single = false;
  const answer = (): Read => {
    const name = `${table}(${columns})`;
    h.asked.push(name);
    return h.reads[name] ?? { data: single ? null : [], error: null };
  };
  const q: Record<string, unknown> = {};
  q.select = (c: string) => {
    columns = c;
    return q;
  };
  for (const m of ["eq", "in", "is", "gte", "order", "limit"]) q[m] = () => q;
  q.maybeSingle = () => {
    single = true;
    return q;
  };
  q.then = (resolve: (r: Read) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve().then(answer).then(resolve, reject);
  return q;
}

async function rpc(name: string): Promise<Read> {
  const answer = h.rpcs[name];
  if (!answer) throw new Error(`unexpected call of ${name}`);
  return answer;
}

const client = { from: query, rpc };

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
vi.mock("@tanstack/react-start/server", () => ({ getRequest: () => null }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => client }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: query,
    rpc,
    auth: {
      admin: {
        getUserById: async (id: string) => {
          h.lookedUp.push(id);
          return { data: { user: h.emails[id] ? { email: h.emails[id] } : null }, error: null };
        },
      },
    },
  },
}));
vi.mock("@/lib/email-templates/send-email", () => ({
  sendTemplateEmail: async (template: string, to: string) => {
    h.sent.push({ template, to });
    return { sent: true };
  },
}));

const fns = await import("./tryouts.functions");

type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;
/** Runs a server function as the signed-in USER. */
const call = (fn: unknown, data?: unknown) =>
  (fn as Run)({ data, context: { userId: USER, supabase: client } });

/** The database's own text, which must never reach the browser. */
const RAW = {
  message: "permission denied for table tryout_evaluations: Key (user_id)=(secret-value)",
  code: "42501",
};
const failed: Read = { data: null, error: RAW };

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

const TRYOUTS_WORDS = "Couldn't load tryouts and camps. Please try again.";
const RSVP_CONTEXT_WORDS = "Couldn't load your registration details. Please try again.";
const MY_REGISTRATIONS_WORDS = "Couldn't load your tryout registrations. Please try again.";
const ROSTER_WORDS = "Couldn't load roster details. Please try again.";
const INVITES_WORDS = "Couldn't load invites. Please try again.";
const APPLICANTS_WORDS = "Couldn't load applicants. Please try again.";
const SHARING_WORDS = "Couldn't load sharing settings. Please try again.";
const PRINTOUT_ROSTER_WORDS = "Couldn't load the roster, so no emails were sent. Please try again.";
const PRINTOUT_GUARDIANS_WORDS =
  "Couldn't check guardians, so no emails were sent. Please try again.";

const GUARDIAN_RULE = "guardian_links_in_force";
const GUARDIAN_TABLE = "guardian_links(parent_user_id, child_user_id, verified_at)";
/** The guardian link in force for MINOR. */
const MINOR_LINK = { parent_user_id: PARENT, child_user_id: MINOR, verified_at: null };

beforeEach(() => {
  h.reads = {};
  h.rpcs = {
    is_team_manager: { data: true, error: null },
    guardian_children_overview: { data: [], error: null },
    get_tryout_waiver: { data: [], error: null },
    team_post_venues: { data: [], error: null },
    [GUARDIAN_RULE]: { data: [MINOR_LINK], error: null },
  };
  h.asked = [];
  h.emails = {
    [MINOR]: "minor@example.test",
    [PARENT]: "parent@example.test",
    [ADULT]: "adult@example.test",
  };
  h.lookedUp = [];
  h.sent = [];
});

describe("emailRosterPrintout: no email at all until the roster and guardians are read", () => {
  const POST_READ = "team_posts(id,title,event_date,location,team_id,teams!inner(name))";
  const MEMBERS = "team_members(user_id,jersey_number,position)";
  const NAMES = "profiles(id,display_name,username)";
  const send = () => call(fns.emailRosterPrintout, { teamId: TEAM, postId: POST });

  beforeEach(() => {
    h.reads[POST_READ] = {
      data: {
        id: POST,
        title: "Fall tryout",
        event_date: null,
        location: null,
        team_id: TEAM,
        teams: { name: "Hawks" },
      },
      error: null,
    };
    h.reads[MEMBERS] = {
      data: [
        { user_id: MINOR, jersey_number: 7, position: "Guard" },
        { user_id: ADULT, jersey_number: 9, position: "Forward" },
      ],
      error: null,
    };
    h.reads[NAMES] = {
      data: [
        { id: MINOR, display_name: "Mia", username: null },
        { id: ADULT, display_name: "Alex", username: null },
      ],
      error: null,
    };
  });

  it("sends a minor's printout to their guardian and an adult's to themself", async () => {
    await expect(send()).resolves.toEqual({ sent: 2, skipped: 0, failed: 0 });
    expect(h.sent).toEqual([
      { template: "team-roster-print", to: "parent@example.test" },
      { template: "team-roster-print", to: "adult@example.test" },
    ]);
    expect(h.lookedUp).not.toContain(MINOR);
  });

  it("keeps the guardian when the rule is missing and the links table answers", async () => {
    h.rpcs[GUARDIAN_RULE] = failed;
    h.reads[GUARDIAN_TABLE] = { data: [MINOR_LINK], error: null };
    await expect(send()).resolves.toEqual({ sent: 2, skipped: 0, failed: 0 });
    expect(h.sent.map((s) => s.to)).toEqual(["parent@example.test", "adult@example.test"]);
  });

  it("a failed guardian lookup sends nothing to anyone, never the minor's own address", async () => {
    h.rpcs[GUARDIAN_RULE] = failed;
    h.reads[GUARDIAN_TABLE] = failed;
    await expectWords(send(), PRINTOUT_GUARDIANS_WORDS, { message: RAW.message });
    expect(h.sent).toEqual([]);
    expect(h.lookedUp).toEqual([]);
  });

  it("a guardian lookup with no answer and no error is a failure too", async () => {
    h.rpcs[GUARDIAN_RULE] = { data: null, error: null };
    h.reads[GUARDIAN_TABLE] = { data: null, error: null };
    await expectWords(send(), PRINTOUT_GUARDIANS_WORDS, { data: null, error: null });
    expect(h.sent).toEqual([]);
    expect(h.lookedUp).toEqual([]);
  });

  it("a failed roster read is not '0 sent', and reads no guardians", async () => {
    h.reads[MEMBERS] = failed;
    await expectWords(send(), PRINTOUT_ROSTER_WORDS);
    expect(h.sent).toEqual([]);
    expect(h.asked).not.toContain(NAMES);
  });

  it("a failed name read sends nothing (not a printout of 'Player's)", async () => {
    h.reads[NAMES] = failed;
    await expectWords(send(), PRINTOUT_ROSTER_WORDS);
    expect(h.sent).toEqual([]);
    expect(h.lookedUp).toEqual([]);
  });

  it("an empty roster is still the answer 0 sent", async () => {
    h.reads[MEMBERS] = { data: [], error: null };
    await expect(send()).resolves.toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(h.sent).toEqual([]);
  });

  it("a refusal is unchanged and reads nothing", async () => {
    h.rpcs.is_team_manager = { data: false, error: null };
    await expect(send()).rejects.toThrow("Only owners, managers and coaches can email the roster.");
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});

describe("getTryoutResults: never blank rows the check-in screen would save over stored ones", () => {
  const RSVPS = "tryout_rsvps(id,user_id,registered_by,status,created_at)";
  const EVALS = "tryout_evaluations(rsvp_id,attended,score,notes)";
  const results = () => call(fns.getTryoutResults, { teamId: TEAM, postId: POST });

  beforeEach(() => {
    h.reads[RSVPS] = {
      data: [
        { id: "r1", user_id: MINOR, registered_by: PARENT, status: "registered", created_at: "" },
      ],
      error: null,
    };
    h.reads[EVALS] = {
      data: [{ rsvp_id: "r1", attended: true, score: 8, notes: "Quick hands" }],
      error: null,
    };
  });

  it("answers the stored evaluation", async () => {
    const rows = (await results()) as { attended: boolean; score: number; notes: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attended: true, score: 8, notes: "Quick hands" });
  });

  it.each([
    ["evaluations", EVALS],
    ["names", "profiles(id,display_name,username,avatar_url)"],
    ["members", "team_members(user_id,position)"],
    ["birth years", "team_roster_details(user_id,birth_year)"],
  ])("a failed %s read throws, never blank rows", async (_what, read) => {
    h.reads[read] = failed;
    await expectWords(results(), APPLICANTS_WORDS);
  });

  it("a failed applicants read is not 'No applicants yet.'", async () => {
    h.reads[RSVPS] = failed;
    await expectWords(results(), APPLICANTS_WORDS);
    expect(h.asked).not.toContain(EVALS);
  });

  it("a refusal is unchanged", async () => {
    h.rpcs.is_team_manager = { data: false, error: null };
    const error = await results().catch((e: unknown) => e);
    expect((error as Error).message).toBe(NOT_A_TEAM_MANAGER);
    expect(isTeamManagerRefusal(error)).toBe(true);
    expect(h.asked).toEqual([]);
  });
});

describe("getTryoutSharing: never the defaults in place of the stored settings", () => {
  const SHARING = "team_posts(share_scores,share_notes)";
  const sharing = () => call(fns.getTryoutSharing, { teamId: TEAM, postId: POST });

  it("answers the stored settings", async () => {
    h.reads[SHARING] = { data: { share_scores: false, share_notes: true }, error: null };
    await expect(sharing()).resolves.toEqual({ shareScores: false, shareNotes: true });
  });

  it("a failed read throws instead of 'notes private'", async () => {
    h.reads[SHARING] = failed;
    await expectWords(sharing(), SHARING_WORDS);
  });
});

describe("getTeamInviteTracker: not 'no waiver', 'not signed' or 'no guardian needed'", () => {
  const INVITES =
    "team_invites(id,invitee_id,role,status,expires_at,responded_at,created_at,guardian_approved_at)";
  const WAIVER = "team_waivers(id,version)";
  const tracker = () => call(fns.getTeamInviteTracker, { teamId: TEAM });

  beforeEach(() => {
    h.reads[INVITES] = {
      data: [
        {
          id: "i1",
          invitee_id: MINOR,
          role: "player",
          status: "pending",
          expires_at: null,
          responded_at: null,
          created_at: "",
          guardian_approved_at: null,
        },
      ],
      error: null,
    };
    h.reads[WAIVER] = { data: { id: "w1", version: "2" }, error: null };
  });

  it("answers a minor as needing their guardian", async () => {
    const r = (await tracker()) as { waiverVersion: string; invites: { needsGuardian: boolean }[] };
    expect(r.waiverVersion).toBe("2");
    expect(r.invites[0].needsGuardian).toBe(true);
  });

  it.each([
    ["invites", INVITES],
    ["waiver", WAIVER],
    ["names", "profiles(id,display_name,username,avatar_url)"],
    ["signatures", "team_waiver_signatures(signer_user_id,signed_by)"],
  ])("a failed %s read throws", async (_what, read) => {
    h.reads[read] = failed;
    await expectWords(tracker(), INVITES_WORDS);
  });

  it("a failed guardian lookup throws, never 'no guardian needed'", async () => {
    h.rpcs[GUARDIAN_RULE] = failed;
    h.reads[GUARDIAN_TABLE] = failed;
    await expectWords(tracker(), INVITES_WORDS, { message: RAW.message });
  });
});

describe("getTeamRosterOverview: not an empty roster, 'no waiver published' or 'not signed'", () => {
  const MEMBERS = "team_members(user_id,role,jersey_number,position)";
  const WAIVER = "team_waivers(id,version)";
  const overview = () => call(fns.getTeamRosterOverview, { teamId: TEAM });

  beforeEach(() => {
    h.reads[MEMBERS] = {
      data: [{ user_id: MINOR, role: "player", jersey_number: 7, position: null }],
      error: null,
    };
    h.reads[WAIVER] = { data: { id: "w1", version: "2" }, error: null };
  });

  it("answers the roster", async () => {
    const r = (await overview()) as { waiverVersion: string; members: unknown[] };
    expect(r.waiverVersion).toBe("2");
    expect(r.members).toHaveLength(1);
  });

  it.each([
    ["members", MEMBERS],
    ["events", "team_posts(id,title,kind,event_date,spots_max,spots_taken)"],
    ["sign-ups", "tryout_rsvps(id,post_id,user_id,registered_by,status,created_at)"],
    ["waiver", WAIVER],
    ["attendance", "tryout_evaluations(rsvp_id,post_id,attended)"],
    ["availability", "team_event_availability(post_id,user_id,status,note,set_by)"],
    ["names", "profiles(id,display_name,username,avatar_url)"],
    ["signatures", "team_waiver_signatures(signer_user_id,signed_by,signed_at)"],
  ])("a failed %s read throws", async (_what, read) => {
    h.reads[read] = failed;
    const error = await overview().catch((e: unknown) => e);
    await expectWords(Promise.reject(error), ROSTER_WORDS);
    // The pages tell a failure from a refusal: only a refusal shows "Only owners, managers and coaches…".
    expect(isTeamManagerRefusal(error)).toBe(false);
  });
});

describe("member reads: not 'not registered', no waiver, no children or no sign-ups", () => {
  const MY_RSVPS = "tryout_rsvps(user_id,status)";
  const ctx = () => call(fns.getTryoutRsvpContext, { postId: POST });

  it("getTryoutRsvpContext answers the registration", async () => {
    h.reads[MY_RSVPS] = { data: [{ user_id: USER, status: "registered" }], error: null };
    await expect(ctx()).resolves.toMatchObject({ registered: [USER], waiver: null });
  });

  it.each([["get_tryout_waiver"], ["guardian_children_overview"]])(
    "getTryoutRsvpContext: a failed %s call throws",
    async (name) => {
      h.rpcs[name] = failed;
      await expectWords(ctx(), RSVP_CONTEXT_WORDS);
    },
  );

  it("getTryoutRsvpContext: a failed registration read throws", async () => {
    h.reads[MY_RSVPS] = failed;
    await expectWords(ctx(), RSVP_CONTEXT_WORDS);
  });

  it("getTryoutRsvpContext: a failed signature read throws, never 'not signed'", async () => {
    h.rpcs.get_tryout_waiver = {
      data: [{ id: "w1", title: "Waiver", version: "2", content: "…" }],
      error: null,
    };
    h.reads["team_waiver_signatures(signer_user_id)"] = failed;
    await expectWords(ctx(), RSVP_CONTEXT_WORDS);
  });

  it("listMyTryoutRegistrations: each failed read throws", async () => {
    h.rpcs.guardian_children_overview = failed;
    await expectWords(call(fns.listMyTryoutRegistrations), MY_REGISTRATIONS_WORDS);
    h.rpcs.guardian_children_overview = { data: [], error: null };
    h.reads["tryout_rsvps(post_id)"] = failed;
    await expectWords(call(fns.listMyTryoutRegistrations), MY_REGISTRATIONS_WORDS);
  });

  it("listMyTryoutSignups: each failed read throws", async () => {
    const RSVPS = "tryout_rsvps(post_id,user_id)";
    const POSTS = "team_posts(id,kind,title,event_date,price,cancel_cutoff_min,teams!inner(name))";
    h.rpcs.guardian_children_overview = failed;
    await expectWords(call(fns.listMyTryoutSignups), MY_REGISTRATIONS_WORDS);
    h.rpcs.guardian_children_overview = { data: [], error: null };
    h.reads[RSVPS] = failed;
    await expectWords(call(fns.listMyTryoutSignups), MY_REGISTRATIONS_WORDS);
    h.reads[RSVPS] = { data: [{ post_id: POST, user_id: USER }], error: null };
    h.reads[POSTS] = failed;
    await expectWords(call(fns.listMyTryoutSignups), MY_REGISTRATIONS_WORDS);
  });
});

describe("listUpcomingTryouts: not 'No upcoming tryouts yet.'", () => {
  const LIST =
    "team_posts(id,kind,title,body,event_date,price,spots_max,spots_taken,cancel_cutoff_min,refund_rule,late_refund_pct,team_id,teams!inner(name,avatar,sports))";

  it("answers the list", async () => {
    h.reads[LIST] = { data: [{ id: POST, kind: "tryout", title: "Fall tryout" }], error: null };
    const list = (await call(fns.listUpcomingTryouts)) as { id: string }[];
    expect(list.map((t) => t.id)).toEqual([POST]);
  });

  it("a failed read throws", async () => {
    h.reads[LIST] = failed;
    await expectWords(call(fns.listUpcomingTryouts), TRYOUTS_WORDS);
  });
});
