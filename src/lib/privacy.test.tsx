// @vitest-environment jsdom
/**
 * useMyPrivacy: the member's privacy settings (profile visibility, who can message or invite them,
 * AI processing). A failed read used to come back as the defaults, and every change upserted a
 * whole row built from this screen's copy: the defaults over every saved setting after a failed
 * read, and this device's stale copy over a change made on another device since. A change now
 * writes only user_id and the columns it changes, whatever state the read is in, and the settings
 * are read again after every save. A failed read is an error with no settings, never the defaults,
 * and a change never fills the screen with defaults either. The answer is per account: after an
 * account switch the previous account's settings are never shown, and a change made while the
 * client's session is another account's writes nothing. The table is faked; with `db.table` on,
 * an upsert changes the faked row the way the database does (only the sent columns on an existing
 * row, the column defaults for the rest of a new one).
 */
import { useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  /** The app's signed-in account (src/hooks/use-auth.ts); `auth` is the client's own session. */
  signedIn: "u1" as string | null,
  auth: { data: { user: { id: "u1" } as { id: string } | null }, error: null } as {
    data: { user: { id: string } | null };
    error: unknown;
  },
  /** While set, account lookups wait for it: a lookup that has not answered yet. */
  authHold: null as Promise<void> | null,
  read: { data: null, error: null } as Answer,
  reads: 0,
  /** While set, reads wait for it: an answer that has not come back yet. */
  hold: null as Promise<void> | null,
  /** The upsert's answer; `status` is the HTTP status postgrest-js reports with it, if set. */
  write: { error: null } as { error: unknown; status?: number },
  /** While set, saves wait for it: a save that has been sent but has not answered yet. */
  writeHold: null as Promise<void> | null,
  /** When on, a successful upsert changes the row the next read answers with. */
  table: false,
  /** The table's column defaults (supabase/migrations), for a row the upsert inserts. */
  columnDefaults: {} as Record<string, unknown>,
  upserts: [] as Record<string, unknown>[],
  upsertCalls: [] as Array<{ table: string; options: unknown }>,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: db.signedIn ? { id: db.signedIn } : null, loading: false }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getUser: async () => {
        const answer = db.auth;
        if (db.authHold) await db.authHold;
        return answer;
      },
    },
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          db.reads += 1;
          const answer = db.read;
          if (db.hold) await db.hold;
          return answer;
        },
        upsert: async (row: Record<string, unknown>, options: unknown) => {
          db.upserts.push(row);
          db.upsertCalls.push({ table, options });
          const answer = db.write;
          if (db.writeHold) await db.writeHold;
          if (db.table && !answer.error) {
            // ON CONFLICT (user_id) DO UPDATE sets only the sent columns; an insert takes the
            // column defaults for the rest.
            const stored = db.read.data as Record<string, unknown> | null;
            db.read = {
              data: stored ? { ...stored, ...row } : { ...db.columnDefaults, ...row },
              error: null,
            };
          }
          return answer;
        },
      };
      return q;
    },
  },
}));

import { DEFAULT_PRIVACY, useMyPrivacy, type PrivacyPreferences } from "./privacy";

const RAW = { message: "permission denied for table privacy_preferences", code: "42501" };
/** A save whose answer never came back (postgrest-js on a fetch failure or abort: code ''). */
const FETCH_FAILED = {
  message: "TypeError: Failed to fetch",
  details: "TypeError: Failed to fetch",
  hint: "",
  code: "",
};
/** A save answered by a gateway's own error page, not by the database (postgrest-js: message only). */
const GATEWAY_PAGE = { message: "<html><body><h1>502 Bad Gateway</h1></body></html>" };
const NOT_LOADED = "Couldn't load your privacy settings. Please try again.";
/** A member who has saved their settings: everything differs from the defaults. */
const STORED: PrivacyPreferences = {
  ...DEFAULT_PRIVACY,
  profile_visibility: "private",
  location_precision: "hidden",
  allow_messages: "nobody",
  allow_invites: "shared",
  allow_regular_invites: false,
  ai_processing: false,
  show_online_status: false,
  require_follow_approval: true,
};

/** Another member's saved settings: they differ from STORED and from the defaults. */
const OTHER: PrivacyPreferences = {
  ...DEFAULT_PRIVACY,
  profile_visibility: "members",
  allow_messages: "shared",
  marketing_emails: true,
};

/** One change per setting, each to a value STORED does not have. */
const ONE_CHANGE: Array<[keyof PrivacyPreferences, Partial<PrivacyPreferences>]> = [
  ["profile_visibility", { profile_visibility: "members" }],
  ["require_follow_approval", { require_follow_approval: false }],
  ["location_precision", { location_precision: "city" }],
  ["show_sports", { show_sports: false }],
  ["show_games_played", { show_games_played: false }],
  ["allow_messages", { allow_messages: "shared" }],
  ["allow_invites", { allow_invites: "nobody" }],
  ["allow_regular_invites", { allow_regular_invites: true }],
  ["show_online_status", { show_online_status: true }],
  ["marketing_emails", { marketing_emails: true }],
  ["ai_processing", { ai_processing: true }],
  ["ai_training_opt_in", { ai_training_opt_in: true }],
  ["ai_disclosure_ack_at", { ai_disclosure_ack_at: "2026-12-01T00:00:00Z" }],
];

/** Every render, with the account signed in at the time and the settings it showed. */
let shown: Array<{ as: string | null; prefs: PrivacyPreferences | undefined }> = [];
/** Every committed render, with the account signed in at the time and whether it said saving. */
let committed: Array<{ as: string | null; saving: boolean }> = [];

/** Mounts the hook; pass the client of an earlier render to come back to the same cache. */
function renderPrivacy(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => {
      const privacy = useMyPrivacy();
      shown.push({ as: db.signedIn, prefs: privacy.prefs });
      const commit = { as: db.signedIn, saving: privacy.saving };
      useLayoutEffect(() => void committed.push(commit));
      return privacy;
    },
    { wrapper },
  );
  return { ...hook, qc };
}

