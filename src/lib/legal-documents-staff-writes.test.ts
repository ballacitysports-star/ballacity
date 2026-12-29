import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The legal publishing writes' error handling and audit (findings F5, F6). Publish and unpublish stop on a failed read
 * of the version before the rpc, so their audit entries always name the version they changed; a version that is gone
 * is refused, and so are a publish of a version that is already published and an unpublish of one that is no longer
 * live (the rpc would change nothing). A publish of a version that was published and has since been replaced is refused
 * too, as the rpc would make it live again. A draft delete that removed no row (another admin published or deleted it
 * first, which the row policy skips without an error) is refused and audits nothing. A failed rpc or delete rejects and
 * audits nothing. A server function is its handler here.
 */

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const b = {
      middleware() {
        return b;
      },
      inputValidator(fn: (d: unknown) => unknown) {
        validate = fn;
        return b;
      },
      handler(fn: (ctx: { data: unknown; context: unknown }) => unknown) {
        return async (arg: { data: unknown; context: unknown }) =>
          fn({ data: validate(arg.data), context: arg.context });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: {} }));

const log = vi.hoisted(() => ({ entries: [] as Record<string, unknown>[] }));
vi.mock("@/lib/audit-log.server", () => ({
  logAdminAction: async (_admin: unknown, actorId: string, entry: Record<string, unknown>) => {
    log.entries.push({ actorId, ...entry });
    return { logged: true };
  },
}));

import {
  LEGAL_DRAFT_GONE,
  LEGAL_NOT_LIVE,
  LEGAL_VERSION_GONE,
  adminDeleteLegalDraft,
  adminPublishLegalDocument,
  adminUnpublishLegalDocument,
} from "@/lib/legal-documents.functions";
import { failureBehind } from "@/lib/error-report";

const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DOC = "11111111-1111-4111-8111-111111111111";
const TIMEOUT = { message: "canceling statement due to statement timeout" };

type Result = { data: unknown; error: { message: string } | null };
type Run = (arg: { data: unknown; context: unknown }) => Promise<unknown>;

const state = {
  /** The legal_documents rows the admin can read. */
  rows: [] as Record<string, unknown>[],
  readError: null as Result["error"],
  /** What the legal rpcs answer: they succeed unless this is set. */
  rpcError: null as Result["error"],
  /** What the delete answers: it removes the matching rows unless this is set. */
  deleteError: null as Result["error"],
  /** Every rpc other than has_role, and every delete, in order. */
  calls: [] as string[],
};

/** The admin's own client: has_role says admin; the legal rpcs succeed unless state.rpcError is set. */
function client() {
  return {
    rpc: vi.fn(async (name: string) => {
      if (name === "has_role") return { data: true, error: null };
      state.calls.push(name);
      return { data: null, error: state.rpcError };
    }),
    from: (_table: string) => {
      const filters: Record<string, unknown> = {};
      const q: Record<string, unknown> = {};
      q.eq = (c: string, v: unknown) => {
        filters[c] = v;
        return q;
      };
      q.is = (c: string, v: unknown) => {
        filters[c] = v;
        return q;
      };
      const matching = () =>
        state.rows.filter((r) => Object.entries(filters).every(([c, v]) => (r[c] ?? null) === v));
      q.select = (columns: string) => {
        q.maybeSingle = async (): Promise<Result> => {
          if (state.readError) return { data: null, error: state.readError };
          const [found] = matching();
          return {
            data: found ? Object.fromEntries(columns.split(", ").map((c) => [c, found[c]])) : null,
            error: null,
          };
        };
        return q;
      };
      q.delete = () => {
        state.calls.push("delete");
        const d: Record<string, unknown> = {};
        d.eq = (c: string, v: unknown) => {
          filters[c] = v;
          return d;
        };
        d.is = (c: string, v: unknown) => {
          filters[c] = v;
          return d;
        };
        d.select = async (): Promise<Result> => {
          if (state.deleteError) return { data: null, error: state.deleteError };
          // As the row policy does, a delete removes only the rows its filters match, without an error.
          const removed = matching();
          state.rows = state.rows.filter((r) => !removed.includes(r));
          return { data: removed.map((r) => ({ id: r.id })), error: null };
        };
        return d;
      };
      return q;
    },
  };
}

