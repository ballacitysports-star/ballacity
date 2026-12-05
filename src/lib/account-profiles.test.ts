import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Res = { data: unknown; error: { message: string } | null };
const ok = (data: unknown): Res => ({ data, error: null });
const failed = (): Res => ({ data: null, error: { message: "network down" } });

const state = vi.hoisted(() => ({
  accountProfiles: null as unknown,
  me: null as unknown,
  ownedTeams: null as unknown,
  ownedOrgs: null as unknown,
  teamsByRef: null as unknown,
  orgsByRef: null as unknown,
  updates: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
}));

vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => ({
    select: (cols: string) => {
      const result = (): Res => {
        if (table === "account_profiles") return state.accountProfiles as Res;
        if (table === "profiles") return state.me as Res;
        if (table === "teams")
          return (cols === "id, kind" ? state.ownedTeams : state.teamsByRef) as Res;
        if (table === "trainer_orgs")
          return (cols === "id" ? state.ownedOrgs : state.orgsByRef) as Res;
        return ok([]);
      };
      const c: Record<string, unknown> = {};
      for (const m of ["eq", "in", "order"]) c[m] = () => c;
      c.maybeSingle = async () => {
        const r = result();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      };
      c.then = (resolve: (r: Res) => unknown) => resolve(result());
      return c;
    },
    insert: (row: Record<string, unknown>) => {
      state.inserts.push(row);
      return { select: () => ({ maybeSingle: async () => ok({ id: "new-row" }) }) };
    },
    update: (patch: Record<string, unknown>) => ({
      eq: async () => {
        state.updates.push(patch);
        return { error: null };
      },
    }),
  });
  return { supabase: { from } };
});

import { fetchMyProfiles, myProfilesKey, type MyProfilesResult } from "@/lib/account-profiles";

const PLAYER = "p-1";
const TRAINER = "t-1";
const PLAYER_ROW = { id: PLAYER, kind: "player", ref_id: null, created_at: "2026-09-11" };

/** A trainer, team and gym account: its profile row, what it owns, and its listing. */
const ACCOUNTS = {
  trainer: {
    row: { id: TRAINER, kind: "trainer", ref_id: "c-john", created_at: "2026-10-23" },
    ownedTeams: [{ id: "c-john", kind: "coach" }],
    ownedOrgs: [],
    teamsByRef: [
      { id: "c-john", name: "John Ohtani", handle: "john", avatar: "", avatar_url: null },
    ],
    orgsByRef: [],
    listing: "teamsByRef",
    owned: "ownedTeams",
  },
  team: {
    row: { id: "tm-1", kind: "team", ref_id: "team-1", created_at: "2026-10-23" },
    ownedTeams: [{ id: "team-1", kind: "team" }],
    ownedOrgs: [],
    teamsByRef: [
      { id: "team-1", name: "Hoopers", handle: "hoopers", avatar: "", avatar_url: null },
    ],
    orgsByRef: [],
    listing: "teamsByRef",
    owned: "ownedTeams",
  },
  gym: {
    row: { id: "g-1", kind: "gym", ref_id: "o-1", created_at: "2026-10-23" },
    ownedTeams: [],
    ownedOrgs: [{ id: "o-1" }],
    teamsByRef: [],
    orgsByRef: [{ id: "o-1", name: "Iron Gym", handle: "iron", avatar: null, avatar_url: null }],
    listing: "orgsByRef",
    owned: "ownedOrgs",
  },
} as const;
type Kind = keyof typeof ACCOUNTS;
const KINDS = Object.keys(ACCOUNTS) as Kind[];

/** The account is acting as its `kind` profile, and every read answers. */
function actingAs(kind: Kind) {
  const a = ACCOUNTS[kind];
  state.accountProfiles = ok([PLAYER_ROW, a.row]);
  state.me = ok({
    display_name: "BallaCity",
    username: null,
    avatar_url: null,
    avatar_initials: "BC",
    active_profile_id: a.row.id,
    default_profile_id: null,
    account_type: kind,
  });
  state.ownedTeams = ok(a.ownedTeams);
  state.ownedOrgs = ok(a.ownedOrgs);
  state.teamsByRef = ok(a.teamsByRef);
  state.orgsByRef = ok(a.orgsByRef);
}

/** The account registered as `kind` during onboarding but never created that profile. */
function registeredButNotCreated(kind: Kind) {
  actingAs(kind);
  state.accountProfiles = ok([PLAYER_ROW]);
  state.me = ok({ ...(state.me as { data: object }).data, active_profile_id: PLAYER });
  state.ownedTeams = ok([]);
  state.ownedOrgs = ok([]);
  state.teamsByRef = ok([]);
  state.orgsByRef = ok([]);
}

function fail(...keys: string[]) {
  for (const key of keys) (state as Record<string, unknown>)[key] = failed();
}

/** What fetchMyProfiles settles with: the answer it gave, or the error it threw. */
async function settle(): Promise<{ answer: MyProfilesResult | null; error: unknown }> {
  try {
    return { answer: await fetchMyProfiles("u1"), error: null };
  } catch (error) {
    return { answer: null, error };
  }
}

