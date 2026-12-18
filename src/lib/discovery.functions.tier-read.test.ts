import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Query, type Row } from "@/lib/reel-safety-test-db";
import {
  DEFAULT_AI_FEATURES,
  DEFAULT_AI_LIMITS,
  DEFAULT_AI_PRICING,
  DEFAULT_AI_PROVIDER,
  type AiConfig,
} from "@/lib/ai/config";
import { DEFAULT_MONETIZATION_CONFIG } from "@/lib/monetization/config";
import { failureBehind } from "@/lib/error-report";

/**
 * A Discovery step when the superadmin's subscriptions can't be read. The tier is read before the step takes the
 * run's lock: a failed read throws the try-again error, with the failed read behind it for the server-function
 * reporter, and the run is left exactly as it was, so no page is fetched, used up or recorded. With the read
 * working, the step reads its page through the AI gate as before. The server function, the engine, the page
 * extraction, the gate and the tier lookup are the real ones; the superadmin check, the settings rows (billing on),
 * the page fetch and the AI provider are stood in, and the database is the in-memory stand-in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  config: null as unknown,
  fetchPage: vi.fn(),
  generate: vi.fn(),
  rpcs: [] as string[],
}));

// A server function is its handler here: the input is validated, then the handler runs as superadmin sa1.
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
        return (arg: { data: unknown }) =>
          fn({ data: validate(arg.data), context: { userId: "sa1", supabase: {} } });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/error-report-middleware", () => ({ serverFnRoute: () => "/discovery" }));
vi.mock("@/lib/superadmin.server", () => ({
  assertSuperadmin: async () => {},
  getAdmin: async () => h.db.client,
  writeAudit: async () => {},
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return h.db.client;
  },
}));
vi.mock("@/lib/ai/settings.server", () => ({ loadAiConfig: async () => h.config }));
vi.mock("@/lib/monetization/settings.server", () => ({
  MONETIZATION_SETTING_KEY: "monetization",
  invalidateMonetizationConfigCache: () => {},
  loadMonetizationConfig: async () => ({
    ...DEFAULT_MONETIZATION_CONFIG,
    access: { ...DEFAULT_MONETIZATION_CONFIG.access, platformFreeMode: false },
  }),
}));
vi.mock("@/lib/discovery/sources.server", () => ({
  firecrawlConfigured: () => false,
  searchWeb: async () => [],
  osmLeads: async () => [],
  fetchPage: (...args: unknown[]) => h.fetchPage(...args),
}));
vi.mock("@/lib/ai/gateway.server", () => ({
  createLovableGatewayProvider: () => ({
    name: "stub",
    generateStructured: (...args: unknown[]) => h.generate(...args),
  }),
}));

const { superadminDiscoveryStep } = await import("@/lib/discovery.functions");

const TRY_AGAIN = "Couldn't load this account's AI settings. Please try again.";
const RUN_ID = "00000000-0000-4000-8000-000000000001";
const PAGE_URL = "https://club.example/";

type Summary = { status: string; pagesDone: number; pagesLeft: number; stats: { errors: number } };
const step = () =>
  (superadminDiscoveryStep as unknown as (arg: { data: unknown }) => Promise<Summary>)({
    data: { runId: RUN_ID },
  });

/** A run with its lookups done and one page left to read. */
function run(): Row {
  return {
    id: RUN_ID,
    created_by: "sa1",
    area_id: "atlanta",
    types: ["team"],
    status: "running",
    tasks: [],
    pages: [{ url: PAGE_URL, source: "search", depth: 0 }],
    seen_hosts: ["club.example"],
    max_pages: 10,
    pages_done: 0,
    stats: {},
    log: [],
    error: null,
    lock_until: null,
    created_at: "2026-12-17T10:00:00.000Z",
    updated_at: "2026-12-17T10:00:00.000Z",
    finished_at: null,
  };
}

function setup() {
  h.db = fakeDb({ listing_discovery_runs: [run()], subscriptions: [] });
  h.rpcs = [];
  h.db.rpc = async (fn) => {
    h.rpcs.push(fn);
    if (fn === "age_cohort_of") return { data: "adult", error: null };
    if (fn === "child_features_locked") return { data: false, error: null };
    if (fn === "ai_analysis_allowed") return { data: true, error: null };
    if (fn === "ai_reserve_quota") return { data: { allowed: true, job_id: "job-1" }, error: null };
    return { data: null, error: { message: `rpc ${fn} not stubbed`, code: "X" } };
  };
  return h.db;
}
const failSubscriptionsRead = (q: Query) => q.table === "subscriptions" && q.action === "select";
const writes = () => h.db.queries.filter((q) => q.action !== "select");

beforeEach(() => {
  const config: AiConfig = {
    features: structuredClone(DEFAULT_AI_FEATURES),
    limits: structuredClone(DEFAULT_AI_LIMITS),
    provider: { ...DEFAULT_AI_PROVIDER },
    pricing: structuredClone(DEFAULT_AI_PRICING),
  };
  h.config = config;
  h.fetchPage.mockReset();
  h.fetchPage.mockImplementation(async (url: string) => ({
    ok: true,
    url,
    page: { title: "Club", description: "", jsonLd: [], text: "A club page." },
  }));
  h.generate.mockReset();
  h.generate.mockImplementation(async () => ({
    data: { pageKind: "other" },
    usage: { inputTokens: 1, outputTokens: 1 },
    model: "stub",
  }));
});

describe("a Discovery step when the subscriptions read fails", () => {
  it("throws the try-again error before taking the lock: no page is fetched, used up or recorded", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    const err = await step().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(TRY_AGAIN);
    // The server-function reporter files the failed read behind the words.
    expect(failureBehind(err)).toEqual({ message: "select subscriptions failed", code: "XX000" });
    expect(writes()).toEqual([]);
    expect(db.rows("listing_discovery_runs")).toEqual([run()]);
    expect(db.rows("listing_discovery_pages")).toEqual([]);
    expect(h.fetchPage).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.rpcs).not.toContain("ai_reserve_quota");
  });

  it("each try during the outage leaves the run as it was; once the read works the page is read", async () => {
    const db = setup();
    db.fail = failSubscriptionsRead;
    for (let i = 0; i < 3; i += 1) await expect(step()).rejects.toThrow(TRY_AGAIN);
    expect(writes()).toEqual([]);
    db.fail = () => false;
    expect(await step()).toMatchObject({ status: "done", pagesDone: 1, pagesLeft: 0 });
    expect(h.fetchPage).toHaveBeenCalledTimes(1);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(db.rows("listing_discovery_pages")).toMatchObject([
      { url: PAGE_URL, run_id: RUN_ID, outcome: "no-match" },
    ]);
  });
});

describe("a Discovery step when the subscriptions read answers, as before", () => {
  it("reads its page through the AI gate and records what it found", async () => {
    const db = setup();
    expect(await step()).toMatchObject({
      status: "done",
      pagesDone: 1,
      pagesLeft: 0,
      stats: { errors: 0, pagesRead: 1, aiCalls: 1 },
    });
    expect(h.fetchPage).toHaveBeenCalledWith(PAGE_URL, expect.anything());
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.rpcs).toContain("ai_reserve_quota");
    expect(db.rows("listing_discovery_pages")).toMatchObject([
      { url: PAGE_URL, run_id: RUN_ID, outcome: "no-match" },
    ]);
    expect(db.rows("listing_discovery_runs")[0]).toMatchObject({
      status: "done",
      pages_done: 1,
      lock_until: null,
    });
  });
});
