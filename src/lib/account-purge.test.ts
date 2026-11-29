import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * purgeUserAccount is the one place an account's data is erased, for both
 * self-service deletion and a guardian deleting a managed child. The admin
 * client is a recording stand-in, so these pin what is erased, for whom, and in
 * what order — not what the database does with it.
 *
 * Found on the live database: deleting a managed child left one notifications
 * row and one session_activity row behind. Neither table has a foreign key to
 * auth.users, so deleting the auth user never reached them.
 */

const log = vi.hoisted(() => [] as string[]);
// What the stand-in auth.admin.deleteUser answers; null means it deleted the user.
const deleteUserError = vi.hoisted(() => ({ current: null as { message: string } | null }));

vi.mock("@/integrations/supabase/client.server", () => {
  const table = (name: string) => ({
    // The up-front "does this account manage a child?" check reads counts; none here.
    select: () => ({ eq: async () => ({ count: 0, error: null }) }),
    update: () => ({
      eq: async () => {
        log.push(`update ${name}`);
        return { error: null };
      },
    }),
    delete: () => ({
      eq: async (column: string, value: string) => {
        log.push(`delete ${name}.${column}=${value}`);
        return { error: null };
      },
    }),
  });
  return {
    supabaseAdmin: {
      from: table,
      storage: { from: () => ({ list: async () => ({ data: [] }), remove: async () => ({}) }) },
      auth: {
        admin: {
          deleteUser: async (id: string) => {
            log.push(`auth.deleteUser ${id}`);
            return { error: deleteUserError.current };
          },
        },
      },
    },
  };
});

import { purgeUserAccount } from "./account-purge.server";

const USER = "11111111-1111-4111-8111-111111111111";

// Keyed by user_id with no foreign key to auth.users, so the final delete of the
// auth user never reaches them.
const NOT_CASCADED = [
  "account_profiles",
  "notifications",
  "scheduled_notifications",
  "session_activity",
];

describe("purgeUserAccount", () => {
  beforeEach(() => {
    log.length = 0;
    deleteUserError.current = null;
  });

  it.each(NOT_CASCADED)("removes the account's %s rows itself", async (table) => {
    await purgeUserAccount(USER);
    expect(log).toContain(`delete ${table}.user_id=${USER}`);
  });

  it("removes them before it deletes the auth user; only the join requests come after", async () => {
    await purgeUserAccount(USER);
    const auth = log.indexOf(`auth.deleteUser ${USER}`);
    expect(log.slice(auth + 1)).toEqual([`delete join_requests.player_id=${USER}`]);
    for (const table of NOT_CASCADED) {
      expect(log.indexOf(`delete ${table}.user_id=${USER}`)).toBeGreaterThanOrEqual(0);
      expect(log.indexOf(`delete ${table}.user_id=${USER}`)).toBeLessThan(auth);
    }
  });

  it("removes the account's own join requests (by player), last, once the auth user is deleted", async () => {
    await purgeUserAccount(USER);
    const requests = log.indexOf(`delete join_requests.player_id=${USER}`);
    expect(requests).toBe(log.length - 1);
    expect(requests).toBeGreaterThan(log.indexOf(`auth.deleteUser ${USER}`));
    // Only the account's own: never the requests to games it hosts.
    expect(log).not.toContain(`delete join_requests.host_id=${USER}`);
  });

  it("leaves the join requests of an account whose deletion fails", async () => {
    // A refused or failed delete (a key that refuses, a GoTrue error, a deadlock) leaves the account
    // live: its approved places, pending asks and the host's decisions on them must still be there.
    deleteUserError.current = { message: "Database error deleting user" };
    await expect(purgeUserAccount(USER)).rejects.toThrow("Database error deleting user");
    expect(log).toContain(`auth.deleteUser ${USER}`);
    expect(log.some((entry) => entry.startsWith("delete join_requests."))).toBe(false);
  });

  it("only ever erases rows belonging to the account it was given", async () => {
    await purgeUserAccount(USER);
    const erasing = log.filter((entry) => entry.startsWith("delete ") || entry.startsWith("auth."));
    expect(erasing.length).toBeGreaterThan(NOT_CASCADED.length);
    for (const entry of erasing)
      expect(entry.endsWith(`=${USER}`) || entry.endsWith(` ${USER}`)).toBe(true);
  });
});
