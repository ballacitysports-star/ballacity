import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorInsteadOf, failureBehind } from "@/lib/error-report";
import { isReportableServerFnError } from "@/lib/error-report-middleware";
import { AI_ERROR_MESSAGES, AiError } from "./errors";
import { withAiSession } from "./session.server";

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
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(updates).toHaveLength(3);
    for (const u of updates) {
      expect(u).toMatchObject({ table: "ai_generation_jobs", id: "job1" });
      expect(u).toHaveProperty("heartbeat_at");
      expect(u).not.toHaveProperty("status");
    }
    finish("ok");
    await expect(done).resolves.toBe("ok");
    expect(updates.at(-1)).toMatchObject({ status: "succeeded" });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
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

describe("a failure", () => {
  const database = new Error("permission denied for table highlight_reels");
  /** What reportServerFnError asks of an error a server function threw. */
  const reported = (error: unknown) => isReportableServerFnError(failureBehind(error));
  const failing = {
    "inside the work": (e: Error) => {
      fakeAdmin();
      return run(() => Promise.reject(e));
    },
    "in the gate": (e: Error) => {
      assertAiAllowed.mockRejectedValue(e);
      return run(async () => "ok");
    },
  };

  it.each(Object.entries(failing))(
    "of the database %s reaches the error reports, and the member reads only the AI's own words",
    async (_where, fail) => {
      // Also when the code that met it put words of its own in its place.
      for (const thrown of [database, errorInsteadOf(database, "Couldn't save the hold.")]) {
        const error = await fail(thrown).catch((e: unknown) => e);
        expect(error).toEqual(new Error(AI_ERROR_MESSAGES.PROVIDER_ERROR));
        expect(failureBehind(error)).toBe(database);
        expect(reported(error)).toBe(true);
      }
    },
  );

  it.each(Object.entries(failing))(
    "the AI layer names itself %s is an answer, not a report",
    async (_where, fail) => {
      const error = await fail(new AiError("QUOTA_EXCEEDED")).catch((e: unknown) => e);
      expect(error).toEqual(new Error(AI_ERROR_MESSAGES.QUOTA_EXCEEDED));
      expect(reported(error)).toBe(false);
    },
  );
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