beforeEach(() => {
  db.signedIn = "u1";
  db.auth = { data: { user: { id: "u1" } }, error: null };
  db.authHold = null;
  db.read = { data: { user_id: "u1", ...STORED }, error: null };
  db.reads = 0;
  db.hold = null;
  db.write = { error: null };
  db.writeHold = null;
  db.table = false;
  db.columnDefaults = { ...DEFAULT_PRIVACY };
  db.upserts = [];
  db.upsertCalls = [];
  shown = [];
  committed = [];
  onlineManager.setOnline(true);
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

const tick = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

/** Lets the re-read after a save answer, and the hook show what it left. */
async function settleAfterSave(reads = 2) {
  await waitFor(() => expect(db.reads).toBe(reads));
  await tick();
}

/** The one write sent: exactly user_id and the change, to the privacy table, upserted on user_id. */
function expectOnlyWrite(userId: string, patch: Partial<PrivacyPreferences>) {
  expect(db.upserts).toEqual([{ user_id: userId, ...patch }]);
  expect(Object.keys(db.upserts[0]).sort()).toEqual(["user_id", ...Object.keys(patch)].sort());
  expect(db.upsertCalls).toEqual([
    { table: "privacy_preferences", options: { onConflict: "user_id" } },
  ]);
}

/** The app and the client's session switch to `user`; a read answers with that account's row. */
function signIn(user: string | null) {
  db.signedIn = user;
  db.auth = { data: { user: user ? { id: user } : null }, error: null };
  if (user) db.read = { data: { user_id: user, ...(user === "u1" ? STORED : OTHER) }, error: null };
}

/** Sends a change with its write held; the function returned lets it answer, with its outcome. */
async function heldChange(update: () => Promise<unknown>) {
  let release = () => {};
  db.writeHold = new Promise<void>((r) => (release = r));
  const sent = db.upserts.length + 1;
  let save: Promise<unknown> = Promise.resolve();
  act(() => {
    save = update().catch((e: unknown) => e);
  });
  await waitFor(() => expect(db.upserts).toHaveLength(sent));
  db.writeHold = null;
  return () =>
    act(async () => {
      release();
      return save;
    });
}

/** Every commit since `from` (at least one) was as `as`, and said `saving`. */
function expectCommits(from: number, as: string | null, saving: boolean) {
  const since = committed.slice(from);
  expect(since.length).toBeGreaterThan(0);
  expect(since).toEqual(since.map(() => ({ as, saving })));
}

describe("useMyPrivacy: the read", () => {
  it("answers with the stored row", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isError).toBe(false);
  });

  it("is loading, with no settings, until the read answers", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.isError).toBe(false);
    await act(async () => answer());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.isLoading).toBe(false);
  });

  it("no row yet is an answer: the defaults", async () => {
    db.read = { data: null, error: null };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toEqual(DEFAULT_PRIVACY);
    expect(result.current.loaded).toBe(true);
  });

  it.each([
    ["the read fails", () => (db.read = { data: null, error: RAW })],
    ["the account lookup fails", () => (db.auth = { data: { user: null }, error: RAW })],
    ["there is no account", () => (db.auth = { data: { user: null }, error: null })],
  ])("is an error with no settings, never the defaults, when %s", async (_l, fail) => {
    fail();
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(result.current.isLoading).toBe(false);
  });

  it("refetch reads again: a failed read, then the stored settings", async () => {
    db.read = { data: null, error: RAW };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    db.read = { data: { user_id: "u1", ...STORED }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.isError).toBe(false);
    expect(db.reads).toBe(2);
  });

  it("keeps the answer when a later refresh fails", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
  });
});

describe("useMyPrivacy: a change writes only user_id and the changed columns", () => {
  it.each(ONE_CHANGE)("%s, after the read answered", async (_key, patch) => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => {
      await result.current.update(patch);
    });
    expectOnlyWrite("u1", patch);
  });

  it("several columns at once: those columns only", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const patch = { ai_processing: true, ai_training_opt_in: true };
    await act(async () => {
      await result.current.update(patch);
    });
    expectOnlyWrite("u1", patch);
  });

  it("while the read has not answered", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    const patch = { ai_disclosure_ack_at: "2026-12-01T00:00:00Z" };
    await act(async () => {
      await result.current.update(patch);
    });
    expectOnlyWrite("u1", patch);
    await act(async () => answer());
  });

  it("after the read failed", async () => {
    db.read = { data: null, error: RAW };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    const patch = { profile_visibility: "members" as const };
    await act(async () => {
      await result.current.update(patch);
    });
    expectOnlyWrite("u1", patch);
  });

  it("for a member with no row yet", async () => {
    db.read = { data: null, error: null };
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => {
      await result.current.update({ ai_processing: false });
    });
    expectOnlyWrite("u1", { ai_processing: false });
  });
});

describe("useMyPrivacy: what a change leaves in the database", () => {
  it("keeps a change another device made since this screen read the settings", async () => {
    db.table = true;
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs?.allow_messages).toBe("nobody");
    // Another device lets everyone message this member, after this screen read.
    db.read = {
      data: { ...(db.read.data as object), allow_messages: "everyone" },
      error: null,
    };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    expectOnlyWrite("u1", { show_sports: false });
    expect(db.read.data).toEqual({
      user_id: "u1",
      ...STORED,
      allow_messages: "everyone",
      show_sports: false,
    });
    // Read again: the screen shows both changes.
    await settleAfterSave();
    expect(result.current.prefs).toMatchObject({
      ...STORED,
      allow_messages: "everyone",
      show_sports: false,
    });
  });

  it.each([
    ["while the read has not answered", true],
    ["after the read failed", false],
  ])("leaves every other stored setting as it was when made %s", async (_l, pendingRead) => {
    db.table = true;
    let answer = () => {};
    if (pendingRead) {
      db.hold = new Promise<void>((r) => (answer = r));
    } else {
      // The read fails, but the row is there.
      db.read = { data: null, error: RAW };
    }
    const { result } = renderPrivacy();
    if (pendingRead) await waitFor(() => expect(db.reads).toBe(1));
    else await waitFor(() => expect(result.current.isError).toBe(true));
    db.read = { data: { user_id: "u1", ...STORED }, error: null };
    await act(async () => {
      await result.current.update({ ai_disclosure_ack_at: "2026-12-01T00:00:00Z" });
    });
    expectOnlyWrite("u1", { ai_disclosure_ack_at: "2026-12-01T00:00:00Z" });
    // Private stays private, hidden location stays hidden, AI stays off, and so on.
    expect(db.read.data).toEqual({
      user_id: "u1",
      ...STORED,
      ai_disclosure_ack_at: "2026-12-01T00:00:00Z",
    });
    await act(async () => answer());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toMatchObject({
      ...STORED,
      ai_disclosure_ack_at: "2026-12-01T00:00:00Z",
    });
  });
});

