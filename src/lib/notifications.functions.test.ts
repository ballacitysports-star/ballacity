import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A phone alert follows the recipient's own notification settings (notification_preferences.prefs); the in-app
 * notification is written whatever they say. The database and the push provider are faked.
 */

// A server function is its handler for these tests: validate, then run with the given context.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware: () => b,
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return (arg: { data?: unknown; context?: unknown }) =>
          fn({ data: validate(arg?.data), context: arg?.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));

const db = vi.hoisted(() => ({
  /** Saved settings by member; no entry, no row. */
  prefs: {} as Record<string, unknown>,
  /** How a settings read fails, if it does. */
  prefsRead: "ok" as "ok" | "error" | "throws" | "fails once",
  inserted: [] as Record<string, unknown>[],
  pushed: [] as { userId: string; title: string }[],
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async () => ({ data: true, error: null }),
    from: (table: string) => {
      if (table === "notifications")
        return {
          insert: async (row: Record<string, unknown>) => {
            db.inserted.push(row);
            return { error: null };
          },
        };
      if (table !== "notification_preferences") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          in: async (_column: string, ids: string[]) => {
            if (db.prefsRead === "throws") throw new Error("network down");
            if (db.prefsRead === "error") return { data: null, error: { message: "timeout" } };
            if (db.prefsRead === "fails once") {
              db.prefsRead = "ok";
              return { data: null, error: { message: "timeout" } };
            }
            // Postgres finds a uuid in either letter case and answers with it in lower case.
            const wanted = ids.map((id) => id.toLowerCase());
            const data = Object.entries(db.prefs)
              .filter(([user_id]) => wanted.includes(user_id))
              .map(([user_id, prefs]) => ({ user_id, prefs }));
            return { data, error: null };
          },
        }),
      };
    },
  },
}));
vi.mock("@/lib/push.server", () => ({
  deliverPush: async (p: { userId: string; title: string }) => {
    db.pushed.push(p);
    return { ok: true as const };
  },
}));

import { CLIENT_NOTIFICATION_TYPES } from "@/lib/notification-guard";
import { createNotificationForUser } from "@/lib/notifications.functions";

const SENDER = "00000000-0000-4000-8000-000000000001";
const TARGET = "00000000-0000-4000-8000-00000000000a";
const send = (type: string, user_id = TARGET) =>
  createNotificationForUser({
    data: { user_id, type, title: "Hi", link: "/games/g1" },
    context: { userId: SENDER },
  } as never);

beforeEach(() => {
  db.prefs = {};
  db.prefsRead = "ok";
  db.inserted = [];
  db.pushed = [];
});

/** The row as it is written with or without a push. */
const rowOf = (type: string) => ({
  user_id: TARGET,
  type,
  title: "Hi",
  body: null,
  link: "/games/g1",
});

describe("a phone alert follows the recipient's settings", () => {
  it.each([
    ["message", "messages"],
    ["payment_submitted", "payments"],
    ["payment_reminder", "payments"],
    ["game_time_changed", "gameUpdates"],
    ["join_approved", "gameUpdates"],
    ["participant_joined", "gameUpdates"],
    ["waitlist_join", "gameUpdates"],
  ])("%s: pushed with %s on; with it off, only the in-app row", async (type, category) => {
    db.prefs[TARGET] = { [category]: { inApp: true, push: true } };
    expect(await send(type)).toEqual({ ok: true });
    expect(db.pushed.map((p) => p.userId)).toEqual([TARGET]);

    db.prefs[TARGET] = { [category]: { inApp: true, push: false } };
    expect(await send(type)).toEqual({ ok: true });
    expect(db.pushed).toHaveLength(1);
    expect(db.inserted).toEqual([rowOf(type), rowOf(type)]);
  });

  it.each([...CLIENT_NOTIFICATION_TYPES])(
    "%s is still pushed to a member with no saved settings",
    async (type) => {
      await send(type);
      expect(db.inserted).toEqual([rowOf(type)]);
      expect(db.pushed).toHaveLength(1);
    },
  );

  it("a player joining follows Game updates, not Other activity", async () => {
    db.prefs[TARGET] = { general: { inApp: true, push: false } };
    await send("participant_joined");
    expect(db.pushed).toHaveLength(1);
  });

  it("the sender's own settings do not matter", async () => {
    db.prefs[SENDER] = { messages: { push: false } };
    await send("message");
    expect(db.pushed).toHaveLength(1);
  });

  it("the settings count however the sender's app spells the member's id", async () => {
    db.prefs[TARGET] = { messages: { push: false } };
    await send("message", TARGET.toUpperCase());
    expect(db.inserted).toHaveLength(1);
    expect(db.pushed).toEqual([]);
  });

  it("settings that can be read at the second try count", async () => {
    db.prefsRead = "fails once";
    await send("message");
    expect(db.pushed).toHaveLength(1);

    db.prefsRead = "fails once";
    db.prefs[TARGET] = { messages: { push: false } };
    await send("message");
    expect(db.pushed).toHaveLength(1);
  });

  it.each(["error", "throws"] as const)(
    "settings that cannot be read (%s): the in-app row is written, nothing is pushed, the call succeeds",
    async (how) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      db.prefsRead = how;
      expect(await send("message")).toEqual({ ok: true });
      expect(db.inserted).toEqual([rowOf("message")]);
      expect(db.pushed).toEqual([]);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    },
  );
});