const call = (fn: unknown, data: unknown) =>
  (fn as Run)({ data, context: { userId: ADMIN, supabase: client() } });
const doc = (over: Record<string, unknown> = {}) => ({
  id: DOC,
  document_type: "terms",
  version: "2026-12-01",
  effective_date: "2026-12-01",
  requires_reacceptance: true,
  published: false,
  published_at: null,
  ...over,
});
const LIVE = { published: true, published_at: "2026-12-01T00:00:00Z" };
const RPC_REFUSED = { message: "Cannot publish an empty document" };

beforeEach(() => {
  state.rows = [doc()];
  state.readError = null;
  state.rpcError = null;
  state.deleteError = null;
  state.calls = [];
  log.entries = [];
});

describe("adminPublishLegalDocument", () => {
  it("publishes, then audits the version it published, as before", async () => {
    await expect(call(adminPublishLegalDocument, { id: DOC })).resolves.toEqual({ ok: true });
    expect(state.calls).toEqual(["publish_legal_document"]);
    expect(log.entries).toEqual([
      {
        actorId: ADMIN,
        action: "legal.publish",
        targetType: "legal_document",
        targetId: DOC,
        reason: null,
        before: undefined,
        after: {
          document_type: "terms",
          version: "2026-12-01",
          effective_date: "2026-12-01",
          requires_reacceptance: true,
        },
        metadata: { materialChange: true },
      },
    ]);
  });

  it("stops before the rpc on a failed read, in fixed words, and audits nothing", async () => {
    state.readError = TIMEOUT;
    const thrown = await call(adminPublishLegalDocument, { id: DOC }).catch((e: unknown) => e);
    expect((thrown as Error).message).toBe("Couldn't publish this legal document.");
    expect(failureBehind(thrown)).toEqual(TIMEOUT);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a version that no longer exists, before the rpc", async () => {
    state.rows = [];
    await expect(call(adminPublishLegalDocument, { id: DOC })).rejects.toThrow(LEGAL_VERSION_GONE);
    expect(LEGAL_VERSION_GONE).toBe("This version no longer exists.");
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a version another admin already published, before the rpc, with no second legal.publish entry", async () => {
    state.rows = [doc(LIVE)];
    await expect(call(adminPublishLegalDocument, { id: DOC })).rejects.toThrow(LEGAL_DRAFT_GONE);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a version that was published and has since been replaced, before the rpc, so it never goes live again", async () => {
    state.rows = [doc({ ...LIVE, published: false, archived_at: "2026-12-02T00:00:00Z" })];
    await expect(call(adminPublishLegalDocument, { id: DOC })).rejects.toThrow(LEGAL_DRAFT_GONE);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("still publishes a draft that was never published", async () => {
    state.rows = [doc({ published: false, published_at: null, archived_at: null })];
    await expect(call(adminPublishLegalDocument, { id: DOC })).resolves.toEqual({ ok: true });
    expect(state.calls).toEqual(["publish_legal_document"]);
    expect(log.entries).toEqual([expect.objectContaining({ action: "legal.publish" })]);
  });

  it("rejects when the rpc fails, and audits nothing", async () => {
    state.rpcError = RPC_REFUSED;
    await expect(call(adminPublishLegalDocument, { id: DOC })).rejects.toThrow();
    expect(state.calls).toEqual(["publish_legal_document"]);
    expect(log.entries).toEqual([]);
  });
});

describe("adminUnpublishLegalDocument", () => {
  beforeEach(() => {
    state.rows = [doc(LIVE)];
  });

  it("unpublishes, then audits the version it unpublished, as before", async () => {
    await expect(
      call(adminUnpublishLegalDocument, { id: DOC, reason: "Unpublished from admin" }),
    ).resolves.toEqual({ ok: true });
    expect(state.calls).toEqual(["unpublish_legal_document"]);
    expect(log.entries).toEqual([
      expect.objectContaining({
        action: "legal.unpublish",
        targetId: DOC,
        reason: "Unpublished from admin",
        before: { document_type: "terms", version: "2026-12-01", effective_date: "2026-12-01" },
      }),
    ]);
  });

  it("stops before the rpc on a failed read, in fixed words, and audits nothing", async () => {
    state.readError = TIMEOUT;
    const thrown = await call(adminUnpublishLegalDocument, { id: DOC }).catch((e: unknown) => e);
    expect((thrown as Error).message).toBe("Couldn't unpublish this legal document.");
    expect(failureBehind(thrown)).toEqual(TIMEOUT);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a version that no longer exists, before the rpc", async () => {
    state.rows = [];
    await expect(call(adminUnpublishLegalDocument, { id: DOC })).rejects.toThrow(
      LEGAL_VERSION_GONE,
    );
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a version that is no longer live (unpublished or replaced first), before the rpc, and audits nothing", async () => {
    state.rows = [doc({ ...LIVE, published: false, archived_at: "2026-12-02T00:00:00Z" })];
    await expect(call(adminUnpublishLegalDocument, { id: DOC })).rejects.toThrow(LEGAL_NOT_LIVE);
    expect(LEGAL_NOT_LIVE).toBe("This version is no longer live.");
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("rejects when the rpc fails, and audits nothing", async () => {
    state.rpcError = TIMEOUT;
    await expect(call(adminUnpublishLegalDocument, { id: DOC })).rejects.toThrow();
    expect(state.calls).toEqual(["unpublish_legal_document"]);
    expect(log.entries).toEqual([]);
  });
});

describe("adminDeleteLegalDraft", () => {
  it("deletes the draft, then audits it, as before", async () => {
    await expect(call(adminDeleteLegalDraft, { id: DOC })).resolves.toEqual({ ok: true });
    expect(state.rows).toEqual([]);
    expect(log.entries).toEqual([
      expect.objectContaining({
        action: "legal.draft_delete",
        targetId: DOC,
        before: { document_type: "terms", version: "2026-12-01", effective_date: "2026-12-01" },
      }),
    ]);
  });

  it("stops before the delete on a failed read, in fixed words, and audits nothing", async () => {
    state.readError = TIMEOUT;
    const thrown = await call(adminDeleteLegalDraft, { id: DOC }).catch((e: unknown) => e);
    expect((thrown as Error).message).toBe("Couldn't delete this draft.");
    expect(failureBehind(thrown)).toEqual(TIMEOUT);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("refuses a draft another admin published first (the delete removed no row), and audits nothing", async () => {
    state.rows = [doc({ published_at: "2026-12-01T00:00:00Z" })];
    await expect(call(adminDeleteLegalDraft, { id: DOC })).rejects.toThrow(LEGAL_DRAFT_GONE);
    expect(LEGAL_DRAFT_GONE).toBe("This draft was already published or deleted.");
    // The delete ran, matched nothing, and the published version is still there.
    expect(state.calls).toEqual(["delete"]);
    expect(state.rows).toHaveLength(1);
    expect(log.entries).toEqual([]);
  });

  it("refuses a draft that is already gone, without deleting or auditing", async () => {
    state.rows = [];
    await expect(call(adminDeleteLegalDraft, { id: DOC })).rejects.toThrow(LEGAL_DRAFT_GONE);
    expect(state.calls).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it("rejects when the delete fails, never as a draft already gone, and audits nothing", async () => {
    state.deleteError = TIMEOUT;
    const thrown = await call(adminDeleteLegalDraft, { id: DOC }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toBe(LEGAL_DRAFT_GONE);
    expect(state.calls).toEqual(["delete"]);
    expect(state.rows).toHaveLength(1);
    expect(log.entries).toEqual([]);
  });
});