describe("useMyPrivacy: the cache around a change", () => {
  it("on settings already read, shows the change at once, then reads again", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const saved = await heldChange(() => result.current.update({ show_sports: false }));
    await waitFor(() => expect(result.current.prefs?.show_sports).toBe(false));
    expect(result.current.saving).toBe(true);
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    expect(db.reads).toBe(1);
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    expect(await saved()).toBeUndefined();
    await settleAfterSave();
    expect(result.current.saving).toBe(false);
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
  });

  it("another screen open on the same settings says saving while a change made here is out, and stops once the save answers, before the read after it does", async () => {
    const here = renderPrivacy();
    const there = renderPrivacy(here.qc);
    await waitFor(() => expect(there.result.current.loaded).toBe(true));
    // A first change is saved; the read after it is held, so the settings stay unconfirmed and
    // the second save's answer changes nothing in the cache.
    let answerRead = () => {};
    db.hold = new Promise<void>((r) => (answerRead = r));
    await act(async () => {
      await here.result.current.update({ show_sports: false });
    });
    await waitFor(() => expect(db.reads).toBe(2));
    const answer = await heldChange(() => here.result.current.update({ show_games_played: false }));
    await tick();
    expect(there.result.current.saving).toBe(true);
    expect(await answer()).toBeUndefined();
    await waitFor(() => expect(db.reads).toBe(3));
    await tick();
    expect(here.result.current.saving).toBe(false);
    expect(there.result.current.saving).toBe(false);
    await act(async () => answerRead());
    await tick();
    expect(there.result.current.saving).toBe(false);
  });

  it("after a successful save, keeps showing the change while the read after it is on its way", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    // The re-read is held: the page keeps its controls and the change, with no Loading.
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    expect(result.current.loaded).toBe(true);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isError).toBe(false);
    const fromSave = shown.slice(shown.findIndex((s) => s.prefs?.show_sports === false));
    expect(fromSave.every((s) => s.prefs?.show_sports === false)).toBe(true);
    await act(async () => answer());
    await tick();
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    expect(result.current.loaded).toBe(true);
  });

  it("a second change, made while the read after a saved first change is on its way, is shown at once", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // Change A is saved; the read after it is held.
    let answerA = () => {};
    db.hold = new Promise<void>((r) => (answerA = r));
    await act(async () => {
      await result.current.update({ ai_processing: true });
    });
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    expect(result.current.loaded).toBe(true);
    expect(result.current.prefs?.ai_processing).toBe(true);
    // Change B, while A's read is still out; B's write is held.
    const saved = await heldChange(() => result.current.update({ show_sports: false }));
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    await tick();
    expect(result.current.saving).toBe(true);
    expect(result.current.prefs).toMatchObject({
      ...STORED,
      ai_processing: true,
      show_sports: false,
    });
    // B is saved; the read after it answers with what the database stored (the AI clamp kept
    // ai_processing off).
    db.hold = null;
    db.read = {
      data: { user_id: "u1", ...STORED, ai_processing: false, show_sports: false },
      error: null,
    };
    expect(await saved()).toBeUndefined();
    await act(async () => answerA());
    await settleAfterSave(3);
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    expect(result.current.isError).toBe(false);
  });

  it("a read already on its way when the change is made does not put back the value from before it", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // A refresh starts and answers late, with the row from before the change.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    act(() => {
      void result.current.refetch();
    });
    await waitFor(() => expect(db.reads).toBe(2));
    const saved = await heldChange(() => result.current.update({ show_sports: false }));
    await waitFor(() => expect(result.current.prefs?.show_sports).toBe(false));
    await act(async () => answer());
    await tick();
    expect(result.current.prefs?.show_sports).toBe(false);
    db.hold = null;
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    expect(await saved()).toBeUndefined();
    await settleAfterSave(3);
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    const afterChange = shown.slice(shown.findIndex((s) => s.prefs?.show_sports === false));
    expect(afterChange.every((s) => s.prefs?.show_sports === false)).toBe(true);
  });

  it("ends on what the database stored, not on what was sent", async () => {
    // A minor whose guardian has not allowed AI: the database keeps ai_processing off.
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => {
      await result.current.update({ ai_processing: true });
    });
    expectOnlyWrite("u1", { ai_processing: true });
    await settleAfterSave();
    expect(result.current.prefs?.ai_processing).toBe(false);
  });

  it("while the read has not answered, never fills the settings with defaults", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    // The first read answers with the row from before the change; the read after it, with the change.
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    await tick();
    expect(qc.getQueryData(["privacy-preferences", "u1"])).toBeUndefined();
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(db.reads).toBe(2);
    await act(async () => answer());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // Only the read made after the save is shown: never the defaults, never the row from before.
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    for (const s of shown) if (s.prefs) expect(s.prefs).toMatchObject({ show_sports: false });
  });

  it.each([
    ["saved", { error: null }],
    ["refused", { error: RAW }],
  ])(
    "after a failed read, a change that is %s never fills the settings with defaults",
    async (_l, write) => {
      db.read = { data: null, error: RAW };
      const { result, qc } = renderPrivacy();
      await waitFor(() => expect(result.current.isError).toBe(true));
      db.write = write;
      await act(async () => {
        await result.current
          .update({ ai_disclosure_ack_at: "2026-12-01T00:00:00Z" })
          .catch(() => {});
      });
      await settleAfterSave();
      expect(qc.getQueryData(["privacy-preferences", "u1"])).toBeUndefined();
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.isError).toBe(true);
      expect(shown.every((s) => s.prefs === undefined)).toBe(true);
    },
  );

  it("a failed save rejects, puts the read value back and reads again", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: RAW };
    const saved = await heldChange(() => result.current.update({ profile_visibility: "public" }));
    await waitFor(() => expect(result.current.prefs?.profile_visibility).toBe("public"));
    // Hold the read after the failed save, to see what the failure itself leaves.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    expect(await saved()).toBe(RAW);
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    expect(result.current.saving).toBe(false);
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
    await act(async () => answer());
    await tick();
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.isError).toBe(false);
  });

  it("a failed save, then a failed re-read, leaves the settings that were read; the next change writes only itself", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: RAW };
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ profile_visibility: "public" }).catch(() => {});
    });
    await settleAfterSave();
    // The database refused the change (42501): nothing new was stored, so what was read stays.
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
    db.write = { error: null };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1]).toEqual({ user_id: "u1", show_sports: false });
  });

  it("a saved change the read after it could not confirm is not shown as stored: the load error, then what the database stored", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // A 15-year-old picks Everyone, the minor floor stores Signed-in members, and the read after
    // the save fails: what was sent is not what is stored.
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ profile_visibility: "public" });
    });
    expectOnlyWrite("u1", { profile_visibility: "public" });
    await settleAfterSave();
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(result.current.isLoading).toBe(false);
    db.read = { data: { user_id: "u1", ...STORED, profile_visibility: "members" }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.isError).toBe(false);
    expect(result.current.prefs).toMatchObject({ ...STORED, profile_visibility: "members" });
    expect(db.upserts).toHaveLength(1);
  });

  it.each([
    ["the connection failed", FETCH_FAILED],
    ["a gateway answered with its own error page", GATEWAY_PAGE],
  ])(
    "a save that got no answer (%s), then a failed re-read: the load error, then what the database stored",
    async (_l, failure) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      // The write may have been stored; only its answer is missing. The read after it fails.
      db.write = { error: failure };
      db.read = { data: null, error: RAW };
      let error: unknown = null;
      await act(async () => {
        await result.current.update({ profile_visibility: "public" }).catch((e) => {
          error = e;
        });
      });
      expect(error).toBe(failure);
      expectOnlyWrite("u1", { profile_visibility: "public" });
      await settleAfterSave();
      // Neither the value that was read nor the change is shown as stored.
      expect(result.current.isError).toBe(true);
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.loaded).toBe(false);
      expect(result.current.isLoading).toBe(false);
      // Try again: the change had been stored.
      db.read = { data: { user_id: "u1", ...STORED, profile_visibility: "public" }, error: null };
      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.isError).toBe(false);
      expect(result.current.prefs).toMatchObject({ ...STORED, profile_visibility: "public" });
      expect(db.upserts).toHaveLength(1);
    },
  );

  it.each([
    // postgrest-js returns an error body that is not a JSON object as the error itself.
    ["a bare number (a gateway's 502)", 502],
    ["a bare string (a gateway's Service Unavailable)", "Service Unavailable"],
    ["an object with a numeric code", { code: 500, message: "Internal Server Error" }],
  ])(
    "a save whose error is %s got no answer: it rejects with an object with a message, and if the read after it fails, it is the load error",
    async (_l, failure) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      db.write = { error: failure };
      db.read = { data: null, error: RAW };
      let error: unknown = null;
      await act(async () => {
        await result.current.update({ profile_visibility: "public" }).catch((e: unknown) => {
          error = e;
        });
      });
      // What the save failed with, never a TypeError from handling it.
      expect(error).toEqual(expect.objectContaining({ message: expect.any(String) }));
      expect(error).not.toBeInstanceOf(TypeError);
      expectOnlyWrite("u1", { profile_visibility: "public" });
      await settleAfterSave();
      // The write may have been stored: neither the value that was read nor the change is shown.
      expect(result.current.isError).toBe(true);
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.loaded).toBe(false);
      expect(result.current.isLoading).toBe(false);
      // Try again: what the database stored.
      db.read = { data: { user_id: "u1", ...STORED, profile_visibility: "public" }, error: null };
      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.isError).toBe(false);
      expect(result.current.prefs).toMatchObject({ ...STORED, profile_visibility: "public" });
    },
  );

  it.each(
    (
      [
        [502, null],
        [502, 0],
        [502, false],
        [502, ""],
        [300, null],
        [400, null],
        [403, 0],
        [429, null],
      ] as const
    ).flatMap(([status, body]) =>
      (["fails", "answers"] as const).map(
        (reRead) => [status, JSON.stringify(body), reRead, body] as const,
      ),
    ),
  )(
    "a save answered with status %s and %s as its error failed: it rejects with an object with a message, and the read after it %s",
    async (status, _l, reRead, body) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      // A gateway's body that postgrest-js hands back as a falsy error, with a status that is not
      // a success (a 3xx that fetch did not follow included).
      db.write = { error: body, status };
      const stored = { user_id: "u1", ...STORED, profile_visibility: "members" };
      db.read = reRead === "answers" ? { data: stored, error: null } : { data: null, error: RAW };
      let error: unknown = null;
      await act(async () => {
        error = await result.current
          .update({ profile_visibility: "public" })
          .catch((e: unknown) => e);
      });
      expect(error).toEqual(expect.objectContaining({ message: expect.any(String) }));
      expectOnlyWrite("u1", { profile_visibility: "public" });
      await settleAfterSave();
      // Answered: what the database stored. Failed: the write may have been stored, so neither
      // the value that was read nor the change is shown.
      expect(result.current.prefs).toEqual(reRead === "answers" ? stored : undefined);
      expect(result.current.loaded).toBe(reRead === "answers");
      expect(result.current.isError).toBe(reRead === "fails");
    },
  );

  it.each([200, 201, 204])(
    "a save answered with status %s and no error resolves",
    async (status) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      db.write = { error: null, status };
      await act(async () => {
        await result.current.update({ show_sports: false });
      });
      await settleAfterSave();
      expect(result.current.isError).toBe(false);
      expect(result.current.loaded).toBe(true);
    },
  );

  it.each([
    ["the connection failed", FETCH_FAILED],
    ["a gateway answered with its own error page", GATEWAY_PAGE],
  ])(
    "a save that got no answer (%s) puts back the value that was read until the read after it answers",
    async (_l, failure) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      db.write = { error: failure };
      const saved = await heldChange(() => result.current.update({ profile_visibility: "public" }));
      await waitFor(() => expect(result.current.prefs?.profile_visibility).toBe("public"));
      // Hold the read after the save, to see what the missing answer itself leaves.
      let answer = () => {};
      db.hold = new Promise<void>((r) => (answer = r));
      expect(await saved()).toBe(failure);
      await waitFor(() => expect(db.reads).toBe(2));
      await tick();
      // The settings stay on screen, with the changed column back to what was read.
      expect(result.current.saving).toBe(false);
      expect(result.current.loaded).toBe(true);
      expect(result.current.prefs).toMatchObject(STORED);
      await act(async () => answer());
      await tick();
      expect(result.current.prefs).toMatchObject(STORED);
      expect(result.current.isError).toBe(false);
    },
  );

  it("a saved change not read back yet stays unconfirmed through a second change that fails: if the read after that fails, it is the load error", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // Change A is saved (the database may store something else: the AI clamp, say); the read
    // after it has not answered yet.
    let answerA = () => {};
    db.hold = new Promise<void>((r) => (answerA = r));
    await act(async () => {
      await result.current.update({ ai_processing: true });
    });
    await waitFor(() => expect(db.reads).toBe(2));
    expect(result.current.prefs?.ai_processing).toBe(true);
    // Change B, before A is read back: refused, and the read after it fails.
    db.hold = null;
    db.write = { error: RAW };
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ ai_training_opt_in: true }).catch(() => {});
    });
    await settleAfterSave(3);
    await act(async () => answerA());
    await tick();
    // A was never read back: it is not shown as stored.
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(db.upserts).toEqual([
      { user_id: "u1", ai_processing: true },
      { user_id: "u1", ai_training_opt_in: true },
    ]);
  });

  it("the read after a save confirms it: a later failed refresh keeps the settings", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    await settleAfterSave();
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    // A later refresh fails (coming back to the tab, say).
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.refetch();
    });
    await tick();
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    expect(result.current.loaded).toBe(true);
  });

  it.each([
    ["saved", { error: null }],
    ["refused", { error: RAW }],
    ["sent but not answered", { error: FETCH_FAILED }],
  ])(
    "while a saved change could not be read back, a further change that is %s shows no settings and writes only itself",
    async (_l, write) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      // A saved change, and the read after it fails: the load error, with no settings.
      db.read = { data: null, error: RAW };
      await act(async () => {
        await result.current.update({ show_sports: false });
      });
      await settleAfterSave();
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.isError).toBe(true);
      const from = shown.length;
      // A further change, made while no settings are shown.
      db.write = write;
      const saved = await heldChange(() => result.current.update({ allow_invites: "nobody" }));
      await waitFor(() => expect(db.upserts).toHaveLength(2));
      await tick();
      expect(result.current.saving).toBe(true);
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.isError).toBe(true);
      expect(result.current.loaded).toBe(false);
      // Hold the read after it, to see what the write's answer itself leaves.
      let answer = () => {};
      db.hold = new Promise<void>((r) => (answer = r));
      await saved();
      await waitFor(() => expect(db.reads).toBe(3));
      await tick();
      expect(result.current.saving).toBe(false);
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.isError).toBe(true);
      expect(result.current.loaded).toBe(false);
      // The read after it fails too.
      await act(async () => answer());
      await tick();
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.isError).toBe(true);
      expect(result.current.loaded).toBe(false);
      expect(shown.length).toBeGreaterThan(from);
      expect(shown.slice(from).every((s) => s.prefs === undefined)).toBe(true);
      expect(db.upserts).toEqual([
        { user_id: "u1", show_sports: false },
        { user_id: "u1", allow_invites: "nobody" },
      ]);
    },
  );

  it("a failed save puts back the column it changed, and only that: a newer value for another column stays", async () => {
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: RAW };
    const saved = await heldChange(() => result.current.update({ allow_messages: "shared" }));
    await waitFor(() => expect(result.current.prefs?.allow_messages).toBe("shared"));
    // While the write is out, a newer value for another column reaches the cache (another device
    // turned show_sports off); the changed column still shows what was sent.
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    act(() => {
      qc.setQueryData<{ userId: string; prefs: PrivacyPreferences }>(
        ["privacy-preferences", "u1"],
        (current) => current && { ...current, prefs: { ...current.prefs, show_sports: false } },
      );
    });
    await tick();
    expect(result.current.prefs).toMatchObject({
      ...STORED,
      allow_messages: "shared",
      show_sports: false,
    });
    // Hold the read after the failed save, to see what the failure itself leaves.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    expect(await saved()).toBe(RAW);
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    // allow_messages is back to what was read; show_sports keeps the newer value.
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    await act(async () => answer());
    await tick();
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
  });

  it("a failed save does not put back a column that a newer read changed during the write", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: RAW };
    const saved = await heldChange(() => result.current.update({ allow_messages: "shared" }));
    await waitFor(() => expect(result.current.prefs?.allow_messages).toBe("shared"));
    // While the write is out, another device sets the same column, and a read shows it.
    db.read = { data: { user_id: "u1", ...STORED, allow_messages: "everyone" }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await tick();
    expect(result.current.prefs?.allow_messages).toBe("everyone");
    // Hold the read after the failed save, to see what the failure itself leaves.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    expect(await saved()).toBe(RAW);
    await waitFor(() => expect(db.reads).toBe(3));
    await tick();
    expect(result.current.prefs).toMatchObject({ ...STORED, allow_messages: "everyone" });
    await act(async () => answer());
    await tick();
    expect(result.current.prefs).toMatchObject({ ...STORED, allow_messages: "everyone" });
  });
});

