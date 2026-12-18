/* eslint-disable @typescript-eslint/no-explicit-any -- an in-memory Supabase stub */
import { describe, expect, it } from "vitest";
import { failureBehind } from "./error-report";
import { GUARDIAN_NEEDS_FAILED, guardianNeedsForGame } from "./join-guardian.server";
import { hostBadge, joinWait, playerWaitCopy } from "./join-guardian-status";

function fakeAdmin(
  tables: Record<string, any[]>,
  inForce?: (children: string[]) => { child_user_id: string }[],
  // A table whose read fails with this error (PostgREST's shape: no data).
  failing: Record<string, { message: string }> = {},
  // A table whose read answers no rows array and no error.
  noRows: string[] = [],
) {
  return {
    ...(inForce
      ? { rpc: async (_fn: string, args: any) => ({ data: inForce(args._children), error: null }) }
      : {}),
    from(table: string) {
      let rows = [...(tables[table] ?? [])];
      const error = failing[table];
      const q: any = {
        select: () => q,
        eq: (k: string, v: unknown) => ((rows = rows.filter((r) => r[k] === v)), q),
        in: (k: string, v: unknown[]) => ((rows = rows.filter((r) => v.includes(r[k]))), q),
        maybeSingle: async () => (error ? { data: null, error } : { data: rows[0] ?? null }),
        then: (res: (v: unknown) => unknown) =>
          res(
            error
              ? { data: null, error }
              : noRows.includes(table)
                ? { data: null, error: null }
                : { data: rows },
          ),
      };
      return q;
    },
  };
}

const world = () => ({
  hosted_games: [{ id: "g1", host_id: "host" }],
  join_requests: [
    { id: "r-kid", game_id: "g1", player_id: "kid", status: "pending", guardian_approved_at: null },
    {
      id: "r-teen",
      game_id: "g1",
      player_id: "teen",
      status: "approved",
      guardian_approved_at: "2026-10-28",
    },
    {
      id: "r-adult",
      game_id: "g1",
      player_id: "adult",
      status: "pending",
      guardian_approved_at: null,
    },
    {
      id: "r-no",
      game_id: "g1",
      player_id: "kid2",
      status: "rejected",
      guardian_approved_at: null,
    },
  ],
  guardian_links: [
    { child_user_id: "kid", status: "active" },
    { child_user_id: "teen", status: "active" },
    { child_user_id: "kid2", status: "active" },
    { child_user_id: "adult", status: "revoked" },
  ],
});

describe("guardianNeedsForGame", () => {
  it("tells the host which requests need a parent, and which parents have approved", async () => {
    const out = await guardianNeedsForGame(fakeAdmin(world()) as any, {
      gameId: "g1",
      callerId: "host",
    });
    expect(out).toEqual([
      { requestId: "r-kid", needsGuardian: true, guardianApproved: false },
      { requestId: "r-teen", needsGuardian: true, guardianApproved: true },
      { requestId: "r-adult", needsGuardian: false, guardianApproved: false },
    ]);
  });

  it("stops asking for a guardian once the child has turned 18, whatever the link row still says", async () => {
    // 20261125200000: the database rule leaves out a link whose child is a known adult; "teen" is 18 now.
    const out = await guardianNeedsForGame(
      fakeAdmin(world(), (children) =>
        ["kid", "kid2"].filter((c) => children.includes(c)).map((c) => ({ child_user_id: c })),
      ) as any,
      { gameId: "g1", callerId: "host" },
    );
    expect(out.map((r) => [r.requestId, r.needsGuardian])).toEqual([
      ["r-kid", true],
      ["r-teen", false],
      ["r-adult", false],
    ]);
  });

  it("refuses anyone who is not the game's host", async () => {
    await expect(
      guardianNeedsForGame(fakeAdmin(world()) as any, { gameId: "g1", callerId: "kid" }),
    ).rejects.toThrow("Only the host");
    await expect(
      guardianNeedsForGame(fakeAdmin(world()) as any, { gameId: "nope", callerId: "host" }),
    ).rejects.toThrow("Only the host");
  });
});

