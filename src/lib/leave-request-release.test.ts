import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A player who leaves gives up their approved request with withdrawMyApprovedJoinRequest. An approved request left
 * behind with no roster row can seat the player again on their next visit and holds a place on a paid game, so a
 * failed delete is tried once more (it is scoped to the player's own approved row for the game, so repeating it is
 * safe) and the error left after that is thrown as it came, for the caller's userErrorMessage.
 */
type Answer = { error: { message: string; code?: string } | null } | "throw";
const env = vi.hoisted(() => ({
  deletes: [] as unknown[][][],
  subDeletes: [] as unknown[][][],
  answers: [] as Answer[],
  uid: "p1" as string | null,
}));

vi.mock("@/lib/current-user-id", () => ({ getCurrentUserId: async () => env.uid }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const filters: unknown[][] = [];
      const b = {
        delete() {
          if (table === "join_requests") env.deletes.push(filters);
          if (table === "payment_submissions") env.subDeletes.push(filters);
          return b;
        },
        eq(col: string, v: unknown) {
          filters.push([col, v]);
          return b;
        },
        then<T>(ok: (v: unknown) => T, ko?: (e: unknown) => T) {
          const answer = env.answers.shift() ?? { error: null };
          if (answer === "throw")
            return Promise.reject(new TypeError("Failed to fetch")).then(ok, ko);
          return Promise.resolve({ data: null, ...answer }).then(ok, ko);
        },
      };
      return b;
    },
  },
}));

import { deleteMyPendingSubmission, withdrawMyApprovedJoinRequest } from "./payments";

const approvedRow = [
  ["game_id", "g1"],
  ["player_id", "p1"],
  ["status", "approved"],
];

beforeEach(() => {
  env.deletes.length = 0;
  env.subDeletes.length = 0;
  env.answers = [];
  env.uid = "p1";
});

describe("withdrawMyApprovedJoinRequest", () => {
  it("deletes the player's approved request once when it works", async () => {
    await expect(withdrawMyApprovedJoinRequest("g1")).resolves.toBeUndefined();
    expect(env.deletes).toEqual([approvedRow]);
  });

  it("tries once more after a returned error and succeeds", async () => {
    env.answers = [{ error: { message: "timeout", code: "57014" } }, { error: null }];
    await expect(withdrawMyApprovedJoinRequest("g1")).resolves.toBeUndefined();
    expect(env.deletes).toEqual([approvedRow, approvedRow]);
  });

  it("tries once more after a network throw and succeeds", async () => {
    env.answers = ["throw", { error: null }];
    await expect(withdrawMyApprovedJoinRequest("g1")).resolves.toBeUndefined();
    expect(env.deletes).toHaveLength(2);
  });

  it("throws the second error as it came after two failures, and tries no more", async () => {
    const second = { message: "permission denied", code: "42501" };
    env.answers = [{ error: { message: "timeout", code: "57014" } }, { error: second }];
    await expect(withdrawMyApprovedJoinRequest("g1")).rejects.toBe(second);
    expect(env.deletes).toHaveLength(2);
  });

  it("does nothing when signed out", async () => {
    env.uid = null;
    await withdrawMyApprovedJoinRequest("g1");
    expect(env.deletes).toEqual([]);
  });
});

describe("deleteMyPendingSubmission", () => {
  it("deletes only a pending claim, so a verified payment or its refund record stays", async () => {
    await expect(deleteMyPendingSubmission("s1")).resolves.toBeUndefined();
    expect(env.subDeletes).toEqual([
      [
        ["id", "s1"],
        ["status", "pending"],
      ],
    ]);
  });
});
