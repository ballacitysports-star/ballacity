import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reads behind the /admin/moderation lists. A failed lookup of the names and evidence a report card shows (the
 * reporter and reported account, the message, the game, the reel) fails the queue with fixed words, instead of reading
 * as "Unknown", "(attachment only)" or a reel that is not hidden. A failed actor-name lookup fails the audit log
 * instead of showing every actor as "Unknown admin". The failure is kept for error-report-middleware (errorInsteadOf).
 * A failed posts read is still shown on its card (postReadFailed), and an empty queue or log still answers []. These run
 * the server functions against the in-memory database in moderation-restore-test-db.ts.
 */

vi.mock(
  "@tanstack/react-start",
  async () => (await import("@/lib/moderation-restore-test-db")).reactStart,
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/moderation.server", () => ({ assertModerator: async () => undefined }));
vi.mock("@/lib/audit-log.server", async () => ({
  logAdminAction: (await import("@/lib/moderation-restore-test-db")).h.audit,
}));
vi.mock("@/integrations/supabase/client.server", async () => ({
  supabaseAdmin: (await import("@/lib/moderation-restore-test-db")).supabaseAdmin,
}));

import { listModerationAudit, listReports } from "@/lib/moderation.functions";
import { failureBehind } from "@/lib/error-report";
import { T_MINE, author, h, report, resetDb, type Row } from "@/lib/moderation-restore-test-db";

/** What the harness answers for a failed read: the database's own text, which must never reach the browser. */
const FAILURE = { message: "read failed" };

/** The call rejects with exactly `words`, none of the database's text, and keeps the failure for the error report. */
async function expectReadError(run: Promise<unknown>, words: string) {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(words);
  expect((err as Error).message).not.toContain(FAILURE.message);
  expect(failureBehind(err)).toEqual(FAILURE);
}

const queue = () => listReports({ data: { status: "all", subjectType: "all" } });

beforeEach(() => {
  resetDb();
  h.db.profiles = [author(), author({ id: "reporter", display_name: "Reporter Rae" })];
});
afterEach(() => vi.useRealTimers());

describe("listReports", () => {
  const WORDS = "Couldn't load the reports.";

  it.each<[string, Row, Record<string, Row[]>]>([
    ["profiles", report(), {}],
    [
      "messages",
      report({ subject_type: "message", message_id: "m-1" }),
      { messages: [{ id: "m-1", body: "hey", deleted_at: null, conversation_id: "c-1" }] },
    ],
    [
      "hosted_games",
      report({ subject_type: "game", game_id: "g-1" }),
      { hosted_games: [{ id: "g-1", title: "Pickup", hidden_at: null }] },
    ],
    [
      "highlight_reels",
      report({ subject_type: "reel", reel_id: "r-1" }),
      { highlight_reels: [{ id: "r-1", title: "Clip", hidden_at: T_MINE, user_id: "author" }] },
    ],
  ])("rejects when %s can't be read, instead of a card with a stand-in", async (table, r, rows) => {
    h.db.user_reports = [r];
    Object.assign(h.db, rows);
    h.failRead = (t) => t === table;
    await expectReadError(queue(), WORDS);
  });

  it("shows the names and evidence it read, as before", async () => {
    h.db.user_reports = [report({ subject_type: "message", message_id: "m-1" })];
    h.db.messages = [{ id: "m-1", body: "hey", deleted_at: null, conversation_id: "c-1" }];
    const [card] = (await queue()).reports;
    expect(card.reporter).toEqual({ id: "reporter", name: "Reporter Rae" });
    expect(card.reported).toMatchObject({ id: "author", name: "Coach Al" });
    expect(card.messageBody).toBe("hey");
  });

  it("still says on the card that a post could not be read, rather than failing the queue", async () => {
    h.db.user_reports = [report({ subject_type: "post", post_id: "post-1" })];
    h.failRead = (t) => t === "posts";
    const [card] = (await queue()).reports;
    expect(card).toMatchObject({ postId: "post-1", post: null, postReadFailed: true });
  });

  it("answers an empty queue as [] without any lookup", async () => {
    await expect(queue()).resolves.toEqual({ reports: [], counts: {} });
    expect(h.reads.map((r) => r.table)).toEqual(["user_reports"]);
  });
});

describe("listModerationAudit", () => {
  const WORDS = "Couldn't load the audit log.";
  const logged = (id: string, actorId: string | null): Row => ({
    id,
    actor_id: actorId,
    action: "user.warn",
    target_type: "user",
    target_id: "author",
    reason: null,
    after: { summary: "Warning issued" },
    created_at: T_MINE,
  });

  beforeEach(() => {
    h.db.profiles = [{ id: "mod-1", display_name: "Mod Mia" }];
  });

  it("rejects when the actors' names can't be read, instead of showing them as Unknown admin", async () => {
    h.db.admin_audit_log = [logged("a1", "mod-1")];
    h.failRead = (t) => t === "profiles";
    await expectReadError(listModerationAudit({}), WORDS);
  });

  it("names each actor it read; a removed account and the system read as before", async () => {
    h.db.admin_audit_log = [logged("a1", "mod-1"), logged("a2", "gone"), logged("a3", null)];
    const { entries } = await listModerationAudit({});
    expect(entries.map((e) => e.actorName)).toEqual(["Mod Mia", "Unknown admin", "System"]);
    expect(entries[0].summary).toBe("Warning issued");
  });

  it("answers an empty log as [] without a name lookup", async () => {
    await expect(listModerationAudit({})).resolves.toEqual({ entries: [] });
    expect(h.reads.map((r) => r.table)).toEqual(["admin_audit_log"]);
  });

  it("still rejects when the log itself can't be read", async () => {
    h.failRead = (t) => t === "admin_audit_log";
    await expect(listModerationAudit({})).rejects.toBeInstanceOf(Error);
  });
});