describe("useMyPrivacy: a read started before the write landed", () => {
  it("a save made before the first read answers: a refresh started during the write does not stand in for the read after it", async () => {
    db.table = true;
    let answerFirst = () => {};
    db.hold = new Promise<void>((r) => (answerFirst = r));
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    const saved = await heldChange(() => result.current.update({ show_sports: false }));
    await waitFor(() => expect(db.upserts).toHaveLength(1));
    // A refresh starts while the write is out: it reads the row from before the change.
    let answerRefresh = () => {};
    db.hold = new Promise<void>((r) => (answerRefresh = r));
    act(() => {
      void result.current.refetch();
    });
    await waitFor(() => expect(db.reads).toBe(2));
    db.hold = null;
    expect(await saved()).toBeUndefined();
    expect(db.read.data).toMatchObject({ show_sports: false });
    await waitFor(() => expect(db.reads).toBe(3));
    await act(async () => {
      answerFirst();
      answerRefresh();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await tick();
    // Only the read made after the write is shown.
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    for (const s of shown) if (s.prefs) expect(s.prefs.show_sports).toBe(false);
  });

  it.each([
    ["fails", false],
    ["answers", true],
  ])(
    "a refresh that read before the write landed, with the screen left during the save, is not kept: coming back, the read %s",
    async (_l, answersOnReturn) => {
      db.table = true;
      const first = renderPrivacy();
      await waitFor(() => expect(first.result.current.loaded).toBe(true));
      const saved = await heldChange(() =>
        first.result.current.update({ allow_messages: "everyone" }),
      );
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      // A refresh starts while the write is out (coming back to the tab, say): it reads the row
      // from before the change and answers late.
      let answerRefresh = () => {};
      db.hold = new Promise<void>((r) => (answerRefresh = r));
      act(() => {
        void first.result.current.refetch();
      });
      await waitFor(() => expect(db.reads).toBe(2));
      // The member leaves the screen before the save answers.
      first.unmount();
      expect(await saved()).toBeUndefined();
      expect(db.read.data).toMatchObject({ allow_messages: "everyone" });
      db.hold = null;
      await act(async () => answerRefresh());
      await tick();
      // Back on the screen.
      if (!answersOnReturn) db.read = { data: null, error: RAW };
      const from = shown.length;
      const second = renderPrivacy(first.qc);
      await settleAfterSave(3);
      if (answersOnReturn) {
        expect(second.result.current.loaded).toBe(true);
        expect(second.result.current.prefs).toMatchObject({
          ...STORED,
          allow_messages: "everyone",
        });
      } else {
        // The change was saved but never read back: the load error, not the row from before it.
        expect(second.result.current.isError).toBe(true);
        expect(second.result.current.prefs).toBeUndefined();
        expect(second.result.current.loaded).toBe(false);
      }
      for (const s of shown.slice(from)) {
        if (s.prefs) expect(s.prefs.allow_messages).toBe("everyone");
      }
    },
  );
});

describe("useMyPrivacy: a read that answers during a save", () => {
  it.each([
    ["saved", { error: null }],
    ["sent but not answered (the connection failed)", { error: FETCH_FAILED }],
    ["sent but not answered (a gateway answered with its own page)", { error: GATEWAY_PAGE }],
  ])(
    "a change made before the first read answers is %s, and a read during the write shows the row from before it: if the read after the save fails, it is the load error; Try again shows what is stored",
    async (_l, write) => {
      let answerFirst = () => {};
      db.hold = new Promise<void>((r) => (answerFirst = r));
      const { result } = renderPrivacy();
      await waitFor(() => expect(db.reads).toBe(1));
      db.write = write;
      const answer = await heldChange(() => result.current.update({ show_sports: false }));
      await tick();
      expect(result.current.prefs).toBeUndefined();
      // While the write is out, a read (Try again, say) answers with the row from before the change.
      db.hold = null;
      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.prefs).toMatchObject(STORED);
      // The write answers; the read after it fails.
      db.read = { data: null, error: RAW };
      expect(await answer()).toBe(write.error ?? undefined);
      expectOnlyWrite("u1", { show_sports: false });
      await settleAfterSave(3);
      // The first read, cancelled when the change was made, answers late and is not used.
      await act(async () => answerFirst());
      await tick();
      // The row from before the change is not shown as stored: the change may be there.
      expect(result.current.isError).toBe(true);
      expect(result.current.prefs).toBeUndefined();
      expect(result.current.loaded).toBe(false);
      expect(result.current.isLoading).toBe(false);
      // Try again: the change had been stored.
      db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.isError).toBe(false);
      expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
      expect(db.upserts).toHaveLength(1);
    },
  );

  it("a change made before the first read answers is refused, and a read during the write shows the row from before it: if the read after the save fails, that row stays", async () => {
    let answerFirst = () => {};
    db.hold = new Promise<void>((r) => (answerFirst = r));
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    db.write = { error: RAW };
    const answer = await heldChange(() => result.current.update({ show_sports: false }));
    db.hold = null;
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.read = { data: null, error: RAW };
    expect(await answer()).toBe(RAW);
    await settleAfterSave(3);
    await act(async () => answerFirst());
    await tick();
    // The database refused the change (42501): nothing new was stored, so the row read stays.
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
  });

  it("in the load error after a saved change, a further change is saved while Try again answers with the row from before it: if the read after the save fails, it is the load error", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // A saved change, and the read after it fails: the load error, with no settings.
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    await settleAfterSave();
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    // A further change; its write is held.
    const saved = await heldChange(() => result.current.update({ allow_invites: "nobody" }));
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    await tick();
    expect(result.current.saving).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    // Try again while the write is out: the row has the first change, not the further one.
    db.read = { data: { user_id: "u1", ...STORED, show_sports: false }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toMatchObject({ ...STORED, show_sports: false });
    // The further change is saved; the read after it is held, then fails.
    db.read = { data: null, error: RAW };
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    expect(await saved()).toBeUndefined();
    await waitFor(() => expect(db.reads).toBe(4));
    await tick();
    const from = shown.length;
    await act(async () => answer());
    await tick();
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
    expect(shown.length).toBeGreaterThan(from);
    expect(shown.slice(from).every((s) => s.prefs === undefined)).toBe(true);
    // Try again: what the database stored.
    db.hold = null;
    db.read = {
      data: { user_id: "u1", ...STORED, show_sports: false, allow_invites: "nobody" },
      error: null,
    };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toMatchObject({
      ...STORED,
      show_sports: false,
      allow_invites: "nobody",
    });
    expect(db.upserts).toEqual([
      { user_id: "u1", show_sports: false },
      { user_id: "u1", allow_invites: "nobody" },
    ]);
  });

  it("in the load error after a saved change, a further saved change does not end it, with Try again failing during the write: no settings at any point", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    await settleAfterSave();
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    const from = shown.length;
    // A further change; its write is held, and Try again fails meanwhile.
    const saved = await heldChange(() => result.current.update({ allow_invites: "nobody" }));
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    await act(async () => {
      await result.current.refetch();
    });
    await tick();
    expect(db.reads).toBe(3);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    // The further change is saved. Hold the read after it, to see what the save itself leaves.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    expect(await saved()).toBeUndefined();
    await waitFor(() => expect(db.reads).toBe(4));
    await tick();
    expect(result.current.saving).toBe(false);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    expect(result.current.loaded).toBe(false);
    // The read after it fails too.
    await act(async () => answer());
    await tick();
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(true);
    expect(shown.length).toBeGreaterThan(from);
    expect(shown.slice(from).every((s) => s.prefs === undefined)).toBe(true);
  });

  it("a change made before the first read answers gets no answer, after Try again during the write answered and a later refresh failed: if the read after it fails, it is the load error", async () => {
    let answerFirst = () => {};
    db.hold = new Promise<void>((r) => (answerFirst = r));
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    db.write = { error: FETCH_FAILED };
    const answer = await heldChange(() => result.current.update({ show_sports: false }));
    // During the write, Try again answers with the row from before the change ...
    db.hold = null;
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.prefs).toMatchObject(STORED));
    // ... and a later refresh fails: that row stays, with the error.
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.loaded).toBe(true);
    // The write gets no answer, and the read after it fails.
    expect(await answer()).toBe(FETCH_FAILED);
    await settleAfterSave(4);
    await act(async () => answerFirst());
    await tick();
    // The change may have been stored: the row from before it is not shown as stored.
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.loaded).toBe(false);
  });
});

