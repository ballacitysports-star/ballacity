// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userErrorMessage } from "@/lib/user-error";

/**
 * A minor's game request needs the host's answer and the guardian's, in either
 * order. The Parent Center used to list only requests still waiting on the host,
 * so a host who answered first hid the request from the guardian for good.
 */

const requestFilters: { column: string; values: unknown[] }[] = [];

const rows = {
  join_requests: [
    {
      id: "r-waiting",
      game_id: "g1",
      player_id: "kid",
      message: null,
      created_at: "2026-10-26T10:00:00Z",
      status: "pending",
    },
    {
      id: "r-host-yes",
      game_id: "g1",
      player_id: "kid",
      message: null,
      created_at: "2026-10-26T11:00:00Z",
      status: "approved",
    },
    // Task #71: asked on an open game, to the guardian alone.
    {
      id: "r-open",
      game_id: "g-open",
      player_id: "kid",
      message: null,
      created_at: "2026-10-26T12:00:00Z",
      status: "pending",
      idempotency_key: "guardian-only:g-open",
    },
    // Asked on an open game the host removed the child from (20261202100000): the host answers too.
    {
      id: "r-removed",
      game_id: "g-removed",
      player_id: "kid",
      message: null,
      created_at: "2026-10-26T12:30:00Z",
      status: "pending",
      idempotency_key: "guardian-only:g-removed",
    },
    // Asked the same way, but the host has since turned approval on: the host answers too.
    {
      id: "r-now-queue",
      game_id: "g-now-queue",
      player_id: "kid",
      message: null,
      created_at: "2026-10-26T13:00:00Z",
      status: "pending",
      idempotency_key: "guardian-only:g-now-queue",
    },
  ],
  game_removals: [{ game_id: "g-removed", user_id: "kid" }],
  team_invites: [
    {
      id: "i1",
      team_id: "t1",
      invitee_id: "kid",
      role: "player",
      message: null,
      expires_at: "2099-01-01T00:00:00Z",
      created_at: "2026-10-26T09:00:00Z",
    },
  ],
  teams: [{ id: "t1", name: "Hawks" }],
  hosted_games: [{ id: "g1", title: "Pickup", date: "2026-10-30T18:00:00Z" }],
} as Record<string, unknown[]>;

/** A table whose read fails, with the error it answers. */
const failing: Record<string, unknown> = {};
/** The join-policy read's error, when it fails. */
let policyError: unknown = null;

function builder(table: string) {
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  chain.select = self;
  chain.is = self;
  chain.gt = self;
  chain.order = self;
  chain.eq = self;
  chain.in = (column: string, values: unknown[]) => {
    if (table === "join_requests") requestFilters.push({ column, values });
    return chain;
  };
  chain.then = (resolve: (v: unknown) => unknown) =>
    resolve(
      failing[table]
        ? { data: null, error: failing[table] }
        : { data: rows[table] ?? [], error: null },
    );
  return chain;
}

const policyCalls: unknown[] = [];
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (t: string) => builder(t),
    rpc: (name: string, args: { _game_id: string }) => {
      policyCalls.push([name, args]);
      if (policyError) return Promise.resolve({ data: null, error: policyError });
      return Promise.resolve({
        data: [{ requires_approval: args._game_id !== "g-open" && args._game_id !== "g-removed" }],
        error: null,
      });
    },
  },
}));
const kids = vi.hoisted(() => ({
  /** What useMyChildren answers; a test may replace it. */
  state: {
    children: [{ childUserId: "kid", displayName: "Kid" }],
    data: [{ childUserId: "kid", displayName: "Kid" }] as unknown[] | undefined,
    isLoading: false,
    isError: false,
    refetch: () => Promise.resolve(),
  },
}));
vi.mock("@/lib/child-safety", () => ({ useMyChildren: () => kids.state }));

const { guardianApprovalError, useGuardianApprovals } = await import("./guardian-approvals");

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const KIDS_ANSWERED = { ...kids.state };

