// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tabs send a member whose team, trainer or gym registration is unfinished to the finish-setup screen, whose
 * "Continue as a player instead" turns the account into a player account. A failed read of the member's profiles must
 * never send a member who has that profile there, and neither must an answer cached from before the member created
 * the profile or chose to continue as a player.
 */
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
  /** Every read waits for this, so a test can hold a read in flight. */
  gate: Promise.resolve() as Promise<void>,
  navigate: (() => undefined) as (to: unknown) => void,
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
      const answer = async (): Promise<Res> => {
        await state.gate;
        return result();
      };
      const c: Record<string, unknown> = {};
      for (const m of ["eq", "in", "order"]) c[m] = () => c;
      c.maybeSingle = async () => {
        const r = await answer();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      };
      c.then = (resolve: (r: Res) => unknown, reject: (e: unknown) => unknown) =>
        answer().then(resolve, reject);
      return c;
    },
    insert: () => ({ select: () => ({ maybeSingle: async () => ok({ id: "new-row" }) }) }),
    update: () => ({ eq: async () => ({ error: null }) }),
  });
  return { supabase: { from } };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));

import { fetchMyProfiles, myProfilesKey, type MyProfilesResult } from "@/lib/account-profiles";
import { PendingSetupRedirect } from "./PendingSetupRedirect";

const PLAYER_ROW = { id: "p-1", kind: "player", ref_id: null, created_at: "2026-09-11" };

/** A trainer, team and gym account: its profile row, what it owns, its listing, and its setup screen. */
const ACCOUNTS = {
  trainer: {
    row: { id: "t-1", kind: "trainer", ref_id: "c-john", created_at: "2026-10-23" },
    ownedTeams: [{ id: "c-john", kind: "coach" }],
    ownedOrgs: [],
    teamsByRef: [
      { id: "c-john", name: "John Ohtani", handle: "john", avatar: "", avatar_url: null },
    ],
    orgsByRef: [],
    listing: "teamsByRef",
    owned: "ownedTeams",
    setup: "/trainers/create",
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
    setup: "/teams/create",
  },
  gym: {
    row: { id: "g-1", kind: "gym", ref_id: "o-1", created_at: "2026-10-23" },
    ownedTeams: [],
    ownedOrgs: [{ id: "o-1" }],
    teamsByRef: [],
    orgsByRef: [{ id: "o-1", name: "Iron Gym", handle: "iron", avatar: null, avatar_url: null }],
    listing: "orgsByRef",
    owned: "ownedOrgs",
    setup: "/orgs/create",
  },
} as const;
type Kind = keyof typeof ACCOUNTS;
const KINDS = Object.keys(ACCOUNTS) as Kind[];

/** The account has its `kind` profile and is acting as it; every read answers. */
function actingAs(kind: Kind) {
  const a = ACCOUNTS[kind];
  state.accountProfiles = ok([PLAYER_ROW, a.row]);
  state.me = ok({
    display_name: "BallaCity",
    active_profile_id: a.row.id,
    default_profile_id: null,
    account_type: kind,
  });
  state.ownedTeams = ok(a.ownedTeams);
  state.ownedOrgs = ok(a.ownedOrgs);
  state.teamsByRef = ok(a.teamsByRef);
  state.orgsByRef = ok(a.orgsByRef);
}

/** The account registered as `kind` during onboarding but has not created that profile yet. */
function registeredButNotCreated(kind: Kind) {
  actingAs(kind);
  state.accountProfiles = ok([PLAYER_ROW]);
  state.me = ok({ ...(state.me as { data: object }).data, active_profile_id: "p-1" });
  state.ownedTeams = ok([]);
  state.ownedOrgs = ok([]);
  state.teamsByRef = ok([]);
  state.orgsByRef = ok([]);
}

/** The account tapped "Continue as a player instead": a plain player account. */
function continuedAsPlayer(kind: Kind) {
  registeredButNotCreated(kind);
  state.me = ok({ ...(state.me as { data: object }).data, account_type: "player" });
}

function fail(...keys: string[]) {
  for (const key of keys) (state as Record<string, unknown>)[key] = failed();
}

