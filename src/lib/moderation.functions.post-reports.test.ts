import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Post reports in the moderation queue (20261205100000): a moderator sees the reported post as it is now, whether its
 * text changed after the report, and its context. Remove content hides a post that is not hidden yet; Suspend and Ban
 * restrict an author nobody restricted, and never overwrite or lower a restriction that is there. Restore undoes only
 * this report's own actions (owner decisions 2026-11-28 a and b, moderation-restore.ts): a hide or suspension it wrote
 * that the row still holds, as its audit entries record it, while no other report keeps it. One that only a report's
 * notes and reviewed_at tie to it (acted on before actions recorded what they wrote) is kept for a superadmin (owner
 * decision 2026-11-29). When another report keeps this report's own action, Restore is refused and changes nothing, so
 * it can undo it later. A failed read changes nothing. Every other report type runs the same rule
 * (moderation.functions.restore.test.ts). user_reports.post_id is read only where it exists, so the queue keeps working
 * before the migration is applied and after its rollback.
 */

vi.mock(
  "@tanstack/react-start",
  async () => (await import("@/lib/moderation-restore-test-db")).reactStart,
);
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/moderation.server", async () => ({
  assertModerator: (await import("@/lib/moderation-post-reports-test-mock")).h.assertModerator,
}));
vi.mock("@/lib/audit-log.server", async () => ({
  logAdminAction: (await import("@/lib/moderation-post-reports-test-mock")).h.audit,
}));
vi.mock("@/integrations/supabase/client.server", async () => ({
  supabaseAdmin: (await import("@/lib/moderation-post-reports-test-mock")).supabaseAdmin,
}));

import { createHash } from "crypto";
import { h, type Result } from "@/lib/moderation-post-reports-test-mock";
import {
  applyModerationAction,
  isMissingPostIdColumn,
  listReports,
} from "@/lib/moderation.functions";
import { postBodyMd5, postEditedSinceReport } from "@/lib/post-fingerprint.server";
import {
  ACTION_NOT_RESOLVED,
  RESTORE_CHECK_FAILED,
  RESTORE_KEEPS,
  RESTORE_KEEPS_STATE,
  RESTORE_KEEPS_WARNING,
  RESTORE_LEFT_AS_IS,
  RESTORE_LEFT_REPORT,
  RESTORE_READ_FAILED,
  RESTORE_REFUSED_PREFIX,
  RESTORE_REPORT_CHANGED,
  RESTORE_REPORT_UPDATE_FAILED,
  keptAccount,
  keptOlderAccount,
  keptSentence,
  keptState,
  keptWarning,
  restoreRefusal,
} from "@/lib/moderation-restore";

/** Why Restore keeps the post hidden, and the author's suspension or ban (moderation-restore.ts). */
const HIDDEN = RESTORE_KEEPS.post;
const ACCOUNT = RESTORE_KEEPS.account;
/** The sentences the summary and the card use for what Restore keeps. */
const keptPostSentence = (why: string) => keptSentence({ target: "post", state: "hidden", why });
const keptAccountSentence = (state: string, why: string) => keptSentence(keptAccount(state, why));
const keptStateSentence = (state: string, why: string) => keptSentence(keptState(state, why));
const keptWarningSentence = (why: string) => keptSentence(keptWarning(why));
/** What the card says while another report keeps this report's own hide: Restore would change nothing. */
const REFUSED_ON_CARD =
  "Restore changes nothing while another report about this post was acted on (report 22222222): this report's own hide stays, and so does the report. Dismiss that report first if its action no longer applies.";

const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

const MISSING_POST_ID = {
  code: "42703",
  message: "column user_reports.post_id does not exist",
};

/** An earlier moment: a superadmin's hide or suspension, or another report's action, before this report's. */
const T_EARLIER = "2026-11-27T09:00:00.789+00:00";
/** This report's action: the value it wrote and its reviewed_at as PostgREST returns them, from one `now`. */
const T_MINE = "2026-11-27T11:00:00.123+00:00";
/** A later moment: a superadmin's or another moderator's hide, or a later change to this report. */
const T_LATER = "2026-11-27T12:30:00.456+00:00";

const MINE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

const report = (over: Record<string, unknown> = {}) => ({
  id: MINE_ID,
  subject_type: "post",
  reason: "harassment",
  details: "nasty",
  status: "new",
  created_at: "2026-11-27T10:00:00Z",
  reviewed_at: null,
  resolution_notes: null,
  reporter_id: "reporter",
  reported_id: "author",
  game_id: null,
  conversation_id: null,
  message_id: null,
  reel_id: null,
  post_id: "post-1",
  post_body_md5: md5("Tryouts Sunday"),
  ...over,
});

/** An admin_audit_log row of a report's action, as Restore and the card read it back. */
const auditRow = (
  reportId: string,
  action: string,
  after: Record<string, unknown> = {},
  createdAt = T_MINE,
) => ({
  action,
  before: { reportId, reportReason: "harassment" },
  after: { summary: "x", reportedUserId: "author", ...after },
  created_at: createdAt,
});

/** This report's own Remove content on the post, as its audit entry records the hide it wrote. */
const ownHide = (reportId = MINE_ID, at = T_MINE) =>
  auditRow(reportId, "content.remove", { summary: "Post hidden", hiddenAt: at }, at);

/** A paged list read's last two steps (moderation.functions.ts readAllRows): id order, one page of rows. */
const PAGE = [
  ["order", "id", { ascending: true }],
  ["limit", 1000],
];
const COUNT = { count: "exact" };

/** The audit entry a Suspend or Ban writes on an account nobody had restricted (fresh). */
const freshRestrict = (reportId: string, at: string, action = "user.ban") =>
  auditRow(
    reportId,
    action,
    {
      suspendedAt: at,
      moderationState: action === "user.ban" ? "banned" : "suspended",
      fresh: true,
      actedAt: at,
    },
    at,
  );

const selectsOf = (table: string) =>
  h.calls
    .filter((c) => c.table === table)
    .flatMap((c) => c.ops.filter((o) => o[0] === "select").map((o) => String(o[1])));
const updatesOf = (table: string) =>
  h.calls
    .filter((c) => c.table === table)
    .flatMap((c) => {
      const update = c.ops.find((o) => o[0] === "update");
      const eq = c.ops.find((o) => o[0] === "eq");
      return update ? [{ set: update[1], where: eq?.slice(1) }] : [];
    });

const visiblePost = (hidden_at: string | null) => ({
  id: "post-1",
  body: "Tryouts Sunday",
  posted_as: "person",
  team_id: null,
  org_id: null,
  audience: "public",
  hidden_at,
  deleted_at: null,
  moderation_status: "approved",
});

beforeEach(() => {
  h.calls = [];
  h.answers = {};
  h.assertModerator.mockClear();
  h.audit.mockClear();
});