afterEach(() => {
  kids.state = { ...KIDS_ANSWERED };
  for (const t of Object.keys(failing)) delete failing[t];
  policyError = null;
  onlineManager.setOnline(true);
});

describe("useGuardianApprovals", () => {
  it("lists requests the host already approved, and says so", async () => {
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.requests).toHaveLength(5));
    const statuses = requestFilters.find((f) => f.column === "status");
    expect(statuses?.values).toEqual(["pending", "approved"]);
    expect(result.current.requests.map((r) => [r.id, r.hostApproved])).toEqual([
      ["r-waiting", false],
      ["r-host-yes", true],
      ["r-open", false],
      ["r-removed", false],
      ["r-now-queue", false],
    ]);
  });

  it("says when the guardian's answer is the only one needed (an open game, task #71)", async () => {
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.requests).toHaveLength(5));
    expect(result.current.requests.map((r) => [r.id, r.guardianOnly])).toEqual([
      ["r-waiting", false],
      ["r-host-yes", false],
      ["r-open", true],
      ["r-removed", false],
      ["r-now-queue", false],
    ]);
    // The public join policy is read only for the requests sent to the guardian alone.
    expect(policyCalls).toContainEqual(["get_game_join_policy", { _game_id: "g-open" }]);
    expect(policyCalls).not.toContainEqual(["get_game_join_policy", { _game_id: "g1" }]);
  });
});

describe("useGuardianApprovals: an answer, never a guess", () => {
  const RAW = { code: "42501", message: "permission denied for table teams" };

  it("names the team and the game from the answer", async () => {
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.invites.map((i) => [i.id, i.teamName])).toEqual([["i1", "Hawks"]]);
    expect(result.current.requests.find((r) => r.id === "r-waiting")?.gameTitle).toBe("Pickup");
    expect(result.current.isError).toBe(false);
  });

  it("reports a failed children read as an error only while no children answer is held", async () => {
    kids.state = { ...KIDS_ANSWERED, children: [], data: undefined, isError: true };
    const failed = renderHook(() => useGuardianApprovals(), { wrapper });
    expect(failed.result.current.childrenAnswered).toBe(false);
    expect(failed.result.current.childrenError).toBe(true);
    failed.unmount();

    // A later children refresh failed, but the earlier answer is still held: not an error.
    kids.state = { ...KIDS_ANSWERED, isError: true };
    const held = renderHook(() => useGuardianApprovals(), { wrapper });
    expect(held.result.current.childrenAnswered).toBe(true);
    expect(held.result.current.childrenError).toBe(false);
  });

  it("has no answer while offline before the first one, which is not an empty list", async () => {
    onlineManager.setOnline(false);
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isError).toBe(false);
    expect(result.current.hasChildren).toBe(true);
  });

  it.each(["team_invites", "join_requests", "teams", "hosted_games"])(
    "a failed %s read is an error, not an empty list or a generic name",
    async (table) => {
      failing[table] = RAW;
      const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.data).toBeUndefined();
      expect(result.current.error).toBe(RAW);
      expect(result.current.invites).toEqual([]);
      expect(result.current.requests).toEqual([]);
    },
  );

  it("a failed join-policy read is an error: no request is shown as the guardian's answer alone", async () => {
    const policyRaw = { code: "PGRST301", message: "JWT expired" };
    policyError = policyRaw;
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBe(policyRaw);
  });
});

describe("a child the host removed from an open game (20261202100000)", () => {
  it("is not the guardian's answer alone: the host has to agree too", async () => {
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.requests).toHaveLength(5));
    expect(result.current.requests.map((r) => [r.id, r.removedByHost])).toEqual([
      ["r-waiting", false],
      ["r-host-yes", false],
      ["r-open", false],
      ["r-removed", true],
      ["r-now-queue", false],
    ]);
  });

  it("a failed removals read is an error, never the request shown as the guardian's answer alone", async () => {
    const removalsRaw = { code: "42501", message: "permission denied for table game_removals" };
    failing.game_removals = removalsRaw;
    const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBe(removalsRaw);
  });

  it.each(["PGRST205", "42P01"])(
    "no removals table yet (%s) means no removals: the open game stays the guardian's answer alone",
    async (code) => {
      failing.game_removals = { code, message: "relation public.game_removals does not exist" };
      const { result } = renderHook(() => useGuardianApprovals(), { wrapper });
      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(result.current.isError).toBe(false);
      expect(result.current.requests.map((r) => [r.id, r.guardianOnly, r.removedByHost])).toEqual([
        ["r-waiting", false, false],
        ["r-host-yes", false, false],
        ["r-open", true, false],
        ["r-removed", true, false],
        ["r-now-queue", false, false],
      ]);
    },
  );
});