describe("useMyPrivacy: an account switch", () => {
  it("never shows the previous account's settings; a change before the new read answers writes only itself", async () => {
    const { result, rerender } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(STORED);
    // u2 signs in (a guardian switching into a managed child, say); u2's read has not answered yet.
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    db.signedIn = "u2";
    db.auth = { data: { user: { id: "u2" } }, error: null };
    db.read = { data: { user_id: "u2", ...OTHER }, error: null };
    rerender();
    expect(result.current.prefs).toBeUndefined();
    await waitFor(() => expect(db.reads).toBe(2));
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(false);
    // A change now is u2's own: only that column, for u2, and no settings shown for it.
    await act(async () => {
      await result.current.update({ show_sports: false });
    });
    expectOnlyWrite("u2", { show_sports: false });
    expect(result.current.prefs).toBeUndefined();
    await act(async () => {
      answer();
    });
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(OTHER);
    const asU2 = shown.filter((s) => s.as === "u2").map((s) => s.prefs);
    expect(asU2.length).toBeGreaterThan(0);
    for (const prefs of asU2) {
      if (prefs) expect(prefs).toMatchObject(OTHER);
    }
  });

  it("a change made offline is refused, not written for the account that signed in before the network came back", async () => {
    db.table = true;
    const { result, rerender } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // u1 changes a setting with no network: the save waits for it.
    onlineManager.setOnline(false);
    let save: Promise<unknown> = Promise.resolve();
    act(() => {
      save = result.current.update({ allow_messages: "everyone" }).catch((e: unknown) => e);
    });
    await tick();
    expect(db.upserts).toEqual([]);
    // u2 signs in on the same screen before the network is back.
    db.signedIn = "u2";
    db.auth = { data: { user: { id: "u2" } }, error: null };
    db.read = { data: { user_id: "u2", ...OTHER }, error: null };
    const u2From = shown.length;
    rerender();
    await tick();
    await act(async () => {
      onlineManager.setOnline(true);
    });
    let error: unknown = null;
    await act(async () => {
      error = await save;
    });
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    await tick();
    // The change was made on u1's screen: it is refused and writes nothing, and u2's row and
    // screen keep u2's own settings.
    expect((error as Error | null)?.message).toBe(NOT_LOADED);
    expect(db.upserts).toEqual([]);
    expect(db.read.data).toEqual({ user_id: "u2", ...OTHER });
    expect(result.current.prefs).toMatchObject(OTHER);
    expect(shown.length).toBeGreaterThan(u2From);
    for (const s of shown.slice(u2From)) {
      expect(s.as).toBe("u2");
      if (s.prefs) expect(s.prefs).toMatchObject(OTHER);
    }
  });

  it("refuses a change, writing nothing, while the client's session is another account's", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    db.auth = { data: { user: { id: "u2" } }, error: null };
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ allow_messages: "everyone" }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe(NOT_LOADED);
    expect(db.upserts).toEqual([]);
    expect(result.current.prefs).toMatchObject(STORED);
  });

  it.each([
    ["another account's", { id: "u2" }, NOT_LOADED],
    ["signed out", null, "Sign in to change privacy settings"],
  ])(
    "a change refused before it is sent, while the client's session is %s, is not taken as possibly stored: when the read after it fails too, the settings read stay",
    async (_l, sessionUser, refusal) => {
      const { result } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      db.auth = { data: { user: sessionUser }, error: null };
      let error: unknown = null;
      await act(async () => {
        error = await result.current.update({ show_sports: false }).catch((e: unknown) => e);
      });
      expect((error as Error).message).toBe(refusal);
      expect(db.upserts).toEqual([]);
      // The read after it fails the same session check, before reading anything.
      await waitFor(() => expect(result.current.isError).toBe(true));
      await tick();
      expect(db.reads).toBe(1);
      expect(result.current.prefs).toMatchObject(STORED);
      expect(result.current.loaded).toBe(true);
    },
  );

  it("shows no settings, and refuses a change, while the client's session is another account's", async () => {
    // The app has u2 signed in while the client's session still answers as u1.
    db.signedIn = "u2";
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    await tick();
    expect(result.current.prefs).toBeUndefined();
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ allow_messages: "everyone" }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe(NOT_LOADED);
    expect(db.upserts).toEqual([]);
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
  });

  it("does not show, or save onto, another account's answer cached for the signed-in account", async () => {
    // The app has u2 signed in while the client's session still answers as u1, and u1's
    // settings sit in the cache where u2's would be.
    db.signedIn = "u2";
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    await act(async () => {
      qc.setQueryData(["privacy-preferences", "u2"], { userId: "u1", prefs: STORED });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.prefs).toBeUndefined();
    // A change as u2 is refused: the client's session is u1's. The change's account lookup has
    // not answered yet, so the moment before the refusal renders too.
    let lookedUp = () => {};
    db.authHold = new Promise<void>((r) => (lookedUp = r));
    let save: Promise<unknown> = Promise.resolve();
    act(() => {
      save = result.current.update({ allow_messages: "everyone" }).catch((e: unknown) => e);
    });
    const beforeChange = shown.length;
    await tick();
    expect(result.current.saving).toBe(true);
    expect(shown.length).toBeGreaterThan(beforeChange);
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
    // u1's answer under u2's key is left as it was: the change was not merged into it.
    expect(qc.getQueryData(["privacy-preferences", "u2"])).toEqual({
      userId: "u1",
      prefs: STORED,
    });
    let error: unknown = null;
    await act(async () => {
      lookedUp();
      error = await save;
    });
    expect((error as Error | null)?.message).toBe(NOT_LOADED);
    expect(db.upserts).toEqual([]);
    await tick();
    expect(shown.every((s) => s.prefs === undefined)).toBe(true);
  });

  it("is the load error, with Try again, never an endless wait, while the client's session is another account's", async () => {
    db.signedIn = "u2";
    db.read = { data: { user_id: "u2", ...OTHER }, error: null };
    const { result, qc } = renderPrivacy();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.prefs).toBeUndefined();
    // Nothing is read for an account the read was not made for.
    expect(db.reads).toBe(0);
    const state = qc.getQueryState(["privacy-preferences", "u2"]);
    expect(state?.fetchStatus).toBe("idle");
    expect((state?.error as Error).message).toBe(NOT_LOADED);
    // Try again once the session is u2's: u2's own settings.
    db.auth = { data: { user: { id: "u2" } }, error: null };
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.prefs).toBeDefined());
    expect(result.current.prefs).toMatchObject(OTHER);
    expect(result.current.isError).toBe(false);
    for (const s of shown) if (s.prefs) expect(s.prefs).toMatchObject(OTHER);
  });

  it("reads nothing, shows no settings and writes nothing while the signed-in account is not known", async () => {
    db.signedIn = null;
    const { result } = renderPrivacy();
    await tick();
    expect(db.reads).toBe(0);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.isError).toBe(false);
    let error: unknown = null;
    await act(async () => {
      await result.current.update({ show_sports: false }).catch((e) => {
        error = e;
      });
    });
    expect((error as Error).message).toBe("Sign in to change privacy settings");
    expect(db.upserts).toEqual([]);
    await tick();
    expect(db.reads).toBe(0);
  });

  it.each([
    ["signs out", null],
    ["switches to u2", "u2"],
  ])(
    "u1 %s and comes back during u1's save: every commit back as u1 says saving until it answers, and none as u2 does",
    async (_l, middle) => {
      const { result, rerender } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      const answer = await heldChange(() => result.current.update({ show_sports: false }));
      expect(result.current.saving).toBe(true);
      signIn(middle);
      let from = committed.length;
      rerender();
      await waitFor(() => expect(db.reads).toBe(middle ? 2 : 1));
      await tick();
      if (middle) expectCommits(from, middle, false);
      signIn("u1");
      from = committed.length;
      rerender();
      await waitFor(() => expect(db.reads).toBe(middle ? 3 : 2));
      await tick();
      // The first commit back already counts u1's save: the controls are never enabled meanwhile.
      expectCommits(from, "u1", true);
      expect(await answer()).toBeUndefined();
      await settleAfterSave(middle ? 4 : 3);
      expect(result.current.saving).toBe(false);
      expectOnlyWrite("u1", { show_sports: false });
    },
  );

  it.each([
    ["u1", "u2"],
    ["u2", "u1"],
  ])(
    "while %s's save is out, %s signs in: no commit of theirs says saving, before or after that save answers",
    async (first, second) => {
      signIn(first);
      const { result, rerender } = renderPrivacy();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      const answerFirst = await heldChange(() => result.current.update({ show_sports: false }));
      expect(result.current.saving).toBe(true);
      signIn(second);
      const from = committed.length;
      rerender();
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.prefs).toMatchObject(second === "u1" ? STORED : OTHER);
      await answerFirst();
      await tick();
      expectCommits(from, second, false);
      expect(db.upserts).toEqual([{ user_id: first, show_sports: false }]);
    },
  );
});