beforeEach(() => {
  state.updates = [];
  state.inserts = [];
  actingAs("trainer");
});

describe("fetchMyProfiles keeps the profile you chose", () => {
  it("a trainer who chose the trainer profile stays on it, and nothing is rewritten", async () => {
    const r = await fetchMyProfiles("u1");
    expect(r.activeId).toBe(TRAINER);
    expect(r.active?.kind).toBe("trainer");
    expect(state.updates).toEqual([]);
  });

  it("a failed lookup of the trainer's listing is not an answer, and nothing is rewritten", async () => {
    state.teamsByRef = failed();
    // No answer without the trainer in it: the caller keeps the last answer it had (see below)...
    await expect(fetchMyProfiles("u1")).rejects.toMatchObject({ message: "network down" });
    // ...and the saved choice is left alone, so the next successful load is back on the trainer.
    expect(state.updates).toEqual([]);
  });

  it.each([
    ["the account's profile rows", "accountProfiles"],
    ["the account row", "me"],
    ["the list of teams it owns", "ownedTeams"],
    ["the list of facilities it owns", "ownedOrgs"],
  ])("a failed read of %s never rewrites the saved profile", async (_n, key) => {
    fail(key);
    await expect(fetchMyProfiles("u1")).rejects.toMatchObject({ message: "network down" });
    expect(state.updates).toEqual([]);
    expect(state.inserts).toEqual([]);
  });

  // The rows read comes back empty when it fails, so every profile the account owns would look like it
  // has no row yet, and the player row would look missing too.
  it.each(KINDS)(
    "a %s whose profile rows fail to read gets no profile rows added",
    async (kind) => {
      actingAs(kind);
      fail("accountProfiles");
      await expect(fetchMyProfiles("u1")).rejects.toMatchObject({ message: "network down" });
      expect(state.inserts).toEqual([]);
      expect(state.updates).toEqual([]);
    },
  );

  it("a trainer listing that really is gone still falls back to player and repairs the row", async () => {
    state.teamsByRef = ok([]);
    state.ownedTeams = ok([]);
    const r = await fetchMyProfiles("u1");
    expect(r.active?.kind).toBe("player");
    expect(state.updates).toEqual([{ active_profile_id: PLAYER, account_type: "player" }]);
  });

  it("a stale starred default is still cleared when the reads succeeded", async () => {
    (state.me as { data: Record<string, unknown> }).data = {
      ...(state.me as { data: Record<string, unknown> }).data,
      active_profile_id: PLAYER,
      default_profile_id: "gone-id",
      account_type: "player",
    };
    await fetchMyProfiles("u1");
    expect(state.updates).toEqual([{ default_profile_id: null }]);
  });
});

describe("fetchMyProfiles never reports an unfinished registration from a failed read", () => {
  it.each(KINDS)(
    "a %s whose reads all answer is on that profile, nothing pending",
    async (kind) => {
      actingAs(kind);
      const r = await fetchMyProfiles("u1");
      expect(r.active?.kind).toBe(kind);
      expect(r.pendingKind).toBeNull();
      expect(state.updates).toEqual([]);
    },
  );

  // The ways a finished profile drops out of the list while the account row (and its account_type)
  // still reads: its listing lookup fails, or its profile row and the owner list behind the
  // self-heal both fail.
  const failures = KINDS.flatMap((kind) => [
    [kind, "its listing lookup", [ACCOUNTS[kind].listing]],
    [kind, "its profile rows and the list it owns", ["accountProfiles", ACCOUNTS[kind].owned]],
  ]) as [Kind, string, string[]][];

  it.each(failures)(
    "a %s: a failed read of %s is not an unfinished registration",
    async (kind, _n, keys) => {
      actingAs(kind);
      fail(...keys);
      const { answer, error } = await settle();
      // This is what sent the member to the finish-setup screen.
      expect(answer?.pendingKind ?? null).toBeNull();
      // No answer at all: the read's own error, so the last good answer stays.
      expect(answer).toBeNull();
      expect(error).toMatchObject({ message: "network down" });
      expect(state.updates).toEqual([]);
    },
  );

  it.each(KINDS)("a %s registration that really is unfinished is still reported", async (kind) => {
    registeredButNotCreated(kind);
    const r = await fetchMyProfiles("u1");
    expect(r.pendingKind).toBe(kind);
    expect(r.active?.kind).toBe("player");
    expect(state.updates).toEqual([]);
  });

  it.each(failures)(
    "a %s on the app: after a failed read of %s it stays on that profile, nothing pending",
    async (kind, _n, keys) => {
      actingAs(kind);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = myProfilesKey("u1");
      const queryFn = () => fetchMyProfiles("u1");
      await qc.fetchQuery({ queryKey: key, queryFn });
      fail(...keys);
      await qc.fetchQuery({ queryKey: key, queryFn, staleTime: 0 }).catch(() => undefined);
      const kept = qc.getQueryData<MyProfilesResult>(key);
      expect(kept?.active?.kind).toBe(kind);
      expect(kept?.pendingKind).toBeNull();
      expect(state.updates).toEqual([]);
    },
  );
});