describe("guardianNeedsForGame when a read fails", () => {
  const host = { gameId: "g1", callerId: "host" };

  it.each([["hosted_games"], ["join_requests"], ["guardian_links"]])(
    "throws fixed words when the %s read fails, never 'not the host' or 'no guardian needed'",
    async (table) => {
      const failure = { message: `relation "${table}" timed out` };
      const err = await guardianNeedsForGame(
        fakeAdmin(world(), undefined, { [table]: failure }) as any,
        host,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(GUARDIAN_NEEDS_FAILED);
      expect((err as Error).message).not.toMatch(/Only the host|timed out/);
      // The reporter keeps the failure behind the words.
      expect(failureBehind(err)).toEqual(failure);
    },
  );

  it.each([["join_requests"], ["guardian_links"]])(
    "throws fixed words when the %s read answers no rows and no error, never 'no guardian needed'",
    async (table) => {
      await expect(
        guardianNeedsForGame(fakeAdmin(world(), undefined, {}, [table]) as any, host),
      ).rejects.toThrow(GUARDIAN_NEEDS_FAILED);
    },
  );

  it("throws when both the rule and the table fallback fail, rather than mark every request as needing no guardian", async () => {
    const admin = {
      ...fakeAdmin(world(), undefined, { guardian_links: { message: "timeout" } }),
      rpc: async () => ({ data: null, error: { message: "function missing" } }),
    };
    await expect(guardianNeedsForGame(admin as any, host)).rejects.toThrow(GUARDIAN_NEEDS_FAILED);
  });

  it("still says 'Only the host can see this' to a caller who is not the host, and for a game that is not there", async () => {
    await expect(
      guardianNeedsForGame(fakeAdmin(world()) as any, { gameId: "g1", callerId: "kid" }),
    ).rejects.toThrow("Only the host can see this");
    await expect(
      guardianNeedsForGame(fakeAdmin(world()) as any, { gameId: "nope", callerId: "host" }),
    ).rejects.toThrow("Only the host can see this");
  });

  it("answers no requests as none, without reading the links", async () => {
    const out = await guardianNeedsForGame(
      fakeAdmin({ ...world(), join_requests: [] }, undefined, {
        guardian_links: { message: "not read" },
      }) as any,
      host,
    );
    expect(out).toEqual([]);
  });
});

describe("join status wording", () => {
  it("has nothing to add for someone with no guardian, or a declined request", () => {
    expect(
      joinWait({ hostStatus: "pending", needsGuardian: false, guardianApproved: false }),
    ).toBeNull();
    expect(
      joinWait({ hostStatus: "rejected", needsGuardian: true, guardianApproved: false }),
    ).toBeNull();
    expect(
      joinWait({ hostStatus: "pending", needsGuardian: true, guardianApproved: true }),
    ).toBeNull();
  });

  it("says who is still to answer", () => {
    const both = joinWait({ hostStatus: "pending", needsGuardian: true, guardianApproved: false })!;
    expect(both).toEqual({ onParent: true, onHost: true });
    expect(playerWaitCopy(both).title).toMatch(/parent and the host/i);
    const parentOnly = joinWait({
      hostStatus: "approved",
      needsGuardian: true,
      guardianApproved: false,
    })!;
    expect(parentOnly).toEqual({ onParent: true, onHost: false });
    expect(playerWaitCopy(parentOnly).title).toMatch(/waiting for your parent/i);
  });

  it("badges a minor's request for the host", () => {
    expect(hostBadge({ needsGuardian: true, guardianApproved: false })).toEqual({
      label: "Needs parent OK",
      tone: "warn",
    });
    expect(hostBadge({ needsGuardian: true, guardianApproved: true })).toEqual({
      label: "Parent approved",
      tone: "ok",
    });
    expect(hostBadge({ needsGuardian: false, guardianApproved: false })).toBeNull();
  });
});