describe("listReports with post reports", () => {
  it("reads post_id and shows the reported post with its context", async () => {
    h.answers.user_reports = [{ data: [report()], error: null }];
    h.answers.profiles = [
      {
        data: [
          { id: "reporter", display_name: "Rae", moderation_state: "active", suspended_at: null },
          {
            id: "author",
            display_name: "Coach Al",
            moderation_state: "active",
            suspended_at: null,
          },
        ],
        error: null,
      },
    ];
    h.answers.posts = [
      { data: [{ ...visiblePost(null), posted_as: "team", team_id: "harbor-fc" }], error: null },
    ];

    const out = await listReports({ data: { status: "all", subjectType: "post" } });

    expect(h.assertModerator).toHaveBeenCalledTimes(1);
    expect(selectsOf("user_reports")[0]).toMatch(/, post_id, post_body_md5$/);
    const filter = h.calls[0].ops.find((o) => o[0] === "eq");
    expect(filter).toEqual(["eq", "subject_type", "post"]);
    expect(h.calls.find((c) => c.table === "posts")?.ops.find((o) => o[0] === "in")).toEqual([
      "in",
      "id",
      ["post-1"],
    ]);
    expect(out.reports[0]).toMatchObject({
      subjectType: "post",
      reported: { id: "author", name: "Coach Al" },
      postId: "post-1",
      post: {
        id: "post-1",
        body: "Tryouts Sunday",
        postedAs: "team",
        teamId: "harbor-fc",
        orgId: null,
        audience: "public",
        hidden: false,
        deleted: false,
        moderationStatus: "approved",
        editedSinceReport: false,
      },
      restoreKeeps: [],
    });
  });

  it("says when the post's text changed after the report", async () => {
    h.answers.user_reports = [
      { data: [report({ post_body_md5: md5("ABUSIVE TEXT") })], error: null },
    ];
    h.answers.posts = [
      {
        data: [{ ...visiblePost(null), body: "Have a nice day", moderation_status: "pending" }],
        error: null,
      },
    ];
    const out = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(out.reports[0].post).toMatchObject({ body: "Have a nice day", editedSinceReport: true });
  });

  /** This report, after its own Remove content: its notes, and reviewed_at = the hide's `now`. */
  const mine = (over: Record<string, unknown> = {}) =>
    report({
      status: "resolved",
      resolution_notes: "Post hidden — abuse",
      reviewed_at: T_MINE,
      ...over,
    });

  it("tells a moderator before Restore that another report keeps this report's own hide", async () => {
    const r = mine();
    h.answers.user_reports = [
      { data: [r], error: null },
      // every report about the post that is not dismissed, read whatever the queue's filter
      {
        data: [
          { id: r.id, post_id: "post-1", status: "resolved", resolution_notes: r.resolution_notes },
          { id: OTHER_ID, post_id: "post-1", status: "resolved", resolution_notes: "duplicate" },
        ],
        error: null,
      },
    ];
    h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
    h.answers.admin_audit_log = [{ data: [ownHide()], error: null }];
    const out = await listReports({ data: { status: "new", subjectType: "post" } });
    const others = h.calls.filter((c) => c.table === "user_reports")[1];
    // every row, page by page, each page counted (readAllRows)
    expect(others.ops).toEqual([
      ["select", "id, post_id, status, resolution_notes", COUNT],
      ["in", "post_id", ["post-1"]],
      ["neq", "status", "dismissed"],
      ...PAGE,
    ]);
    const audit = h.calls.find((c) => c.table === "admin_audit_log");
    expect(audit?.ops).toEqual([
      ["select", "id, action, before, after, created_at, target_id", COUNT],
      ["eq", "action", "content.remove"],
      ["eq", "target_type", "post"],
      ["in", "target_id", ["post-1"]],
      ...PAGE,
    ]);
    expect(out.reports[0].restoreKeeps).toEqual([REFUSED_ON_CARD]);
  });

  it("counts another report that is open only when it chose Remove content", async () => {
    const r = mine();
    const card = async (other: Record<string, unknown>, audit: unknown[] = []) => {
      h.calls = [];
      h.answers.user_reports = [
        { data: [r], error: null },
        { data: [{ id: OTHER_ID, post_id: "post-1", ...other }], error: null },
      ];
      h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
      h.answers.admin_audit_log = [{ data: [ownHide(), ...audit], error: null }];
      return (await listReports({ data: { status: "all", subjectType: "post" } })).reports[0]
        .restoreKeeps;
    };
    // a weak open report, or one under investigation without an action, keeps nothing
    expect(await card({ status: "new", resolution_notes: null })).toEqual([]);
    expect(await card({ status: "investigating", resolution_notes: "looking" })).toEqual([]);
    // an escalated report whose Remove content found the post already hidden still keeps it
    expect(
      await card({ status: "escalated", resolution_notes: "Post already hidden — x" }),
    ).toEqual([REFUSED_ON_CARD]);
    // so does one whose notes were replaced, by its audit entry
    expect(
      await card({ status: "escalated", resolution_notes: "senior review" }, [
        auditRow(OTHER_ID, "content.remove"),
      ]),
    ).toEqual([REFUSED_ON_CARD]);
  });

  it("counts only the reports about the same post", async () => {
    const r = mine();
    h.answers.user_reports = [
      { data: [r, report({ id: OTHER_ID, post_id: "post-2" })], error: null },
      {
        data: [
          { id: OTHER_ID, post_id: "post-2", status: "resolved", resolution_notes: "Post hidden" },
        ],
        error: null,
      },
    ];
    h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
    h.answers.admin_audit_log = [
      { data: [ownHide(), auditRow(OTHER_ID, "content.remove")], error: null },
    ];
    const out = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(out.reports[0].post).toMatchObject({ id: "post-1" });
    expect(out.reports[0].restoreKeeps).toEqual([]);
  });

  it("knows this report's own hide from its audit entry after a second action on the report", async () => {
    // Remove content at T_MINE, then Warn at T_LATER: the notes and reviewed_at no longer show the hide
    const r = mine({ resolution_notes: "Warning issued — abuse", reviewed_at: T_LATER });
    h.answers.user_reports = [
      { data: [r], error: null },
      {
        data: [
          { id: r.id, post_id: "post-1", status: "resolved", resolution_notes: r.resolution_notes },
        ],
        error: null,
      },
    ];
    h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
    h.answers.admin_audit_log = [
      {
        data: [auditRow(r.id, "content.remove", { hiddenAt: "2026-11-27T11:00:00.123Z" })],
        error: null,
      },
    ];
    const out = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(out.reports[0].post).toMatchObject({ hidden: true });
    expect(out.reports[0].restoreKeeps).toEqual([]);
  });

  it("says it could not check what Restore keeps when a read for it failed", async () => {
    for (const failing of ["user_reports", "admin_audit_log"] as const) {
      h.calls = [];
      const r = mine();
      h.answers.user_reports = [{ data: [r], error: null }];
      h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
      h.answers.admin_audit_log = [{ data: [], error: null }];
      const failed = { data: null, error: { message: "timeout" } };
      if (failing === "user_reports") h.answers.user_reports.push(failed);
      else h.answers.admin_audit_log = [failed];
      const out = await listReports({ data: { status: "all", subjectType: "post" } });
      expect(out.reports[0].restoreKeeps).toEqual([RESTORE_CHECK_FAILED]);
    }
    // a visible post has nothing to keep, read or not
    h.answers.user_reports = [
      { data: [mine()], error: null },
      { data: null, error: { message: "x" } },
    ];
    h.answers.posts = [{ data: [visiblePost(null)], error: null }];
    const visible = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(visible.reports[0].restoreKeeps).toEqual([]);
  });

  it("says it could not check when a list it reads was cut short and the rest cannot be read, and reads on when it can", async () => {
    const r = mine();
    const cut = {
      data: [
        {
          id: "aaaaaaaa-0000-4000-8000-000000000001",
          post_id: "post-1",
          status: "new",
          resolution_notes: null,
        },
      ],
      error: null,
      count: 2,
    };
    for (const [next, keeps] of [
      // the rest of the post's reports never comes
      [{ data: [], error: null, count: 1 }, [RESTORE_CHECK_FAILED]],
      // the rest comes on the next page: a resolved report that keeps this report's own hide
      [
        {
          data: [{ id: OTHER_ID, post_id: "post-1", status: "resolved", resolution_notes: "dup" }],
          error: null,
          count: 1,
        },
        [REFUSED_ON_CARD],
      ],
    ] as const) {
      h.calls = [];
      // the queue's list, the post's reports (cut short), the author's reports, then the post's next page
      h.answers.user_reports = [{ data: [r], error: null }, cut, { data: [], error: null }, next];
      h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
      h.answers.admin_audit_log = [{ data: [ownHide()], error: null }];
      const out = await listReports({ data: { status: "all", subjectType: "post" } });
      expect(out.reports[0].restoreKeeps).toEqual(keeps);
      expect(
        h.calls.filter((c) => c.ops.some((o) => o[0] === "gt" && o[2] === cut.data[0].id)),
      ).toHaveLength(1);
    }
  });

  it("tells a moderator before Restore when the post was hidden again after this report hid it", async () => {
    const r = mine();
    h.answers.admin_audit_log = [{ data: [ownHide()], error: null }];
    h.answers.user_reports = [
      { data: [r], error: null },
      {
        data: [
          { id: r.id, post_id: "post-1", status: "resolved", resolution_notes: r.resolution_notes },
        ],
        error: null,
      },
    ];
    h.answers.posts = [{ data: [visiblePost(T_LATER)], error: null }];
    const later = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(later.reports[0].restoreKeeps).toEqual([keptPostSentence(HIDDEN.changedSince)]);

    h.answers.user_reports = [
      { data: [r], error: null },
      {
        data: [
          { id: r.id, post_id: "post-1", status: "resolved", resolution_notes: r.resolution_notes },
        ],
        error: null,
      },
    ];
    h.answers.posts = [{ data: [visiblePost(T_MINE)], error: null }];
    const own = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(own.reports[0].post).toMatchObject({ hidden: true });
    expect(own.reports[0].restoreKeeps).toEqual([]);
  });

  it("keeps a report whose post was deleted for good, without the post", async () => {
    h.answers.user_reports = [{ data: [report({ post_id: null })], error: null }];
    const out = await listReports({ data: { status: "new", subjectType: "all" } });
    expect(h.calls.some((c) => c.table === "posts")).toBe(false);
    // no read of the Remove content entries on a post (the author's own actions are still read, for the account)
    expect(
      h.calls.some(
        (c) => c.table === "admin_audit_log" && c.ops.some((o) => o[1] === "target_type"),
      ),
    ).toBe(false);
    expect(out.reports[0]).toMatchObject({
      subjectType: "post",
      postId: null,
      post: null,
      postReadFailed: false,
    });
  });

  it("says the post could not be read when the posts read failed, never that it is gone (finding: '(post not found)' for a visible post)", async () => {
    h.answers.user_reports = [
      { data: [report(), report({ id: OTHER_ID, post_id: null })], error: null },
    ];
    h.answers.posts = [{ data: null, error: { message: "boom" } }];
    const out = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(out.reports[0]).toMatchObject({ postId: "post-1", post: null, postReadFailed: true });
    // a report whose post is gone for good has no post to read
    expect(out.reports[1]).toMatchObject({ postId: null, post: null, postReadFailed: false });

    // read, or found missing: no failure
    h.calls = [];
    h.answers.user_reports = [{ data: [report()], error: null }];
    h.answers.posts = [{ data: [], error: null }];
    const missing = await listReports({ data: { status: "all", subjectType: "post" } });
    expect(missing.reports[0]).toMatchObject({ post: null, postReadFailed: false });
  });

  it("reads again without post_id while the column does not exist", async () => {
    const { post_id: _gone, ...old } = report({ subject_type: "user" });
    h.answers.user_reports = [
      { data: null, error: MISSING_POST_ID },
      { data: [old], error: null },
    ];
    const out = await listReports({ data: { status: "all", subjectType: "all" } });
    // the queue's own read of the reports (not its look-ups of other reports about the same account)
    const reads = selectsOf("user_reports").filter((cols) => cols.includes("subject_type"));
    expect(reads).toHaveLength(2);
    expect(reads[0]).toMatch(/post_id/);
    expect(reads[1]).not.toMatch(/post_id/);
    expect(out.reports[0]).toMatchObject({ subjectType: "user", postId: null, post: null });
  });

  it("does not hide any other failure behind the retry", async () => {
    h.answers.user_reports = [
      { data: null, error: { code: "42501", message: "permission denied" } },
    ];
    await expect(listReports({ data: {} as never })).rejects.toThrow("permission denied");
    expect(selectsOf("user_reports")).toHaveLength(1);
  });

  it("accepts the post filter and refuses an unknown one", async () => {
    await expect(listReports({ data: { subjectType: "post" } })).resolves.toBeTruthy();
    await expect(listReports({ data: { subjectType: "comment" } })).rejects.toThrow();
  });
});