/** Holds every read until the returned function is called. */
function holdReads(): () => void {
  let release: () => void = () => {};
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

const navigate = vi.fn();
let qc: QueryClient;
const key = myProfilesKey("u1");

beforeEach(() => {
  navigate.mockReset();
  state.navigate = navigate;
  state.gate = Promise.resolve();
  // A trainer acting as the trainer profile; every read answers.
  actingAs("trainer");
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(cleanup);

function renderRedirect() {
  render(
    <QueryClientProvider client={qc}>
      <PendingSetupRedirect />
    </QueryClientProvider>,
  );
}

/** How many reads of the profiles have settled so far, either way. */
function reads(): number {
  const s = qc.getQueryState(key);
  return (s?.dataUpdateCount ?? 0) + (s?.errorUpdateCount ?? 0);
}

/** Waits until the profiles query has settled after `updates` reads of either kind. */
async function settled(updates: number) {
  await waitFor(() => {
    expect(reads()).toBe(updates);
    expect(qc.getQueryState(key)?.fetchStatus).toBe("idle");
  });
}

/** The cache holds a real unfinished `kind` registration, as on the finish-setup screen. */
async function cacheUnfinished(kind: Kind) {
  registeredButNotCreated(kind);
  await qc.fetchQuery({ queryKey: key, queryFn: () => fetchMyProfiles("u1") });
  expect(qc.getQueryData<MyProfilesResult>(key)?.pendingKind).toBe(kind);
}

/** What the wizards and "Continue as a player instead" do after their write. */
async function refetchLikeTheWriters() {
  await qc.invalidateQueries({ queryKey: key, refetchType: "all" });
}

describe("PendingSetupRedirect after a failed read", () => {
  it("a trainer whose listing lookup fails on a refetch stays where they are", async () => {
    renderRedirect();
    await settled(1);
    state.teamsByRef = failed();
    await act(() => qc.refetchQueries({ queryKey: key }));
    await settled(2);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer whose profile rows and owned teams fail on a refetch stays where they are", async () => {
    renderRedirect();
    await settled(1);
    state.accountProfiles = failed();
    state.ownedTeams = failed();
    await act(() => qc.refetchQueries({ queryKey: key }));
    await settled(2);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer whose first read fails is not sent to the finish-setup screen", async () => {
    state.teamsByRef = failed();
    renderRedirect();
    await settled(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a trainer registration that really is unfinished still goes to the finish-setup screen", async () => {
    registeredButNotCreated("trainer");
    renderRedirect();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: "/trainers/create",
        search: { finish: 1 },
        replace: true,
      }),
    );
  });
});

describe("PendingSetupRedirect after the registration is finished or given up", () => {
  // The member creates the profile (the wizard switches to it and refetches), or taps "Continue as a player instead"
  // (which refetches and opens the feed). The refetch fails, so the cache keeps the answer from before the write, and
  // the read when the tabs mount fails too.
  const created = KINDS.flatMap((kind) => [
    [kind, "the account row", ["me"]],
    [kind, "the profile rows", ["accountProfiles"]],
    [kind, "the list it owns", [ACCOUNTS[kind].owned]],
    [kind, "its listing lookup", [ACCOUNTS[kind].listing]],
  ]) as [Kind, string, string[]][];

  it.each(created)(
    "a %s who just created that profile: a failed read of %s does not send them back to finish setup",
    async (kind, _n, keys) => {
      await cacheUnfinished(kind);
      actingAs(kind);
      fail(...keys);
      await refetchLikeTheWriters();
      const before = reads();
      renderRedirect();
      await settled(before + 1);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  const gaveUp = KINDS.flatMap((kind) => [
    [kind, "the profile rows", ["accountProfiles"]],
    [kind, "the list of teams it owns", ["ownedTeams"]],
  ]) as [Kind, string, string[]][];

  it.each(gaveUp)(
    "a %s registration given up for a player account: a failed read of %s does not send them back",
    async (kind, _n, keys) => {
      await cacheUnfinished(kind);
      continuedAsPlayer(kind);
      fail(...keys);
      await refetchLikeTheWriters();
      const before = reads();
      renderRedirect();
      await settled(before + 1);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "a %s who just created that profile, with reads back by the time the tabs open, stays put",
    async (kind) => {
      await cacheUnfinished(kind);
      actingAs(kind);
      fail(ACCOUNTS[kind].listing);
      await refetchLikeTheWriters();
      actingAs(kind);
      const before = reads();
      renderRedirect();
      await settled(before + 1);
      expect(qc.getQueryData<MyProfilesResult>(key)?.pendingKind).toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "a %s profile created on another device: the cached unfinished answer is not acted on",
    async (kind) => {
      await cacheUnfinished(kind);
      actingAs(kind);
      const release = holdReads();
      const before = reads();
      renderRedirect();
      // The read made when the tabs open is still out; the cache says the registration is unfinished.
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(qc.getQueryState(key)?.fetchStatus).toBe("fetching");
      expect(navigate).not.toHaveBeenCalled();
      release();
      await settled(before + 1);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "an unfinished %s registration still goes to the finish-setup screen once the new read answers",
    async (kind) => {
      await cacheUnfinished(kind);
      const release = holdReads();
      renderRedirect();
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(navigate).not.toHaveBeenCalled();
      release();
      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith({
          to: ACCOUNTS[kind].setup,
          search: { finish: 1 },
          replace: true,
        }),
      );
    },
  );
});