describe("guardianApprovalError", () => {
  it("explains a child who is already in the game", () => {
    expect(guardianApprovalError(new Error("ALREADY_ON_ROSTER: this child is already in"))).toMatch(
      /already in this game/i,
    );
  });

  it("explains a guardian whose account cannot approve (audit F03)", () => {
    expect(guardianApprovalError(new Error("GUARDIAN_NOT_ELIGIBLE"))).toMatch(
      /can't approve for a child right now/i,
    );
  });

  it("explains a child whose account has no date of birth yet (20261111120000)", () => {
    const msg = guardianApprovalError(
      new Error(
        "AGE_VERIFICATION_REQUIRED: your player must add their date of birth before joining a team.",
      ),
    );
    expect(msg).toMatch(/needs a date of birth before they can join a team/i);
    expect(msg).not.toMatch(/AGE_VERIFICATION_REQUIRED|Something went wrong/);
  });

  it("asks the parent to sign the team's waiver for their child, not for themselves (20261111120000)", () => {
    // guardian_approve_team_invite raises the child's own wording.
    const raw = "WAIVER_REQUIRED: this team requires a signed waiver before you can join.";
    expect(guardianApprovalError(new Error(raw))).toBe(
      "Sign the team's waiver for your child first.",
    );
    expect(guardianApprovalError({ message: raw, code: "P0001" })).toBe(
      "Sign the team's waiver for your child first.",
    );
  });

  it("asks the parent for their own consent, not someone else's (CHILD_ACTIVITY_LOCKED)", () => {
    // guardian_approve_team_invite raises the bare code when child_features_locked (20261111120000).
    const parentSentence =
      "Your child's account is waiting on your parental consent before they can join a team. Approve it from the consent email we sent you (your child can send a new one from their account), then approve this invite again.";
    expect(guardianApprovalError(new Error("CHILD_ACTIVITY_LOCKED"))).toBe(parentSentence);
    expect(guardianApprovalError({ message: "CHILD_ACTIVITY_LOCKED", code: "P0001" })).toBe(
      parentSentence,
    );
    expect(guardianApprovalError(new Error("CHILD_ACTIVITY_LOCKED"))).not.toMatch(
      /A parent or guardian needs/,
    );
    // The guardian reads it inside the Parent Center, which has no consent control: point at the email.
    expect(guardianApprovalError(new Error("CHILD_ACTIVITY_LOCKED"))).not.toMatch(/Parent Center/);
    expect(guardianApprovalError(new Error("CHILD_ACTIVITY_LOCKED"))).toMatch(/consent email/);
    // The child's own screens keep the catalog sentence.
    expect(userErrorMessage(new Error("CHILD_ACTIVITY_LOCKED"), "x")).toBe(
      "A parent or guardian needs to approve this account before it can join a team.",
    );
    // The waiver wording and the fallback are unchanged.
    expect(guardianApprovalError(new Error("WAIVER_REQUIRED"))).toBe(
      "Sign the team's waiver for your child first.",
    );
    expect(guardianApprovalError(new Error("something odd"))).toBe(
      "Something went wrong. Please try again.",
    );
  });

  it("never shows the database's own text", () => {
    expect(guardianApprovalError(new Error("relation public.team_invites does not exist"))).toBe(
      "Something went wrong. Please try again.",
    );
    expect(guardianApprovalError(new TypeError("Failed to fetch"))).toMatch(/couldn't connect/i);
  });
});