describe("useMyPrivacy: a save that answers after an account switch", () => {
  it.each([
    // A saved change is marked unconfirmed until u1's settings are read again.
    ["succeeds", { error: null }, { ...STORED, show_sports: false }, { unconfirmed: true }],
    ["fails", { error: RAW }, STORED, {}],
  ])(
    "lands on the account it was made for when it %s; the new account keeps its own settings",
    async (_l, write, u1After, u1Mark) => {
      const { result, rerender, qc } = renderPrivacy();
      await waitFor(() => expect(result.current.prefs).toBeDefined());
      expect(result.current.prefs).toMatchObject(STORED);
      // u1's change is sent; its answer has not come back yet.
      db.write = write;
      const answer = await heldChange(() => result.current.update({ show_sports: false }));
      expect(db.upserts[0]).toEqual({ user_id: "u1", show_sports: false });
      // u2 signs in, and u2's read answers before u1's save does.
      signIn("u2");
      rerender();
      await waitFor(() => expect(result.current.prefs).toBeDefined());
      expect(result.current.prefs).toMatchObject(OTHER);
      const u2Shown = shown.length - 1;
      // Any re-read after this fails, so u2's settings are whatever the save leaves for u2.
      db.read = { data: null, error: RAW };
      await answer();
      await tick();
      // u1's re-read waits until u1's settings are shown again; u2 is not read again.
      expect(db.reads).toBe(2);
      expect(result.current.prefs).toMatchObject(OTHER);
      for (const s of shown.slice(u2Shown)) {
        expect(s.as).toBe("u2");
        expect(s.prefs).toMatchObject(OTHER);
      }
      // u1's settings: the change shown, or put back after a failure, and due to be read again.
      expect(qc.getQueryData(["privacy-preferences", "u1"])).toEqual({
        userId: "u1",
        prefs: { ...DEFAULT_PRIVACY, user_id: "u1", ...u1After },
        ...u1Mark,
      });
      expect(qc.getQueryState(["privacy-preferences", "u1"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["privacy-preferences", "u2"])?.isInvalidated).toBe(false);
      // A later change as u2 writes only itself, for u2.
      db.write = { error: null };
      await act(async () => {
        await result.current.update({ allow_invites: "nobody" });
      });
      expect(db.upserts).toHaveLength(2);
      expect(db.upserts[1]).toEqual({ user_id: "u2", allow_invites: "nobody" });
    },
  );
});

/**
 * `unconfirmed`: the settings shown may not be what the database holds, because a save may have changed it since
 * they were read. A member who is told "your profile is hidden" from such settings, and then asked whether to stay
 * hidden, is answered by a save, not by the settings (src/components/profile/SeenAsNotice.tsx).
 */
describe("useMyPrivacy: whether the settings shown are known to be what is stored", () => {
  /** Holds the reads that begin from now; the function returned lets them answer. */
  const holdReads = () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    return () => act(async () => answer());
  };

  it("settings as they were read are not in doubt, nor is there doubt before they are read", async () => {
    const answer = holdReads();
    const { result } = renderPrivacy();
    await waitFor(() => expect(db.reads).toBe(1));
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.unconfirmed).toBe(false);
    await answer();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.unconfirmed).toBe(false);
  });

  it.each([
    ["a save that got no answer", { error: FETCH_FAILED }],
    ["a save answered by a gateway's own page", { error: GATEWAY_PAGE }],
    ["a save that was stored", { error: null }],
  ])("%s leaves them in doubt until the read after it answers", async (_what, write) => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = write;
    const answer = holdReads();
    await act(async () => {
      await result.current.update({ profile_visibility: "members" }).catch(() => {});
    });
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    expect(result.current.saving).toBe(false);
    expect(result.current.loaded).toBe(true);
    expect(result.current.unconfirmed).toBe(true);
    await answer();
    await waitFor(() => expect(result.current.unconfirmed).toBe(false));
    expect(result.current.loaded).toBe(true);
    expect(result.current.prefs).toMatchObject(STORED);
  });

  it("a save the database refused changed nothing: they are not in doubt", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: RAW };
    const answer = holdReads();
    await act(async () => {
      await result.current.update({ profile_visibility: "members" }).catch(() => {});
    });
    await waitFor(() => expect(db.reads).toBe(2));
    await tick();
    expect(result.current.prefs).toMatchObject(STORED);
    expect(result.current.unconfirmed).toBe(false);
    await answer();
    await tick();
    expect(result.current.unconfirmed).toBe(false);
  });

  it("when the read after the save fails there are no settings, and so none in doubt", async () => {
    const { result } = renderPrivacy();
    await waitFor(() => expect(result.current.loaded).toBe(true));
    db.write = { error: FETCH_FAILED };
    db.read = { data: null, error: RAW };
    await act(async () => {
      await result.current.update({ profile_visibility: "members" }).catch(() => {});
    });
    await settleAfterSave();
    expect(result.current.isError).toBe(true);
    expect(result.current.prefs).toBeUndefined();
    expect(result.current.unconfirmed).toBe(false);
  });
});
