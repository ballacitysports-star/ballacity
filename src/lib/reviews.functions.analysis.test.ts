import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "@/lib/reel-safety-test-db";

/**
 * analyzeSubmittedReview, which the app calls once after a review posts, analyses a review once however often it is
 * asked to. The analysis and the summary after it use the reviewed person's AI allowance. The server function, the
 * analysis, the summary and the age check are the real ones; the AI session is stood in (`h.session` answers for the
 * gate) and the database is the in-memory stand-in.
 */
const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import("@/lib/reel-safety-test-db").fakeDb>,
  /** What the AI answers, or the gate's refusal, for each run of the reviewed person's allowance. */
  ai: vi.fn(),
  cohort: "adult",
}));

// A server function is its handler here: the input is validated, then the handler runs as the author, u1.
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
          fn({ data: validate(arg.data), context: { userId: "u1", supabase: h.db.client } });
      },
    };
    return b;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return h.db.client;
  },
}));
vi.mock("@/lib/ai/session.server", () => ({
  withAiSession: (
    input: { userId: string; feature: string },
    fn: (session: unknown) => Promise<unknown>,
  ) => fn({ input }),
}));
vi.mock("@/lib/ai/gate.server", () => ({
  runAiCall: async (session: { input: unknown }) => ({
    data: await h.ai(session.input),
    model: "m",
  }),
}));
vi.mock("@/lib/ai/moderation.server", () => ({
  moderateAiFields: async () => ({ blocked: [], review: [], unavailable: false }),
}));

const { analyzeSubmittedReview } = await import("@/lib/reviews.functions");
const analyse = () =>
  (analyzeSubmittedReview as unknown as (arg: { data: unknown }) => Promise<{ ok: boolean }>)({
    data: { reviewId: "r1" },
  });

const REVIEW = {
  id: "r1",
  reviewer_id: "u1",
  reviewee_id: "11111111-1111-4111-8111-111111111111",
  reviewee_kind: "player",
  rating: 5,
  title: null,
  body: "Great teammate, always on time.",
  flagged: false,
  is_private: false,
};
const ANALYSIS = { traits: ["onTime"], sentiment: 0.8 };
const SUMMARY = { summary: "A reliable teammate.", strengths: ["on time"], growth: [] };

function setup(review: Row = REVIEW, analysed: Row[] = []) {
  h.db = fakeDb(
    { reviews: [review], review_ai_analysis: analysed },
    {
      review_ai_analysis: ["review_id"],
      reputation_insights: ["reviewee_id", "reviewee_kind"],
    },
  );
  h.db.rpc = async (fn, args) => {
    if (fn === "age_cohort_of") return { data: h.cohort, error: null };
    if (fn === "publishable_review_ids")
      return { data: (args as { _ids: string[] })._ids, error: null };
    return { data: null, error: { message: `rpc ${fn} not stubbed`, code: "X" } };
  };
  return h.db;
}
const analyses = () => h.db.rows("review_ai_analysis");

beforeEach(() => {
  h.cohort = "adult";
  h.ai.mockReset();
  // The summary's instructions ask for one; the analysis' do not.
  h.ai.mockImplementationOnce(async () => ANALYSIS).mockImplementation(async () => SUMMARY);
});

describe("a review's analysis", () => {
  it("is made once, with the summary after it, on the reviewed person's allowance", async () => {
    setup();
    expect(await analyse()).toEqual({ ok: true });
    expect(analyses()).toEqual([
      expect.objectContaining({ review_id: "r1", traits: ["onTime"], mismatch: false, model: "m" }),
    ]);
    expect(h.db.rows("reputation_insights")).toEqual([
      expect.objectContaining({ summary: SUMMARY.summary, review_count: 1 }),
    ]);
    expect(h.ai.mock.calls).toEqual([
      [expect.objectContaining({ userId: REVIEW.reviewee_id, feature: "review_insights" })],
      [expect.objectContaining({ userId: REVIEW.reviewee_id, feature: "review_insights" })],
    ]);
  });

  it("is not made again when it is asked for again, nor is the summary", async () => {
    setup();
    await analyse();
    h.db.tables["reputation_insights"] = [];
    const before = structuredClone(analyses());
    for (let i = 0; i < 3; i++) expect(await analyse()).toEqual({ ok: false });
    expect(h.ai).toHaveBeenCalledTimes(2);
    expect(analyses()).toEqual(before);
  });

  it("is made once when it is asked for several times at the same moment", async () => {
    setup();
    const answers = await Promise.all([analyse(), analyse(), analyse()]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
    expect(h.ai).toHaveBeenCalledTimes(2);
    expect(analyses()).toHaveLength(1);
  });

  it("that failed or was refused is not tried again, and the review counts as one never analysed", async () => {
    setup();
    h.ai.mockReset();
    h.ai
      .mockRejectedValueOnce(new Error("AI couldn't finish that. Please try again."))
      .mockImplementation(async () => SUMMARY);
    // The summary doesn't need the analysis, and this review asks for it only now.
    expect(await analyse()).toEqual({ ok: true });
    expect(h.db.rows("reputation_insights")).toEqual([
      expect.objectContaining({ summary: SUMMARY.summary, review_count: 1 }),
    ]);
    expect(await analyse()).toEqual({ ok: false });
    expect(h.ai).toHaveBeenCalledTimes(2);
    // No traits, no mismatch and no model: the database's defaults.
    expect(analyses()).toEqual([{ id: expect.any(String), review_id: "r1" }]);
  });

  it("is left for later when it can't be noted that the review was taken up", async () => {
    const db = setup();
    db.fail = (q) => q.table === "review_ai_analysis" && q.action === "insert";
    expect(await analyse()).toEqual({ ok: false });
    expect(h.ai).not.toHaveBeenCalled();
    db.fail = () => false;
    expect(await analyse()).toEqual({ ok: true });
  });

  it.each([
    ["held for screening", { flagged: true }],
    ["private", { is_private: true }],
    ["someone else's", { reviewer_id: "u2" }],
  ])("is not made for a review that is %s, which is not taken up either", async (_name, change) => {
    setup({ ...REVIEW, ...change });
    expect(await analyse()).toEqual({ ok: false });
    expect(h.ai).not.toHaveBeenCalled();
    expect(analyses()).toEqual([]);
  });

  it("is not made about a person who is not a confirmed adult, and nothing is noted about them", async () => {
    h.cohort = "teen_16_17";
    setup();
    expect(await analyse()).toEqual({ ok: false });
    expect(h.ai).not.toHaveBeenCalled();
    expect(analyses()).toEqual([]);
  });
});