describe("the post text fingerprint", () => {
  it("hashes a post's text as Postgres md5(text) does, and tells an edit apart", () => {
    // SELECT md5('Tryouts Sunday at 6 — café') on the local Postgres 16 (UTF8)
    expect(postBodyMd5("Tryouts Sunday at 6 — café")).toBe("24f358094f60ef2e63ec86cfe6991af2");
    expect(postBodyMd5("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(postEditedSinceReport("abc", "900150983cd24fb0d6963f7d28e17f72")).toBe(false);
    expect(postEditedSinceReport("abd", "900150983cd24fb0d6963f7d28e17f72")).toBe(true);
    expect(postEditedSinceReport("abc", null)).toBeNull();
    expect(postEditedSinceReport("abc", undefined)).toBeNull();
  });
});

describe("isMissingPostIdColumn", () => {
  it("is true only for a missing post_id or post_body_md5 column", () => {
    expect(isMissingPostIdColumn(MISSING_POST_ID)).toBe(true);
    expect(
      isMissingPostIdColumn({
        code: "42703",
        message: "column user_reports.post_body_md5 does not exist",
      }),
    ).toBe(true);
    expect(
      isMissingPostIdColumn({
        code: "PGRST204",
        message: "Could not find the 'post_id' column of 'user_reports' in the schema cache",
      }),
    ).toBe(true);
    expect(
      isMissingPostIdColumn({ code: "42703", message: "column x.reel_id does not exist" }),
    ).toBe(false);
    expect(isMissingPostIdColumn({ code: "42501", message: "post_id" })).toBe(false);
    expect(isMissingPostIdColumn(null)).toBe(false);
  });
});

describe("applyModerationAction on a post report", () => {
  const act = (action: string, reportId = MINE_ID) =>
    applyModerationAction({ data: { reportId, action, reason: "abuse" } });

  /** Every write to a table, with all its filters. */
  const writesTo = (table: string) =>
    h.calls.filter((c) => c.table === table && c.ops.some((o) => o[0] === "update"));
  const postWrites = () => writesTo("posts");
  const anyWrites = () => h.calls.filter((c) => c.ops.some((o) => o[0] === "update"));
  const ok = (rows: unknown[] = [{ id: "x" }]) => ({ data: rows, error: null });
  const NONE = ok([]);
  const BOOM = { data: null, error: { message: "boom" } };
  const auditCall = (i = 0) => h.audit.mock.calls[i][2] as Record<string, unknown>;

  describe("Remove content", () => {
    it("hides a post that is not hidden yet, resolves the report, and records the hide it wrote", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.posts = [ok([{ id: "post-1" }])];
      const out = await act("remove_content");
      expect(out.summary).toBe("Post hidden");
      const [hide] = postWrites();
      expect(hide.ops.slice(1)).toEqual([
        ["eq", "id", "post-1"],
        ["is", "hidden_at", null],
        ["select", "id"],
      ]);
      const hiddenAt = (hide.ops[0][1] as { hidden_at: string }).hidden_at;
      expect(Object.keys(hide.ops[0][1] as object)).toEqual(["hidden_at"]);
      const review = updatesOf("user_reports")[0].set as { reviewed_at: string; status: string };
      // one timestamp for the post's hidden_at, the report's reviewed_at and the audit entry
      expect(review).toMatchObject({ status: "resolved", reviewed_at: hiddenAt });
      expect(auditCall()).toMatchObject({
        action: "content.remove",
        targetType: "post",
        targetId: "post-1",
        before: { reportId: MINE_ID },
        after: { summary: "Post hidden", reportedUserId: "author", hiddenAt },
      });
    });

    it("leaves a hide that was already there as it is, and claims nothing", async () => {
      // a superadmin hid the post first; the guarded hide matches no row
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.posts = [NONE];
      const out = await act("remove_content");
      expect(out.summary).toBe("Post already hidden");
      expect(updatesOf("user_reports")[0].set).toMatchObject({
        status: "resolved",
        resolution_notes: "Post already hidden — abuse",
      });
      expect(auditCall().after).toEqual({
        summary: "Post already hidden",
        reportedUserId: "author",
      });
    });

    it("fails visibly and leaves the report as it was when resolving it fails, and still records the hide it wrote (owner list, PR #491)", async () => {
      // the write resolving the report fails, or matches no row, and a read of the report then shows it is not resolved
      for (const resolved of [BOOM, NONE]) {
        h.calls = [];
        h.audit.mockClear();
        h.answers.user_reports = [ok([report()]), resolved, ok([report()])];
        h.answers.posts = [ok([{ id: "post-1" }])];
        await expect(act("remove_content")).rejects.toThrow(ACTION_NOT_RESOLVED);
        // one write to the report (no notes rewritten), then a read of it
        expect(writesTo("user_reports")).toHaveLength(1);
        expect(writesTo("user_reports")[0].ops.at(-1)).toEqual(["select", "id"]);
        expect(h.calls.filter((c) => c.table === "user_reports").at(-1)?.ops).toEqual([
          ["select", "status, reviewed_at"],
          ["eq", "id", MINE_ID],
          ["maybeSingle"],
        ]);
        // the hide it wrote is its own, so its check again writes nothing more
        expect(postWrites()).toHaveLength(1);
        const hiddenAt = (postWrites()[0].ops[0][1] as { hidden_at: string }).hidden_at;
        // its audit entry records the hide, so this report owns it and Restore can undo it
        expect(h.audit).toHaveBeenCalledTimes(1);
        expect(auditCall()).toMatchObject({
          action: "content.remove",
          before: { reportId: MINE_ID },
          after: { summary: "Post hidden", reportedUserId: "author", hiddenAt },
          metadata: { reportResolved: false },
        });
      }
    });

    it("fails without resolving the report when the hide fails", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.posts = [BOOM];
      await expect(act("remove_content")).rejects.toThrow("boom");
      expect(updatesOf("user_reports")).toEqual([]);
      expect(h.audit).not.toHaveBeenCalled();
    });

    it("refuses a report whose post is gone", async () => {
      h.answers.user_reports = [{ data: [report({ post_id: null })], error: null }];
      await expect(act("remove_content")).rejects.toThrow(
        "This report has no removable content attached",
      );
      expect(updatesOf("posts")).toEqual([]);
    });
  });

  describe("Suspend, Ban and Warn", () => {
    it("Ban restricts an author nobody restricted, and records the suspension it wrote", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [ok()];
      const out = await act("ban");
      expect(out.summary).toBe("Account banned");
      const [ban] = writesTo("profiles");
      const set = ban.ops[0][1] as { suspended_at: string };
      expect(set).toEqual({
        suspended_at: expect.any(String),
        suspended_reason: "abuse",
        moderation_state: "banned",
      });
      // one state at a time, so it knows the state it replaced
      expect(ban.ops.slice(1)).toEqual([
        ["eq", "id", "author"],
        ["is", "suspended_at", null],
        ["eq", "moderation_state", "active"],
        ["select", "id"],
      ]);
      expect(writesTo("profiles")).toHaveLength(1);
      expect(updatesOf("user_reports")[0].set).toMatchObject({ reviewed_at: set.suspended_at });
      expect(auditCall()).toMatchObject({
        action: "user.ban",
        after: {
          summary: "Account banned",
          suspendedAt: set.suspended_at,
          moderationState: "banned",
          previousState: "active",
          fresh: true,
          actedAt: set.suspended_at,
        },
      });
    });

    it("Ban on a warned author records that it replaced the warning", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [NONE, ok()];
      expect((await act("ban")).summary).toBe("Account banned");
      const [active, warned] = writesTo("profiles").map((c) => c.ops);
      expect(active).toContainEqual(["eq", "moderation_state", "active"]);
      expect(warned).toContainEqual(["eq", "moderation_state", "warned"]);
      expect(warned).toContainEqual(["is", "suspended_at", null]);
      expect(writesTo("profiles")).toHaveLength(2);
      expect(auditCall().after).toMatchObject({
        moderationState: "banned",
        previousState: "warned",
        fresh: true,
      });
    });

    it("Suspend writes the suspension too", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [ok()];
      const out = await act("suspend");
      expect(out.summary).toBe("Account suspended");
      expect(writesTo("profiles")[0].ops[0][1]).toMatchObject({ moderation_state: "suspended" });
    });

    it("Ban on an author already suspended keeps that suspension, raises it to a ban, and claims no suspension", async () => {
      // e.g. a superadmin's suspension for an abusive image upload
      h.answers.user_reports = [{ data: [report()], error: null }];
      // its own writes (two fresh tries, the fill, the raise from 'active'), then the same check again once the report is
      // resolved (still restricted: nothing more, each state tried in turn)
      h.answers.profiles = [NONE, NONE, NONE, ok(), NONE];
      const out = await act("ban");
      expect(out.summary).toBe("Account banned (it was already restricted)");
      const [fresh, , fill, raise, again] = writesTo("profiles").map((c) => c.ops);
      expect(again).toEqual(fresh);
      expect(writesTo("profiles")).toHaveLength(10);
      expect(fresh.slice(1, 3)).toEqual([
        ["eq", "id", "author"],
        ["is", "suspended_at", null],
      ]);
      // only where suspended_at is empty: an existing one, and its reason, stay as they are
      expect(fill).toEqual([
        ["update", { suspended_at: expect.any(String), suspended_reason: "abuse" }],
        ["eq", "id", "author"],
        ["is", "suspended_at", null],
        ["select", "id"],
      ]);
      expect(raise).toEqual([
        ["update", { moderation_state: "banned" }],
        ["eq", "id", "author"],
        ["eq", "moderation_state", "active"],
        ["select", "id"],
      ]);
      // the second run tries each state a ban raises, in turn
      expect(
        writesTo("profiles")
          .slice(8)
          .map((c) => c.ops.find((o) => o[0] === "eq" && o[1] === "moderation_state")?.[2]),
      ).toEqual(["warned", "suspended"]);
      // it wrote the ban state (raised) and the state it replaced, not the suspension: Restore may undo only that
      expect(auditCall().after).toEqual({
        summary: "Account banned (it was already restricted)",
        reportedUserId: "author",
        moderationState: "banned",
        previousState: "active",
        fresh: false,
        actedAt: expect.any(String),
      });
    });

    it("Ban on an author still banned with suspended_at cleared fills it in, and records that it wrote it", async () => {
      // a superadmin's Restore account cleared suspended_at and left 'banned'
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [NONE, NONE, ok(), NONE];
      const out = await act("ban");
      expect(out.summary).toBe("Account banned (it was already restricted)");
      const filled = (writesTo("profiles")[2].ops[0][1] as { suspended_at: string }).suspended_at;
      // its own suspended_at, which its Restore may lift; not the ban state, which was there before
      expect(auditCall().after).toEqual({
        summary: "Account banned (it was already restricted)",
        reportedUserId: "author",
        suspendedAt: filled,
        fresh: false,
        actedAt: filled,
      });
    });

    it("Suspend on a banned author never lowers the ban", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [NONE, NONE, NONE];
      const out = await act("suspend");
      expect(out.summary).toBe("Account suspended (it was already restricted)");
      // a Suspend raises only 'active' or 'warned', never 'banned' (nor 'suspended', which it already is)
      const raises = writesTo("profiles")
        .slice(3, 5)
        .map((c) => c.ops);
      expect(raises.map((o) => o[0])).toEqual([
        ["update", { moderation_state: "suspended" }],
        ["update", { moderation_state: "suspended" }],
      ]);
      expect(raises.map((o) => o[2])).toEqual([
        ["eq", "moderation_state", "active"],
        ["eq", "moderation_state", "warned"],
      ]);
      // it wrote nothing, and says so
      expect(auditCall().after).toEqual({
        summary: "Account suspended (it was already restricted)",
        reportedUserId: "author",
        fresh: false,
        actedAt: expect.any(String),
      });
    });

    it("Suspend or Ban fails without resolving the report when a write fails", async () => {
      for (const answers of [
        [BOOM, NONE],
        [NONE, BOOM, NONE],
        [NONE, NONE, BOOM, NONE],
        [NONE, NONE, NONE, BOOM, NONE],
        [NONE, NONE, NONE, NONE, NONE, BOOM, NONE],
      ]) {
        h.calls = [];
        h.audit.mockClear();
        h.answers.user_reports = [{ data: [report()], error: null }];
        h.answers.profiles = [...answers];
        await expect(act("ban")).rejects.toThrow("boom");
        expect(updatesOf("user_reports")).toEqual([]);
        expect(h.audit).not.toHaveBeenCalled();
      }
    });

    it("Warn touches the author, never the post, and never lowers a suspension or ban", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [ok()];
      const out = await act("warn");
      expect(out.summary).toBe("Warning issued");
      expect(updatesOf("posts")).toEqual([]);
      expect(writesTo("profiles")[0].ops).toEqual([
        ["update", { moderation_state: "warned" }],
        ["eq", "id", "author"],
        ["in", "moderation_state", ["active", "warned"]],
        ["select", "id"],
      ]);
      expect(h.calls.some((c) => c.table === "notifications")).toBe(true);
      // it records that it wrote the warning, and when it ran
      expect(auditCall(0).after).toMatchObject({
        summary: "Warning issued",
        moderationState: "warned",
        actedAt: expect.any(String),
      });
    });

    it("Warn fails without resolving the report when its write fails", async () => {
      h.answers.user_reports = [{ data: [report()], error: null }];
      h.answers.profiles = [BOOM];
      await expect(act("warn")).rejects.toThrow("boom");
      expect(h.calls.some((c) => c.table === "notifications")).toBe(false);
      expect(updatesOf("user_reports")).toEqual([]);
    });
  });

  describe("Restore", () => {
    /** The author's profile as Restore reads it. */
    const author = (suspended_at: string | null, moderation_state: string) =>
      ok([
        {
          id: "author",
          suspended_at,
          suspended_reason: suspended_at ? "abuse" : null,
          moderation_state,
        },
      ]);
    const ACTIVE = author(null, "active");
    /** This report, after its own Remove content: its notes, and reviewed_at = the hide's `now`. */
    const mine = (over: Record<string, unknown> = {}) =>
      report({
        status: "resolved",
        resolution_notes: "Post hidden — abuse",
        reviewed_at: T_MINE,
        ...over,
      });
    const row = (
      id: string,
      status: string,
      notes: string | null,
      reviewed_at: string | null = T_LATER,
    ) => ({
      id,
      status,
      resolution_notes: notes,
      reviewed_at,
    });
    /**
     * Restore's answers for user_reports: the report, the post's reports (not dismissed), the author's reports (not
     * dismissed), then the guarded update of the report.
     */
    const reports = (
      r: { id: string },
      postRows: unknown[] = [],
      accountRows: unknown[] = [],
      update: Result = ok([{ id: r.id }]),
      // what Restore reads again once it has undone something (the same, unless another report acted meanwhile)
      again: { postRows?: unknown[]; accountRows?: unknown[] } = {},
    ) => [
      ok([r]),
      ok(postRows),
      ok(accountRows),
      ok(again.postRows ?? postRows),
      ok(again.accountRows ?? accountRows),
      update,
    ];
    const hiddenAt = (at: string | null) => ok([{ id: "post-1", hidden_at: at }]);
    const nothingUndone = (...kept: string[]) => ["Nothing undone.", ...kept].join(" ");
    /** A Restore that undid nothing leaves the report as it is, and says so. */
    const noOp = (...kept: string[]) => `${nothingUndone(...kept)} ${RESTORE_LEFT_AS_IS}`;
    const reportUpdate = () => writesTo("user_reports").at(-1);

    it("unhides the post when this report's own Remove content hid it, then dismisses the report while it is as read", async () => {
      const r = mine();
      h.answers.admin_audit_log = [ok([ownHide()])];
      h.answers.user_reports = reports(r);
      h.answers.profiles = [ACTIVE];
      h.answers.posts = [hiddenAt(T_MINE), ok()];
      const out = await act("restore");
      expect(out.summary).toBe("Post unhidden.");
      expect(selectsOf("user_reports")[0]).toMatch(/\breviewed_at\b/);
      // only while hidden_at still holds this report's hide
      expect(postWrites().map((c) => c.ops)).toEqual([
        [
          ["update", { hidden_at: null }],
          ["eq", "id", "post-1"],
          ["eq", "hidden_at", T_MINE],
          ["select", "id"],
        ],
      ]);
      expect(reportUpdate()?.ops).toEqual([
        [
          "update",
          {
            status: "dismissed",
            reviewed_by: "mod-1",
            reviewed_at: expect.any(String),
            resolution_notes: "Post unhidden. — abuse",
          },
        ],
        ["eq", "id", MINE_ID],
        ["eq", "reviewed_at", T_MINE],
        ["select", "id"],
      ]);
      // an account nobody restricted is not written
      expect(writesTo("profiles")).toEqual([]);
      expect(auditCall()).toMatchObject({
        action: "user.restore",
        targetType: "post",
        targetId: "post-1",
        after: { summary: "Post unhidden.", reportedUserId: "author" },
        metadata: {
          restore: { lifted: [{ what: "post", hidden_at: T_MINE }], reportUpdated: true },
        },
      });
      expect(h.audit).toHaveBeenCalledTimes(1);
    });

    it("reads every report about the post and the author that is not dismissed, and the author's actions", async () => {
      const r = mine();
      h.answers.user_reports = reports(r);
      h.answers.profiles = [ACTIVE];
      h.answers.posts = [hiddenAt(null)];
      await act("restore");
      const [, postReads, accountReads] = h.calls.filter((c) => c.table === "user_reports");
      // every row of each list, page by page, each page counted (readAllRows)
      expect(postReads.ops).toEqual([
        ["select", "id, post_id, status, resolution_notes", COUNT],
        ["in", "post_id", ["post-1"]],
        ["neq", "status", "dismissed"],
        ...PAGE,
      ]);
      expect(accountReads.ops).toEqual([
        ["select", "id, status, resolution_notes, reviewed_at", COUNT],
        ["eq", "reported_id", "author"],
        ["neq", "status", "dismissed"],
        ...PAGE,
      ]);
      expect(h.calls.find((c) => c.table === "admin_audit_log")?.ops).toEqual([
        ["select", "id, action, before, after, created_at", COUNT],
        ["eq", "after->>reportedUserId", "author"],
        [
          "in",
          "action",
          ["content.remove", "user.suspend", "user.ban", "user.warn", "user.restore"],
        ],
        ...PAGE,
      ]);
      expect(selectsOf("profiles")[0]).toBe("id, suspended_at, suspended_reason, moderation_state");
    });

    it("leaves a post hidden that a superadmin hid after this report's Remove content", async () => {
      h.answers.user_reports = reports(mine());
      h.answers.posts = [hiddenAt(T_LATER)];
      const out = await act("restore");
      expect(postWrites()).toEqual([]);
      const summary = noOp(keptPostSentence(HIDDEN.changedSince));
      expect(out.summary).toBe(summary);
      expect(auditCall()).toMatchObject({
        after: { summary },
        metadata: { restore: { lifted: [], reportUpdated: false } },
      });
      // it undid nothing: the report keeps its status, notes and reviewed_at
      expect(writesTo("user_reports")).toEqual([]);
    });

    it("leaves a hide that was there before this report's Remove content (superadmin at T0, Remove content at T1)", async () => {
      // Remove content found the post hidden: its notes say so, and it recorded no hide
      const r = mine({ resolution_notes: "Post already hidden — abuse" });
      h.answers.user_reports = reports(r);
      h.answers.posts = [hiddenAt(T_EARLIER)];
      h.answers.admin_audit_log = [ok([auditRow(r.id, "content.remove")])];
      const out = await act("restore");
      expect(postWrites()).toEqual([]);
      expect(out.summary).toBe(noOp(keptPostSentence(HIDDEN.already)));
    });

    it("leaves a post hidden that this report's latest action did not hide, and the report as it is", async () => {
      for (const notes of [null, "Warning issued — abuse", "Post unhidden."]) {
        h.calls = [];
        h.answers.user_reports = reports(mine({ resolution_notes: notes }));
        h.answers.posts = [hiddenAt(T_MINE)];
        const out = await act("restore");
        expect(postWrites()).toEqual([]);
        expect(out.summary).toBe(noOp(keptPostSentence(HIDDEN.notThisReport)));
        expect(writesTo("user_reports")).toEqual([]);
      }
    });

    it("leaves the post hidden once this report's reviewed_at changed after its Remove content (no audit entry)", async () => {
      h.answers.user_reports = reports(mine({ status: "escalated", reviewed_at: T_LATER }));
      h.answers.posts = [hiddenAt(T_MINE)];
      const out = await act("restore");
      expect(postWrites()).toEqual([]);
      expect(out.summary).toBe(noOp(keptPostSentence(HIDDEN.changedSince)));
    });

    describe("refused while another report keeps this report's own action (nothing changes)", () => {
      const expectNothingChanged = () => {
        expect(anyWrites()).toEqual([]);
        expect(h.audit).not.toHaveBeenCalled();
      };

      it("refuses while another report about the post is resolved, then unhides once it is dismissed", async () => {
        const r = mine();
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(r, [
          row(r.id, "resolved", r.resolution_notes),
          row(OTHER_ID, "resolved", "duplicate"),
        ]);
        h.answers.profiles = [ACTIVE];
        h.answers.posts = [hiddenAt(T_MINE)];
        await expect(act("restore")).rejects.toThrow(
          restoreRefusal([
            { target: "post", state: "hidden", why: HIDDEN.otherReport, by: [OTHER_ID] },
          ]),
        );
        expectNothingChanged();

        // the other report is dismissed (it is no longer read); this report is as it was, so Restore undoes its hide
        h.calls = [];
        h.answers.user_reports = reports(r, [row(r.id, "resolved", r.resolution_notes)]);
        h.answers.profiles = [ACTIVE];
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        expect((await act("restore")).summary).toBe("Post unhidden.");
      });

      it("refuses while an escalated report chose Remove content on the post (it found the post already hidden)", async () => {
        const r = mine();
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(r, [
          row(OTHER_ID, "escalated", "Post already hidden — x"),
        ]);
        h.answers.posts = [hiddenAt(T_MINE)];
        await expect(act("restore")).rejects.toThrow(RESTORE_REFUSED_PREFIX);
        expectNothingChanged();
      });

      it("is not refused by an open report about the post that chose nothing", async () => {
        const r = mine();
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(r, [
          row(OTHER_ID, "new", null),
          row(OTHER_ID, "investigating", "looking"),
        ]);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        expect((await act("restore")).summary).toBe("Post unhidden.");
      });

      it("refuses while another report not dismissed banned the author too, for this report's own ban", async () => {
        const r = mine({ resolution_notes: "Account banned — abuse" });
        h.answers.user_reports = reports(
          r,
          [],
          [row(OTHER_ID, "escalated", "Account banned (it was already restricted) — x")],
        );
        h.answers.profiles = [author(T_MINE, "banned")];
        h.answers.admin_audit_log = [ok([freshRestrict(r.id, T_MINE)])];
        await expect(act("restore")).rejects.toThrow(
          restoreRefusal([{ ...keptAccount("banned", ACCOUNT.otherReport), by: [OTHER_ID] }]),
        );
        expectNothingChanged();
      });

      it("is not refused for an account this report never restricted, whoever else did", async () => {
        const r = mine({ resolution_notes: null });
        h.answers.user_reports = reports(r, [], [row(OTHER_ID, "resolved", "Account banned — x")]);
        h.answers.profiles = [author(T_LATER, "banned")];
        const out = await act("restore");
        expect(out.summary).toBe(noOp(keptAccountSentence("banned", ACCOUNT.notThisReport)));
        expect(writesTo("profiles")).toEqual([]);
        expect(writesTo("user_reports")).toEqual([]);
      });

      it("refuses by another report's audit entry when a later action replaced its notes", async () => {
        const r = mine({ resolution_notes: "Account suspended — abuse" });
        h.answers.user_reports = reports(
          r,
          [],
          [row(OTHER_ID, "resolved", "Warning issued — later")],
        );
        h.answers.profiles = [author(T_MINE, "suspended")];
        h.answers.admin_audit_log = [
          ok([
            freshRestrict(r.id, T_MINE, "user.suspend"),
            auditRow(OTHER_ID, "user.ban", {}, T_LATER),
          ]),
        ];
        await expect(act("restore")).rejects.toThrow(RESTORE_REFUSED_PREFIX);
        expectNothingChanged();
      });

      it("undoes nothing of a stacked pair until the other is dismissed, in either order", async () => {
        // ME hid the post at T_MINE; OTHER's later Remove content found it hidden. Restore OTHER first: it owns
        // nothing, so it changes nothing and leaves OTHER as it is; ME lifts once OTHER is dismissed.
        const me = mine();
        const other = mine({
          id: OTHER_ID,
          resolution_notes: "Post already hidden — dup",
          reviewed_at: T_LATER,
        });
        const both = [
          row(me.id, "resolved", me.resolution_notes),
          row(OTHER_ID, "resolved", other.resolution_notes),
        ];
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(other, both);
        h.answers.posts = [hiddenAt(T_MINE)];
        const first = await act("restore", OTHER_ID);
        expect(first.summary).toBe(noOp(keptPostSentence(HIDDEN.already)));
        expect(anyWrites()).toEqual([]);

        h.calls = [];
        h.answers.user_reports = reports(me, both);
        h.answers.posts = [hiddenAt(T_MINE)];
        await expect(act("restore")).rejects.toThrow(
          restoreRefusal([
            { target: "post", state: "hidden", why: HIDDEN.otherReport, by: [OTHER_ID] },
          ]),
        );

        // OTHER dismissed (it is no longer read): ME undoes its own hide
        h.calls = [];
        h.answers.user_reports = reports(me, [both[0]]);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        expect((await act("restore")).summary).toBe("Post unhidden.");

        // the other order: ME is refused and stays as it is, OTHER is dismissed, then ME undoes its hide
        h.calls = [];
        h.answers.user_reports = reports(me, both);
        h.answers.posts = [hiddenAt(T_MINE)];
        await expect(act("restore")).rejects.toThrow(RESTORE_REFUSED_PREFIX);
        expect(anyWrites()).toEqual([]);
      });
    });

    describe("after a second action on the same report (its audit entries)", () => {
      it("Remove content then Warn: Restore clears the warning and unhides the post", async () => {
        const r = mine({ resolution_notes: "Warning issued — abuse", reviewed_at: T_LATER });
        h.answers.user_reports = reports(r, [row(r.id, "resolved", r.resolution_notes)]);
        h.answers.profiles = [author(null, "warned"), ok()];
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        h.answers.admin_audit_log = [
          ok([
            auditRow(r.id, "content.remove", { hiddenAt: T_MINE }),
            auditRow(r.id, "user.warn", {}, T_LATER),
          ]),
        ];
        const out = await act("restore");
        expect(out.summary).toBe("Warning cleared, post unhidden.");
        expect(reportUpdate()?.ops).toContainEqual(["eq", "reviewed_at", T_LATER]);
      });

      it("Remove content then Ban: Restore lifts the ban and unhides the post", async () => {
        const r = mine({ resolution_notes: "Account banned — abuse", reviewed_at: T_LATER });
        h.answers.user_reports = reports(r);
        h.answers.profiles = [author(T_LATER, "banned"), ok()];
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        h.answers.admin_audit_log = [
          ok([
            auditRow(r.id, "content.remove", { hiddenAt: T_MINE }),
            freshRestrict(r.id, T_LATER),
          ]),
        ];
        expect((await act("restore")).summary).toBe("Ban lifted, post unhidden.");
      });

      it("Ban then Remove content: Restore lifts the ban and unhides the post", async () => {
        const r = mine({ reviewed_at: T_LATER });
        h.answers.user_reports = reports(r);
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        h.answers.posts = [hiddenAt(T_LATER), ok()];
        h.answers.admin_audit_log = [
          ok([
            freshRestrict(r.id, T_MINE),
            auditRow(r.id, "content.remove", { hiddenAt: T_LATER }, T_LATER),
          ]),
        ];
        expect((await act("restore")).summary).toBe("Ban lifted, post unhidden.");
      });

      it("a Restore that kept the hide for another reason does not stop a later Restore that may undo it", async () => {
        // this report's notes now hold an earlier Restore's summary; its audit entry still shows its own hide
        const r = mine({
          status: "dismissed",
          resolution_notes: "Nothing undone. x",
          reviewed_at: T_LATER,
        });
        h.answers.user_reports = reports(r);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        h.answers.admin_audit_log = [ok([auditRow(r.id, "content.remove", { hiddenAt: T_MINE })])];
        expect((await act("restore")).summary).toBe("Post unhidden.");
      });
    });

    describe("changes made while it runs, and failed writes", () => {
      it("keeps a hide made between its read and its write", async () => {
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(mine());
        // the read sees this report's hide; the guarded unhide then matches no row
        h.answers.posts = [hiddenAt(T_MINE), NONE];
        const out = await act("restore");
        expect(postWrites()).toHaveLength(1);
        expect(out.summary).toBe(noOp(keptPostSentence(HIDDEN.changedSince)));
      });

      it("leaves the report as it was when unhiding failed, so Restore can run again", async () => {
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(mine());
        h.answers.posts = [hiddenAt(T_MINE), BOOM];
        const out = await act("restore");
        expect(out.summary).toBe(
          `${nothingUndone(keptPostSentence("unhiding it failed"))} ${RESTORE_LEFT_REPORT}`,
        );
        expect(writesTo("user_reports")).toEqual([]);
        expect(auditCall()).toMatchObject({
          metadata: { restore: { lifted: [], reportUpdated: false } },
        });
      });

      it("says so, and keeps the report's status and notes, when the report changed while it ran", async () => {
        // another moderator acted on this report meanwhile: the guarded update matches no row
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(mine(), [], [], NONE);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        const out = await act("restore");
        expect(out.summary).toBe(`Post unhidden. ${RESTORE_REPORT_CHANGED}`);
        expect(auditCall()).toMatchObject({
          after: { summary: out.summary },
          metadata: { restore: { reportUpdated: false } },
        });
      });

      it("says so when updating the report failed, after what it undid", async () => {
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(mine(), [], [], BOOM);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        const out = await act("restore");
        expect(out.summary).toBe(`Post unhidden. ${RESTORE_REPORT_UPDATE_FAILED}`);
        expect(auditCall()).toMatchObject({ metadata: { restore: { reportUpdated: false } } });
      });

      it("guards a report never reviewed on reviewed_at being empty", async () => {
        // a report whose own Remove content is on record, with no reviewed_at
        const r = report();
        h.answers.user_reports = reports(r);
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        h.answers.admin_audit_log = [ok([auditRow(r.id, "content.remove", { hiddenAt: T_MINE })])];
        const out = await act("restore");
        expect(out.summary).toBe("Post unhidden.");
        expect(reportUpdate()?.ops).toContainEqual(["is", "reviewed_at", null]);
      });

      it("writes nothing to a post that is already visible", async () => {
        h.answers.user_reports = reports(mine());
        h.answers.profiles = [ACTIVE];
        h.answers.posts = [hiddenAt(null)];
        const out = await act("restore");
        expect(out.summary).toBe(`Nothing to undo. ${RESTORE_LEFT_AS_IS}`);
        expect(postWrites()).toEqual([]);
        expect(writesTo("profiles")).toEqual([]);
      });
    });

    describe("the author's account (only this report's own Suspend or Ban is lifted)", () => {
      /** This report, after its own Ban: notes, and reviewed_at = suspended_at = the ban's `now`. */
      const banned = (over: Record<string, unknown> = {}) =>
        mine({ resolution_notes: "Account banned — abuse", ...over });
      const keptBan = (why: string) => keptAccountSentence("banned", why);
      const liftOps = (to = "active", state = "banned") => [
        ["update", { suspended_at: null, suspended_reason: null, moderation_state: to }],
        ["eq", "id", "author"],
        ["eq", "suspended_at", T_MINE],
        ["eq", "moderation_state", state],
        ["select", "id"],
      ];

      it("lifts this report's own ban, only while suspended_at and moderation_state still hold it, and audits it on the user", async () => {
        const r = banned();
        h.answers.admin_audit_log = [ok([freshRestrict(r.id, T_MINE)])];
        h.answers.user_reports = reports(r, [], [row(r.id, "resolved", r.resolution_notes)]);
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        h.answers.posts = [hiddenAt(null)];
        const out = await act("restore");
        expect(out.summary).toBe("Ban lifted.");
        expect(writesTo("profiles").map((c) => c.ops)).toEqual([liftOps()]);
        const lift = {
          suspended_at: T_MINE,
          suspended_reason: "abuse",
          moderation_state: "banned",
          moderation_state_after: "active",
        };
        expect(auditCall(0)).toMatchObject({
          metadata: { restore: { lifted: [{ what: "account", ...lift }] } },
        });
        expect(auditCall(1)).toMatchObject({
          action: "user.restore",
          targetType: "user",
          targetId: "author",
          before: { reportId: MINE_ID, ...lift },
          after: { summary: "Ban lifted." },
        });
      });

      it("lifts this report's own suspension", async () => {
        h.answers.admin_audit_log = [ok([freshRestrict(MINE_ID, T_MINE, "user.suspend")])];
        h.answers.user_reports = reports(banned({ resolution_notes: "Account suspended — abuse" }));
        h.answers.profiles = [author("2026-11-27T11:00:00.123Z", "suspended"), ok()];
        const out = await act("restore");
        expect(out.summary).toBe("Suspension lifted.");
        expect(writesTo("profiles")).toHaveLength(1);
      });

      it("lifts back to 'warned' while another report's warning stands", async () => {
        const r = banned();
        h.answers.admin_audit_log = [ok([freshRestrict(r.id, T_MINE)])];
        h.answers.user_reports = reports(r, [], [row(OTHER_ID, "resolved", "Warning issued — x")]);
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        const out = await act("restore");
        expect(writesTo("profiles")[0].ops).toEqual(liftOps("warned"));
        expect(out.summary).toBe(
          `Ban lifted. ${keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER_ID]))}`,
        );
      });

      it("never lifts a ban this report did not make, even while this report's own hide is undone", async () => {
        h.answers.admin_audit_log = [ok([ownHide()])];
        h.answers.user_reports = reports(mine());
        h.answers.profiles = [author(T_LATER, "banned")];
        h.answers.posts = [hiddenAt(T_MINE), ok()];
        const out = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(postWrites()).toHaveLength(1);
        expect(out.summary).toBe(`Post unhidden. ${keptBan(ACCOUNT.notThisReport)}`);
      });

      it("never lifts a suspension that was there before this report's Ban (an image-upload suspension)", async () => {
        // the superadmin suspended at T_EARLIER; this report's Ban kept it and raised it to a ban
        h.answers.user_reports = reports(
          banned({ resolution_notes: "Account banned (it was already restricted) — abuse" }),
        );
        h.answers.profiles = [author(T_EARLIER, "banned")];
        h.answers.admin_audit_log = [ok([auditRow(MINE_ID, "user.ban")])];
        const out = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(out.summary).toBe(noOp(keptBan(ACCOUNT.already)));
      });

      it("never lifts a ban whose suspended_at this report filled in on an account already banned", async () => {
        // a superadmin had cleared suspended_at and left 'banned'; this report's Suspend filled suspended_at in
        h.answers.user_reports = reports(
          banned({ resolution_notes: "Account suspended (it was already restricted)" }),
        );
        h.answers.profiles = [author(T_MINE, "banned")];
        const out = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(out.summary).toBe(noOp(keptBan(ACCOUNT.already)));
      });

      it("leaves out another report whose ban was lifted before this report's own new ban", async () => {
        const r = banned();
        h.answers.user_reports = reports(
          r,
          [],
          [row(OTHER_ID, "resolved", "Account banned — months ago", T_EARLIER)],
        );
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        h.answers.admin_audit_log = [ok([freshRestrict(r.id, T_MINE)])];
        expect((await act("restore")).summary).toBe("Ban lifted.");
      });

      it("keeps this report's own ban known only by its notes for a superadmin, and is never refused for it, however old the other report (owner decision 2026-11-29)", async () => {
        // an older action: no audit entry records its suspended_at; it used to be lifted by its notes, and refused
        // while any other report that chose Suspend or Ban stood, however old
        const r = banned();
        h.answers.user_reports = reports(
          r,
          [],
          [row(OTHER_ID, "resolved", "Account banned — months ago", T_EARLIER)],
        );
        h.answers.profiles = [author(T_MINE, "banned")];
        const out = await act("restore");
        expect(out.summary).toBe(noOp(keptSentence(keptOlderAccount("banned"))));
        expect(out.summary).toContain("/superadmin, Users & profiles, Restore account");
        expect(anyWrites()).toEqual([]);
        expect(auditCall()).toMatchObject({
          action: "user.restore",
          metadata: {
            restore: {
              lifted: [],
              kept: [{ what: "account", state: "banned", why: ACCOUNT.olderAction }],
              reportUpdated: false,
            },
          },
        });
      });

      it("does not count another report whose notes and audit entries claim no suspension or ban", async () => {
        h.answers.user_reports = reports(
          banned(),
          [],
          [row(OTHER_ID, "resolved", "Accountability note")],
        );
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        h.answers.admin_audit_log = [
          ok([freshRestrict(MINE_ID, T_MINE), auditRow(OTHER_ID, "content.remove", {}, T_LATER)]),
        ];
        expect((await act("restore")).summary).toBe("Ban lifted.");
      });

      it("keeps a ban made or changed after this report's own (a later superadmin suspension, reviewed_at changed)", async () => {
        for (const [suspendedAt, reviewedAt] of [
          [T_LATER, T_MINE],
          [T_MINE, T_LATER],
          ["2026-11-27T11:00:00.123001+00:00", T_MINE],
        ]) {
          h.calls = [];
          h.answers.user_reports = reports(banned({ reviewed_at: reviewedAt }));
          h.answers.profiles = [author(suspendedAt, "banned")];
          const out = await act("restore");
          expect(writesTo("profiles")).toEqual([]);
          expect(out.summary).toBe(noOp(keptBan(ACCOUNT.changedSince)));
        }
      });

      it("keeps a ban whose suspension a superadmin lifted when only its notes claim it (still 'banned'), and names no screen", async () => {
        h.answers.user_reports = reports(banned());
        h.answers.profiles = [author(null, "banned")];
        const out = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(out.summary).toBe(noOp(keptStateSentence("banned", RESTORE_KEEPS_STATE.unknown)));
        expect(out.summary).not.toMatch(/superadmin|Restore account/);
      });

      it("keeps a ban or lift made between its read and its write", async () => {
        h.answers.admin_audit_log = [ok([freshRestrict(MINE_ID, T_MINE)])];
        h.answers.user_reports = reports(banned());
        h.answers.profiles = [author(T_MINE, "banned"), NONE];
        const out = await act("restore");
        expect(writesTo("profiles")).toHaveLength(1);
        expect(out.summary).toBe(noOp(keptBan(ACCOUNT.changedSince)));
        expect(h.audit).toHaveBeenCalledTimes(1);
      });

      it("leaves the report as it was when lifting the ban failed", async () => {
        h.answers.admin_audit_log = [ok([freshRestrict(MINE_ID, T_MINE)])];
        h.answers.user_reports = reports(banned());
        h.answers.profiles = [author(T_MINE, "banned"), BOOM];
        const out = await act("restore");
        expect(out.summary).toBe(
          `${nothingUndone(keptBan("lifting it failed"))} ${RESTORE_LEFT_REPORT}`,
        );
        expect(writesTo("user_reports")).toEqual([]);
      });

      it("clears a warning this report issued, only while the author is still just warned", async () => {
        h.answers.user_reports = reports(mine({ resolution_notes: "Warning issued — abuse" }));
        h.answers.profiles = [author(null, "warned"), ok()];
        const out = await act("restore");
        expect(out.summary).toBe("Warning cleared.");
        expect(writesTo("profiles").map((c) => c.ops)).toEqual([
          [
            ["update", { moderation_state: "active" }],
            ["eq", "id", "author"],
            ["eq", "moderation_state", "warned"],
            ["select", "id"],
          ],
        ]);
      });

      it("keeps a warning this report did not issue, or another report issued too", async () => {
        h.answers.user_reports = reports(mine());
        h.answers.profiles = [author(null, "warned")];
        h.answers.posts = [hiddenAt(null)];
        const notMine = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(notMine.summary).toBe(
          noOp(keptWarningSentence(RESTORE_KEEPS_WARNING.notThisReport)),
        );

        h.calls = [];
        h.answers.user_reports = reports(
          mine({ resolution_notes: "Warning issued" }),
          [],
          [row(OTHER_ID, "escalated", "Warning issued — x")],
        );
        h.answers.profiles = [author(null, "warned")];
        const shared = await act("restore");
        expect(writesTo("profiles")).toEqual([]);
        expect(shared.summary).toBe(
          noOp(keptSentence(keptWarning(RESTORE_KEEPS_WARNING.otherReport, [OTHER_ID]))),
        );
      });

      it("leaves the report as it was when clearing the warning failed", async () => {
        h.answers.user_reports = reports(mine({ resolution_notes: "Warning issued" }));
        h.answers.profiles = [author(null, "warned"), BOOM];
        const out = await act("restore");
        expect(out.summary).toBe(
          `${nothingUndone(keptWarningSentence("clearing it failed"))} ${RESTORE_LEFT_REPORT}`,
        );
        expect(writesTo("user_reports")).toEqual([]);
      });

      it("does not lift the author by id on a post report whose post was deleted for good", async () => {
        // no post reads: the report, the author's reports, then the guarded update
        const r = mine({ post_id: null });
        h.answers.user_reports = [ok([r]), ok([]), ok([{ id: r.id }])];
        h.answers.profiles = [author(T_LATER, "banned")];
        const out = await act("restore");
        expect(h.calls.some((c) => c.table === "posts")).toBe(false);
        expect(writesTo("profiles")).toEqual([]);
        expect(out.summary).toBe(noOp(keptBan(ACCOUNT.notThisReport)));
        expect(writesTo("user_reports")).toEqual([]);
      });
    });

    it("changes nothing when a list is cut short and the rest cannot be read, or a page has no count", async () => {
      const page = (rows: unknown[], count: number | null) => ({ data: rows, error: null, count });
      const banned = (over: Record<string, unknown> = {}) =>
        mine({ resolution_notes: "Account banned — abuse", ...over });
      for (const answers of [
        // the server says more rows match, then sends none
        [page([{ id: "a-1", ...freshRestrict(MINE_ID, T_MINE) }], 2), page([], 1)],
        // a page without a count
        [page([], null)],
        // a cut-short page whose last row has no id to read on from
        [page([freshRestrict(MINE_ID, T_MINE)], 2)],
      ]) {
        h.calls = [];
        h.audit.mockClear();
        h.answers.user_reports = reports(banned());
        h.answers.profiles = [author(T_MINE, "banned"), ok()];
        h.answers.posts = [hiddenAt(null)];
        h.answers.admin_audit_log = [...answers] as Result[];
        await expect(act("restore")).rejects.toThrow(RESTORE_READ_FAILED);
        expect(anyWrites()).toEqual([]);
        expect(h.audit).not.toHaveBeenCalled();
      }
    });

    describe("changes nothing when a read fails (fail closed)", () => {
      const READS = [
        ["the post", "posts", 0],
        ["the post's reports", "user_reports", 1],
        ["the author's profile", "profiles", 0],
        ["the author's reports", "user_reports", 2],
        ["the author's audit entries", "admin_audit_log", 0],
      ] as const;
      for (const [what, table, index] of READS) {
        it(`when reading ${what} fails`, async () => {
          const r = mine();
          // R2 about the same post was resolved without a re-hide; this report's own hide is still in place
          h.answers.user_reports = reports(r, [row(OTHER_ID, "resolved", "duplicate")]);
          h.answers.profiles = [author(T_LATER, "banned")];
          h.answers.posts = [hiddenAt(T_MINE)];
          h.answers.admin_audit_log = [ok([])];
          const failed = { data: null, error: { message: "timeout" } };
          if (table === "user_reports") h.answers.user_reports[index] = failed;
          else h.answers[table] = [failed];
          await expect(act("restore")).rejects.toThrow(RESTORE_READ_FAILED);
          expect(anyWrites()).toEqual([]);
          expect(h.audit).not.toHaveBeenCalled();
        });
      }
    });
  });

  it("Restore on any other kind of report runs the same rule: a user report lifts only its own ban", async () => {
    // owner decision (b): moderation.functions.restore.test.ts covers the user, game, reel and message paths
    const r = report({
      subject_type: "user",
      post_id: null,
      status: "resolved",
      resolution_notes: "Account banned — abuse",
      reviewed_at: T_MINE,
    });
    h.answers.user_reports = [ok([r]), ok([]), ok([{ id: r.id }])];
    h.answers.admin_audit_log = [ok([freshRestrict(r.id, T_MINE)])];
    h.answers.profiles = [
      ok([
        {
          id: "author",
          suspended_at: T_MINE,
          suspended_reason: "abuse",
          moderation_state: "banned",
        },
      ]),
      ok(),
    ];
    expect((await act("restore")).summary).toBe("Ban lifted.");
    expect(writesTo("profiles")[0].ops).toContainEqual(["eq", "suspended_at", T_MINE]);
  });

  it("acts on other kinds of report with the same guards (Suspend, Ban and Warn never overwrite or lower)", async () => {
    h.answers.user_reports = [
      { data: [report({ subject_type: "user", post_id: null })], error: null },
    ];
    h.answers.profiles = [ok()];
    expect((await act("ban")).summary).toBe("Account banned");
    expect(writesTo("profiles")[0].ops).toEqual([
      [
        "update",
        { suspended_at: expect.any(String), suspended_reason: "abuse", moderation_state: "banned" },
      ],
      ["eq", "id", "author"],
      ["is", "suspended_at", null],
      ["eq", "moderation_state", "active"],
      ["select", "id"],
    ]);
    // it records what it wrote, as on a post report: Restore undoes only that
    const at = (writesTo("profiles")[0].ops[0][1] as { suspended_at: string }).suspended_at;
    expect(auditCall().after).toEqual({
      summary: "Account banned",
      reportedUserId: "author",
      suspendedAt: at,
      moderationState: "banned",
      previousState: "active",
      fresh: true,
      actedAt: at,
    });
  });

  it("still acts on other reports while post_id does not exist", async () => {
    const { post_id: _gone, ...old } = report({ subject_type: "game", game_id: "g-1" });
    h.answers.user_reports = [
      { data: null, error: MISSING_POST_ID },
      { data: [old], error: null },
    ];
    h.answers.hosted_games = [ok([{ id: "g-1" }])];
    const out = await act("remove_content");
    expect(out.summary).toBe("Game hidden");
    expect(updatesOf("hosted_games")[0].where).toEqual(["id", "g-1"]);
    expect(h.calls.some((c) => c.table === "posts")).toBe(false);
  });
});
