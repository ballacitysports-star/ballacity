import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_HEARTBEAT_MS, withAiSession } from "./session.server";

const { assertAiAllowed, reportServerError } = vi.hoisted(() => ({
  assertAiAllowed: vi.fn(),
  reportServerError: vi.fn(async (..._args: unknown[]) => {}),
}));
vi.mock("./gate.server", () => ({ assertAiAllowed }));
vi.mock("@/lib/error-report.server", () => ({ reportServerError }));

type Answer = { error: { message: string } | null };

/** Records each update of the job row and answers it with `answer`. */
function fakeAdmin(answer: () => Answer = () => ({ error: null })) {
  const updates: Record<string, unknown>[] = [];
  const admin = {
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => ({
        eq: async (_column: string, id: string) => {
          updates.push({ table, id, ...patch });
          return answer();
        },
      }),
    }),
  };
  assertAiAllowed.mockResolvedValue({ admin, jobId: "job1" });
  return updates;
}
const run = <T>(fn: () => Promise<T>) => withAiSession({ userId: "u1", feature: "reel_coach" }, fn);

beforeEach(() => {
  vi.useFakeTimers();
  reportServerError.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("withAiSession keeps its job's heartbeat moving", () => {
  it("every minute while the work runs, and not after it", async () => {
    const updates = fakeAdmin();
    let finish!: (v: string) => void;
    const done = run(() => new Promise<string>((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3);
    expect(updates).toHaveLength(3);
    for (const u of updates) {
      expect(u).toMatchObject({ table: "ai_generation_jobs", id: "job1" });
      expect(u).toHaveProperty("heartbeat_at");
      expect(u).not.toHaveProperty("status");
    }
    finish("ok");
    await expect(done).resolves.toBe("ok");
    expect(updates.at(-1)).toMatchObject({ status: "succeeded" });
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3);
    expect(updates).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("and stops when the work fails", async () => {
    const updates = fakeAdmin();
    await expect(run(() => Promise.reject(new Error("boom")))).rejects.toThrow();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: "failed" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a job that cannot be closed", () => {
  it.each([
    ["answers with an error", () => ({ error: { message: "timeout" } })],
    [
      "throws",
      () => {
        throw new Error("timeout");
      },
    ],
  ])(
    "is reported when the write %s, and the member still gets their result",
    async (_n, answer) => {
      fakeAdmin(answer as () => Answer);
      await expect(run(async () => "ok")).resolves.toBe("ok");
      expect(reportServerError).toHaveBeenCalledTimes(1);
      expect(String(reportServerError.mock.calls[0]![0])).toContain("AI job not closed: timeout");
    },
  );

  it("is not reported when the write works", async () => {
    fakeAdmin();
    await run(async () => "ok");
    expect(reportServerError).not.toHaveBeenCalled();
  });
});
