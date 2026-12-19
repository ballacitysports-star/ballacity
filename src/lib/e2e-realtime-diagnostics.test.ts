import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHROMIUM_NET_ERRORS,
  FrameLog,
  MAX_CHANNEL_EVENTS,
  MAX_FRAME_EVENTS,
  MAX_WRITES,
  OBSERVERS,
  OBSERVER_VERDICTS,
  SIGNALS,
  SKIP_REASONS,
  VERDICTS,
  WATCHED_CHANNELS,
  WriteLog,
  answeredRead,
  channelFacts,
  channelKind,
  classify,
  classifyFrame,
  codeText,
  count,
  expectedJoined,
  formatProbeRead,
  formatRead,
  formatStepReport,
  guardLines,
  httpStatus,
  isRealtimeSocketUrl,
  isoTime,
  ms,
  observerState,
  observerVerdict,
  offset,
  parseJoinedBody,
  parseRowBody,
  participantWrite,
  pgCode,
  pgCodeFromBody,
  requestError,
  requestErrorWord,
  rosterHeaderCapacity,
  rosterHeaderCount,
  rosterReadFailure,
  signedOffset,
  withChannel,
  word,
  type ChannelEvent,
  type ChannelHealth,
  type WatchedChannel,
  type FrameWindow,
  type HttpRead,
  type ObserverReading,
  type StepReport,
  type WriteRecord,
} from "../../e2e/helpers/realtime-diagnostics-core";

/**
 * Tests of the failure-only diagnostics of the realtime roster-count specs
 * (e2e/helpers/realtime-diagnostics-core.ts), part 1: what may be printed (counts, statuses,
 * codes, ms, ISO times and fixed words only), and how frames, B's writes and database reads are
 * reduced to those values (for an own-channel participant change of another game, through to the
 * classification: it is never the change reaching A). The report and its classification are in
 * e2e-realtime-diagnostics-report.test.ts, the step runner in e2e-realtime-diagnostics-step.test.ts,
 * and the specs and helpers read as source in e2e-realtime-diagnostics-source.test.ts.
 * No browser, no network, no Supabase project.
 */

const REF = "abcdefghijklmnopqrst";
const BACKEND = `https://${REF}.supabase.co`;
const UUID = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzZjJiOGMxZSIsInJvbGUiOiJhdXRoZW50aWNhdGVkIn0.c2lnbmF0dXJl";
const EMAIL = "fixture.player@example.com";
const TITLE = "Saturday Sunrise Hoops at Riverside";
const GAME = "g1";
/** Every way a forbidden value could show in printed text. */
function expectClean(text: string) {
  expect(text).not.toContain(UUID);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  expect(text).not.toContain("eyJ");
  expect(text).not.toContain("@");
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain("Sunrise");
  expect(text).not.toContain("Riverside");
  expect(text).not.toContain(REF);
  expect(text).not.toMatch(/supabase\.(co|in)/i);
  expect(text).not.toContain("://");
  expect(text).not.toMatch(/apikey|access_token|bearer/i);
  expect(text).not.toMatch(/\bg1\b/);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("printed values", () => {
  it("prints a PostgREST or Postgres code only when it matches the strict pattern", () => {
    for (const ok of [
      "PGRST003",
      "PGRST116",
      "PT402",
      "23505",
      "22P02",
      "57014",
      "42501",
      "40P01",
      "0A000",
      "P0001",
      "XX000",
      "HV000",
      "F0000",
      "72000",
    ])
      expect(pgCode(ok)).toBe(ok);
    for (const odd of [
      UUID,
      JWT,
      EMAIL,
      TITLE,
      BACKEND,
      `${REF}.supabase.co`,
      "pgrst003",
      "PGRST03",
      "PGRST0033",
      "2350",
      "235055",
      "ABCDE",
      // Five digits and capitals, but no Postgres class: a name or a word, not a code.
      "9ZZZZ",
      "1JOHN",
      "19999",
      "60000",
      "ZZ000",
      "PT40",
      "23505 ",
      " 23505",
      "23505\n",
      42501,
      {},
    ])
      expect(pgCode(odd)).toBe("other");
    expect(pgCode(undefined)).toBe("none");
    expect(pgCode(null)).toBe("none");
    expect(pgCode("")).toBe("none");
  });

  it("keeps only the code of an error body, never the body", () => {
    const body = JSON.stringify({
      code: "23505",
      message: `duplicate key for ${EMAIL}`,
      details: `Key (game_id, user_id)=(${GAME}, ${UUID}) already exists.`,
      hint: null,
    });
    expect(pgCodeFromBody(body)).toBe("23505");
    expect(pgCodeFromBody(JSON.stringify({ code: UUID, message: TITLE }))).toBe("other");
    expect(pgCodeFromBody(JSON.stringify({ message: EMAIL }))).toBe("none");
    expect(pgCodeFromBody(JSON.stringify([{ code: "23505" }]))).toBe("none");
    expect(pgCodeFromBody(`<html>${BACKEND}</html>`)).toBe("unreadable");
    expect(pgCodeFromBody("")).toBe("none");
    expect(pgCodeFromBody(undefined)).toBe("none");
  });

  it("codeText keeps a code or one of its own words, nothing else", () => {
    for (const w of ["none", "unreadable", "other", "not read", "PGRST003"])
      expect(codeText(w)).toBe(w);
    expect(codeText(UUID)).toBe("other");
    expect(codeText(null)).toBe("none");
  });

  it("reduces an answered request to its status and a parsed value or code, never its body", () => {
    const rows = JSON.stringify([{ id: UUID, user: EMAIL }]);
    expect(answeredRead(200, true, rows, 85, parseRowBody)).toEqual({
      outcome: "ok",
      status: 200,
      ms: 85,
      value: "present",
    });
    const error = JSON.stringify({ code: "PGRST301", message: `JWT expired for ${EMAIL} ${UUID}` });
    expect(answeredRead(401, false, error, 12, parseRowBody)).toEqual({
      outcome: "http-error",
      status: 401,
      ms: 12,
      code: "PGRST301",
    });
    expect(answeredRead(502, false, `<html>${BACKEND}</html>`, 3, parseRowBody)).toEqual({
      outcome: "http-error",
      status: 502,
      ms: 3,
      code: "unreadable",
    });
  });

  it("onRosterInDb's failure is fixed text in every shape: status and code, body, timeout, error word", () => {
    const fail = (read: HttpRead<"present" | "absent" | "unreadable">) => rosterReadFailure(read);
    expect(fail({ outcome: "ok", status: 200, ms: 85, value: "present" })).toBeNull();
    expect(fail({ outcome: "ok", status: 200, ms: 85, value: "absent" })).toBeNull();
    // A 2xx answer whose body is not the rows: no JSON parse error (which quotes the body) reaches it.
    expect(fail(answeredRead(200, true, `<html>${EMAIL} ${UUID}</html>`, 85, parseRowBody))).toBe(
      "roster read failed: HTTP 200, body unreadable",
    );
    expect(
      fail(
        answeredRead(
          401,
          false,
          JSON.stringify({ code: "PGRST301", message: `JWT expired for ${EMAIL}` }),
          9,
          parseRowBody,
        ),
      ),
    ).toBe("roster read failed: HTTP 401, code PGRST301");
    expect(fail(answeredRead(503, false, "upstream timed out", 9, parseRowBody))).toBe(
      "roster read failed: HTTP 503, code unreadable",
    );
    expect(fail({ outcome: "http-error", status: 0, ms: 1, code: JWT })).toBe(
      "roster read failed: HTTP unreadable, code other",
    );
    // A request that threw: Playwright's message carries its call log (URL, user id, apikey, JWT).
    const callLog =
      `apiRequestContext.get: Timeout 30000ms exceeded.\nCall log:\n  - → GET ${BACKEND}/rest/v1/` +
      `game_participants?select=id&game_id=eq.${GAME}&user_id=eq.${UUID}\n  - apikey: ${JWT}\n` +
      `  - authorization: Bearer ${JWT}`;
    expect(fail(requestError(callLog, true, 30_000))).toBe(
      "roster read failed: timed out after 30000 ms",
    );
    expect(
      fail(requestError(callLog.replace("Timeout 30000ms exceeded.", "read ECONNRESET"), false, 7)),
    ).toBe("roster read failed: ECONNRESET after 7 ms");
    expect(
      fail(
        requestError(
          callLog.replace("Timeout 30000ms exceeded.", "net::ERR_CONNECTION_RESET"),
          false,
          7,
        ),
      ),
    ).toBe("roster read failed: net::err_connection_reset after 7 ms");
    expect(fail({ outcome: "skipped", reason: "no session" })).toBe(
      "roster read failed: unreadable",
    );
    expect(fail({ outcome: EMAIL } as never)).toBe("roster read failed: unreadable");
    for (const read of [
      requestError<"present" | "absent" | "unreadable">(callLog, true, 30_000),
      requestError<"present" | "absent" | "unreadable">(
        callLog.replace("Timeout 30000ms exceeded.", "socket hang up"),
        false,
        7,
      ),
      answeredRead(400, false, JSON.stringify({ code: EMAIL, message: TITLE }), 1, parseRowBody),
    ])
      expectClean(fail(read)!);
  });

  it("prints counts, durations, offsets and statuses as digits or 'unreadable'", () => {
    expect(count(3)).toBe("3");
    expect(count(0)).toBe("0");
    for (const bad of [-1, 1.5, NaN, Infinity, 2_000_000, "3", null, UUID])
      expect(count(bad)).toBe("unreadable");
    expect(ms(85.4)).toBe("85 ms");
    for (const bad of [-1, NaN, Infinity, "85", 100_000_000]) expect(ms(bad)).toBe("unreadable");
    expect(offset(2140)).toBe("+2140 ms");
    expect(offset(-5)).toBe("+0 ms");
    expect(offset("1")).toBe("unreadable");
    expect(signedOffset(2140.4)).toBe("+2140 ms");
    expect(signedOffset(-98_000)).toBe("-98000 ms");
    expect(signedOffset(-0.2)).toBe("+0 ms");
    for (const bad of [NaN, Infinity, -100_000_000, "5", null])
      expect(signedOffset(bad)).toBe("unreadable");
    expect(httpStatus(204)).toBe("HTTP 204");
    for (const bad of [0, 99, 600, 204.5, "204", null])
      expect(httpStatus(bad)).toBe("HTTP unreadable");
  });

  it("prints a commit timestamp as an ISO time in UTC, or 'unreadable'", () => {
    expect(isoTime("2026-12-17T01:45:20.123Z")).toBe("2026-12-17T01:45:20.123Z");
    expect(isoTime("2026-12-17T01:45:20.123456+00:00")).toBe("2026-12-17T01:45:20.123Z");
    expect(isoTime("2026-12-17 01:45:20+00")).toBe("2026-12-17T01:45:20.000Z");
    expect(isoTime("2026-12-17T02:45:20.5+0100")).toBe("2026-12-17T01:45:20.500Z");
    for (const bad of [TITLE, UUID, "2026-12-17", "2026-12-17T01:45:20", "2026-13-45T99:99:99Z", 1])
      expect(isoTime(bad)).toBe("unreadable");
    // A time that does not exist is not rolled over into a plausible one.
    for (const impossible of [
      "2026-02-30T00:00:00Z",
      "2026-02-29T12:00:00Z",
      "2026-04-31T00:00:00+00:00",
      "2026-12-17T24:00:00Z",
      "2026-12-17T23:60:00Z",
      "2026-12-17T23:59:60Z",
      "2026-00-10T00:00:00Z",
      "2026-12-00T00:00:00Z",
    ])
      expect(isoTime(impossible), impossible).toBe("unreadable");
    expect(isoTime("2028-02-29T12:00:00Z")).toBe("2028-02-29T12:00:00.000Z");
    expect(isoTime("2026-12-31T23:30:00-01:00")).toBe("2027-01-01T00:30:00.000Z");
  });

  it("names a failed request with a fixed word, never its message", () => {
    expect(requestErrorWord("net::ERR_CONNECTION_RESET at " + BACKEND)).toBe(
      "net::err_connection_reset",
    );
    expect(requestErrorWord("net::ERR_HTTP2_PROTOCOL_ERROR")).toBe("net::err_http2_protocol_error");
    // Only Chromium codes from the fixed list print: any other run after net::ERR_ is net::err_other.
    for (const odd of [
      "net::ERR_johnsmith",
      "net::err_maria_lopez",
      "net::ERR_Riverside_Courts",
      "net::ERR_X@user.example.com",
      "net::ERR_Connection_Reset",
      "net::ERR_CONNECTION_RESETS",
      `net::ERR_${UUID}`,
      `net::err_${REF}`,
      "net::ERR_",
    ])
      expect(requestErrorWord(odd), odd).toBe("net::err_other");
    // Every listed code prints as itself, the word read again stays the same, and the guard keeps it.
    for (const code of CHROMIUM_NET_ERRORS) {
      const printed = requestErrorWord(`net::ERR_${code} at ${BACKEND}`);
      expect(printed).toBe(`net::err_${code.toLowerCase()}`);
      expect(requestErrorWord(printed)).toBe(printed);
      expect(guardLines([`failed (${printed})`])).toBe(`failed (${printed})`);
    }
    expect(requestErrorWord("net::err_other")).toBe("net::err_other");
    expect(requestErrorWord(`read ECONNRESET ${UUID}`)).toBe("ECONNRESET");
    expect(requestErrorWord(`getaddrinfo ENOTFOUND ${REF}.supabase.co`)).toBe("ENOTFOUND");
    expect(requestErrorWord(`socket hang up ${BACKEND}/rest/v1?apikey=${JWT}`)).toBe("failed");
    expect(requestErrorWord(undefined)).toBe("failed");
    expect(requestError("apiRequestContext.get: Timeout 2500ms exceeded.", false, 2500)).toEqual({
      outcome: "timeout",
      ms: 2500,
    });
    expect(requestError("Request timed out after 2500ms", false, 2500).outcome).toBe("timeout");
    expect(requestError(`connect ECONNREFUSED ${BACKEND}`, false, 3)).toEqual({
      outcome: "failed",
      ms: 3,
      error: "ECONNREFUSED",
    });
    expect(requestError("anything", true, 9).outcome).toBe("timeout");
  });

  it("prints a word only from its fixed list", () => {
    expect(word("ok", ["ok", "error"] as const)).toBe("ok");
    expect(word(EMAIL, ["ok", "error"] as const)).toBe("other");
    expect(word(undefined, ["ok"] as const)).toBe("other");
  });

  it("formats every outcome of a read", () => {
    const value = (v: number) => `joined ${v}`;
    expect(formatRead({ outcome: "ok", status: 200, ms: 85, value: 1 }, value)).toBe(
      "HTTP 200 in 85 ms, joined 1",
    );
    expect(formatRead({ outcome: "ok", status: 200, ms: 85, value: null })).toBe(
      "HTTP 200 in 85 ms",
    );
    expect(formatRead({ outcome: "http-error", status: 503, ms: 30, code: "PGRST003" })).toBe(
      "HTTP 503 code PGRST003 in 30 ms",
    );
    expect(formatRead({ outcome: "http-error", status: 400, ms: 30, code: UUID })).toBe(
      "HTTP 400 code other in 30 ms",
    );
    expect(formatRead({ outcome: "timeout", ms: 2500 })).toBe("timed out after 2500 ms");
    expect(formatRead({ outcome: "failed", ms: 4, error: `ECONNRESET ${BACKEND}` })).toBe(
      "failed (ECONNRESET) after 4 ms",
    );
    expect(formatRead({ outcome: "skipped", reason: "no session" })).toBe("skipped (no session)");
    expect(formatRead({ outcome: "skipped", reason: EMAIL } as unknown as HttpRead<null>)).toBe(
      "skipped (other)",
    );
    expect(formatRead({ outcome: "weird" } as unknown as HttpRead<null>)).toBe("unreadable");
    // A probe read: the same, or a read not answered (possibly not yet sent) within a bound the
    // budget cut below PROBE_MS, which is neither a skip nor a timeout.
    expect(formatProbeRead({ outcome: "cut", ms: 1_500 })).toBe(
      "not answered within its cut bound of 1500 ms (cut short by the time bound)",
    );
    expect(formatProbeRead({ outcome: "cut", ms: EMAIL as never })).toBe(
      "not answered within its cut bound of unreadable (cut short by the time bound)",
    );
    expect(formatProbeRead({ outcome: "timeout", ms: 3_000 })).toBe("timed out after 3000 ms");
    expect(formatProbeRead({ outcome: "ok", status: 200, ms: 40, value: null })).toBe(
      "HTTP 200 in 40 ms",
    );
    // A skip is a request that was not sent (or, "stopped", a DB read not waited for).
    expect(SKIP_REASONS).toEqual([
      "no session",
      "no backend configured",
      "stopped",
      "previous read in flight",
    ]);
  });

  it("reads the roster header's count and capacity", () => {
    expect(rosterHeaderCount("Roster (3/10)")).toBe(3);
    expect(rosterHeaderCount("Roster (0/12) · 2 waitlisted")).toBe(0);
    expect(rosterHeaderCount("Roster · 3 / 10")).toBeNull();
    expect(rosterHeaderCount(null)).toBeNull();
    expect(rosterHeaderCapacity("Roster (3/10)")).toBe(10);
    expect(rosterHeaderCapacity("Roster (0/12) · 2 waitlisted")).toBe(12);
    expect(rosterHeaderCapacity("Roster · 3 / 10")).toBeNull();
    expect(rosterHeaderCapacity(undefined)).toBeNull();
  });

  it("guards every printed line with cleanText, keeping each sub-line's indent", () => {
    // A backend that is not a Supabase project: only the configured host tells the guard about it.
    vi.stubEnv("VITE_SUPABASE_URL", "https://API.Example-Backend.dev:8443");
    expect(
      guardLines([
        "first api.example-backend.dev:8443/rest/v1 x",
        "  sub API.Example-Backend.dev",
        "plain words",
        `token ${JWT}`,
        `mail ${EMAIL}`,
        `id ${UUID}`,
        "    deeper line",
      ]).split("\n"),
    ).toEqual([
      "first (…) x",
      "    sub (…)",
      "  plain words",
      "  token (…)",
      "  mail (…)",
      "  id (…)",
      "      deeper line",
    ]);
  });
});

describe("database truth", () => {
  it("reduces hosted_games' answer to the joined count", () => {
    expect(parseJoinedBody(JSON.stringify([{ joined: 4 }]))).toBe(4);
    expect(parseJoinedBody("[]")).toBe("no row");
    expect(parseJoinedBody(JSON.stringify([{ joined: TITLE }]))).toBe("unreadable");
    expect(parseJoinedBody(JSON.stringify([{ joined: -1 }]))).toBe("unreadable");
    expect(parseJoinedBody(JSON.stringify({ code: "PGRST116" }))).toBe("unreadable");
    expect(parseJoinedBody("not json")).toBe("unreadable");
  });

  it("reduces game_participants' answer to whether the row is there", () => {
    expect(parseRowBody(JSON.stringify([{ id: UUID }]))).toBe("present");
    expect(parseRowBody("[]")).toBe("absent");
    expect(parseRowBody("{}")).toBe("unreadable");
    expect(parseRowBody("")).toBe("unreadable");
  });
});

describe("B's writes", () => {
  it("recognises a game_participants POST or DELETE on the backend only", () => {
    const url = `${BACKEND}/rest/v1/game_participants?game_id=eq.${GAME}&user_id=eq.${UUID}`;
    expect(participantWrite(url, "POST", BACKEND)).toBe("POST");
    expect(participantWrite(url, "DELETE", BACKEND)).toBe("DELETE");
    expect(participantWrite(url, "GET", BACKEND)).toBeNull();
    expect(participantWrite(url, "PATCH", BACKEND)).toBeNull();
    expect(participantWrite(`${BACKEND}/rest/v1/hosted_games`, "POST", BACKEND)).toBeNull();
    expect(
      participantWrite(`${BACKEND}/rest/v1/rpc/game_participants`, "POST", BACKEND),
    ).toBeNull();
    expect(
      participantWrite("http://localhost:8080/rest/v1/game_participants", "POST", BACKEND),
    ).toBeNull();
    expect(
      participantWrite(
        "http://127.0.0.1:54321/rest/v1/game_participants",
        "DELETE",
        "http://127.0.0.1:54321",
      ),
    ).toBe("DELETE");
    expect(participantWrite(url, "POST", null)).toBe("POST");
    expect(participantWrite("not a url", "POST", BACKEND)).toBeNull();
  });

  it("keeps method, times, status, code and error word, at most MAX_WRITES", async () => {
    let t = 1_000;
    const log = new WriteLog(() => t, 1_000);
    const a = {};
    const b = {};
    const c = {};
    const d = {};
    t = 3_200;
    log.start(a, "DELETE");
    t = 3_300;
    log.answer(a, 204);
    log.finish(a);
    t = 3_400;
    log.start(b, "DELETE");
    t = 3_500;
    log.answer(b, 503);
    log.code(b, Promise.resolve("PGRST003"));
    log.finish(b);
    t = 3_600;
    log.start(c, "POST");
    t = 3_650;
    log.fail(
      c,
      `net::ERR_CONNECTION_RESET ${BACKEND}/rest/v1/game_participants?user_id=eq.${UUID}`,
    );
    log.finish(c); // a failed request is not finished again
    log.start(d, "POST");
    log.answer(d, 409);
    log.code(d, Promise.resolve(UUID));
    expect(log.has(a)).toBe(true);
    expect(log.has({})).toBe(false);
    await log.settle();
    const records = log.snapshot().records;
    expect(records).toEqual<WriteRecord[]>([
      { method: "DELETE", startMs: 2200, durationMs: 100, status: 204, code: null, error: null },
      {
        method: "DELETE",
        startMs: 2400,
        durationMs: 100,
        status: 503,
        code: "PGRST003",
        error: null,
      },
      {
        method: "POST",
        startMs: 2600,
        durationMs: 50,
        status: null,
        code: null,
        error: "net::err_connection_reset",
      },
      { method: "POST", startMs: 2650, durationMs: null, status: 409, code: "other", error: null },
    ]);
    expectClean(JSON.stringify(records));

    const full = new WriteLog(() => 0, 0);
    for (let i = 0; i < MAX_WRITES + 3; i++) full.start({}, "DELETE");
    expect(full.snapshot().records).toHaveLength(MAX_WRITES);
    expect(full.snapshot().dropped).toBe(3);
  });

  it("marks a code that could not be read, and settle() waits for the reads", async () => {
    const log = new WriteLog(() => 0, 0);
    const k = {};
    log.start(k, "POST");
    log.answer(k, 500);
    let release!: (v: string) => void;
    log.code(k, new Promise<string>((r) => (release = r)));
    const other = {};
    log.start(other, "POST");
    log.code(other, Promise.reject(new Error(BACKEND)));
    let settled = false;
    const s = log.settle().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    release("unreadable");
    await s;
    expect(log.snapshot().records.map((r) => r.code)).toEqual(["unreadable", "unreadable"]);
  });
});

describe("frames", () => {
  const frame = (topic: string, event: string, payload: unknown) =>
    JSON.stringify(["3", null, topic, event, payload]);
  const update = (id: string, joined: unknown, commit: unknown = "2026-12-17T01:45:20.123Z") =>
    frame("realtime:hosted_games:all", "postgres_changes", {
      ids: [77],
      data: {
        schema: "public",
        table: "hosted_games",
        type: "UPDATE",
        commit_timestamp: commit,
        columns: [{ name: "title", type: "text" }],
        record: { id, joined, title: TITLE, host_id: UUID, contact: EMAIL },
        old_record: { id, joined: 0, title: TITLE },
        errors: null,
      },
    });

  it("reduces a frame to typed values, never its payload", () => {
    const e = classifyFrame(update(GAME, 2), GAME);
    expect(e).toEqual({ kind: "update", commit: "2026-12-17T01:45:20.123Z", joined: 2 });
    expect(JSON.stringify(e)).not.toContain("Sunrise");
    expect(classifyFrame(update(GAME, TITLE, TITLE), GAME)).toEqual({
      kind: "update",
      commit: "unreadable",
      joined: null,
    });
    expect(classifyFrame(update("g2", 1), GAME)).toEqual({ kind: "other-hosted" });
    const insert = frame("realtime:hosted_games:all:2", "postgres_changes", {
      data: { table: "hosted_games", type: "INSERT", record: { id: GAME } },
    });
    expect(classifyFrame(insert, GAME)).toEqual({ kind: "other-hosted" });
    const own = frame(`realtime:game_participants:me:${UUID}`, "postgres_changes", {
      data: { table: "game_participants", type: "DELETE", old_record: { id: UUID } },
    });
    expect(classifyFrame(own, GAME)).toEqual({
      kind: "participant",
      type: "DELETE",
      channel: "own participants",
      game: "unknown",
    });
    const roster = frame(`realtime:game_participants:roster:${GAME}`, "postgres_changes", {
      data: { table: "game_participants", eventType: "INSERT", record: { user_id: UUID } },
    });
    expect(classifyFrame(roster, GAME)).toEqual({
      kind: "participant",
      type: "INSERT",
      channel: "roster participants",
      game: "unknown",
    });
    const odd = frame("realtime:x", "postgres_changes", {
      data: { table: "game_participants", type: EMAIL },
    });
    expect(classifyFrame(odd, GAME)).toEqual({
      kind: "participant",
      type: "other",
      channel: "other",
      game: "unknown",
    });
    expect(
      classifyFrame(frame("realtime:x", "postgres_changes", { data: { table: "posts" } }), GAME),
    ).toEqual({ kind: "ignored" });
  });

  it("keeps phx_close, phx_error, error replies and system frames as fixed words", () => {
    const topic = "realtime:hosted_games:all";
    expect(classifyFrame(frame(topic, "phx_close", {}), GAME)).toEqual({
      kind: "close",
      channel: "hosted_games",
    });
    expect(classifyFrame(frame(topic, "phx_error", { reason: UUID }), GAME)).toEqual({
      kind: "error",
      channel: "hosted_games",
    });
    expect(
      classifyFrame(frame("phoenix", "phx_reply", { status: "ok", response: {} }), GAME),
    ).toEqual({
      kind: "ignored",
    });
    expect(
      classifyFrame(
        frame(topic, "phx_reply", { status: "error", response: { reason: EMAIL } }),
        GAME,
      ),
    ).toEqual({ kind: "reply-error", channel: "hosted_games", status: "error" });
    expect(classifyFrame(frame(topic, "phx_reply", { status: JWT }), GAME)).toEqual({
      kind: "reply-error",
      channel: "hosted_games",
      status: "other",
    });
    // The reply to a join (its ref is the join ref) is realtime-js's SUBSCRIBED (or its error).
    const joinReply = (status: unknown, ref = "4") =>
      JSON.stringify(["4", ref, topic, "phx_reply", { status, response: { reason: EMAIL } }]);
    expect(classifyFrame(joinReply("ok"), GAME)).toEqual({
      kind: "join-reply",
      channel: "hosted_games",
      status: "ok",
    });
    expect(classifyFrame(joinReply("error"), GAME)).toEqual({
      kind: "join-reply",
      channel: "hosted_games",
      status: "error",
    });
    expect(classifyFrame(joinReply(UUID), GAME)).toEqual({
      kind: "join-reply",
      channel: "hosted_games",
      status: "other",
    });
    expect(classifyFrame(joinReply("ok", "5"), GAME)).toEqual({ kind: "ignored" });
    expect(classifyFrame(joinReply("error", "5"), GAME)).toEqual({
      kind: "reply-error",
      channel: "hosted_games",
      status: "error",
    });
    expect(
      classifyFrame(JSON.stringify([null, null, topic, "phx_reply", { status: "ok" }]), GAME),
    ).toEqual({ kind: "ignored" });
    expect(
      classifyFrame(
        JSON.stringify({
          topic,
          event: "phx_reply",
          payload: { status: "ok" },
          ref: "7",
          join_ref: "7",
        }),
        GAME,
      ),
    ).toEqual({ kind: "join-reply", channel: "hosted_games", status: "ok" });
    const system = {
      status: "error",
      extension: "postgres_changes",
      message: `Unable to subscribe ${EMAIL} ${UUID}`,
      channel: "hosted_games:all",
    };
    expect(classifyFrame(frame(topic, "system", system), GAME)).toEqual({
      kind: "system",
      channel: "hosted_games",
      status: "error",
      extension: "postgres_changes",
    });
    expect(classifyFrame(frame(topic, "system", { status: TITLE, extension: JWT }), GAME)).toEqual({
      kind: "system",
      channel: "hosted_games",
      status: "other",
      extension: "other",
    });
    // vsn 1.0.0's object frames are read too.
    expect(classifyFrame(JSON.stringify({ topic, event: "phx_close", payload: {} }), GAME)).toEqual(
      {
        kind: "close",
        channel: "hosted_games",
      },
    );
  });

  it("counts what it cannot read as unparsed", () => {
    for (const bad of [
      "not json",
      "[1,2,3]",
      "null",
      "42",
      JSON.stringify(["1", null, "t", "postgres_changes", {}]),
      // A vsn 2.0.0 frame has exactly five elements.
      JSON.stringify(["1", null, "realtime:hosted_games:all", "phx_close"]),
      JSON.stringify(["1", null, "realtime:hosted_games:all", "phx_close", {}, "extra"]),
    ])
      expect(classifyFrame(bad, GAME), bad).toEqual({ kind: "unparsed" });
    expect(classifyFrame(null, GAME)).toEqual({ kind: "unparsed" });
    expect(classifyFrame(frame("t", "presence_diff", {}), GAME)).toEqual({ kind: "ignored" });
  });

  it("names a channel kind from the topic, never the topic", () => {
    expect(channelKind("realtime:hosted_games:all")).toBe("hosted_games");
    expect(channelKind("realtime:hosted_games:all:3")).toBe("hosted_games");
    expect(channelKind("realtime:hosted_games:allx")).toBe("other");
    expect(channelKind(`realtime:game_participants:me:${UUID}`)).toBe("own participants");
    expect(channelKind(`realtime:game_participants:roster:${GAME}`)).toBe("roster participants");
    expect(channelKind("phoenix")).toBe("socket");
    expect(channelKind(42)).toBe("other");
  });

  it("follows only Realtime websockets", () => {
    expect(
      isRealtimeSocketUrl(`wss://${REF}.supabase.co/realtime/v1/websocket?apikey=${JWT}&vsn=2.0.0`),
    ).toBe(true);
    expect(isRealtimeSocketUrl("ws://localhost:8080/?token=abc")).toBe(false);
    expect(isRealtimeSocketUrl("nonsense")).toBe(false);
  });

  it("summarises a tab's frames by window, and keeps at most MAX_FRAME_EVENTS of the game's", () => {
    let t = 0;
    const log = new FrameLog(GAME, () => t);
    t = 900;
    log.received(update(GAME, 1)); // before the step
    t = 1_500;
    log.received(update(GAME, 2));
    log.received(update("g2", 5));
    log.received(frame("realtime:hosted_games:all", "phx_close", {}));
    log.received(frame("realtime:other", "phx_error", {}));
    log.received(frame("realtime:hosted_games:all", "phx_reply", { status: "timeout" }));
    log.received(
      frame("realtime:hosted_games:all", "system", { status: "ok", extension: "postgres_changes" }),
    );
    t = 2_000;
    log.received(
      frame(`realtime:game_participants:me:${UUID}`, "postgres_changes", {
        data: { table: "game_participants", type: "INSERT" },
      }),
    );
    log.received(null);
    log.received("{");
    t = 30_000;
    log.received(update(GAME, 3)); // after the wait
    const during = log.window(1_000, 20_000, 1_000);
    expect(during).toEqual<FrameWindow>({
      updates: [{ atMs: 500, commit: "2026-12-17T01:45:20.123Z", joined: 2 }],
      participants: [{ atMs: 1_000, type: "INSERT", game: "unknown" }],
      closes: { hosted: 1, all: 1 },
      errors: { hosted: 0, all: 1 },
      replyErrors: { hosted: 1, all: 1 },
      system: [{ atMs: 500, channel: "hosted_games", status: "ok", extension: "postgres_changes" }],
      systemCount: 1,
      notKept: { count: 0, sinceOpened: false },
      controlNotKept: { count: 0, sinceOpened: false },
    });
    const commit = "2026-12-17T01:45:20.123Z";
    expect(log.window(20_001, 40_000, 1_000).updates).toEqual([
      { atMs: 29_000, commit, joined: 3 },
    ]);
    // Both ends of a window are in it: a frame at the very moment the wait ended is "during".
    expect(log.window(1_500, 1_500, 0).updates).toHaveLength(1);
    expect(log.window(30_000, 30_000, 0).updates).toEqual([{ atMs: 30_000, commit, joined: 3 }]);
    expect(log.window(1_501, 29_999, 0).updates).toHaveLength(0);
    expect(log.totalsNow()).toEqual({
      frames: 11,
      binary: 1,
      unparsed: 1,
      updates: 3,
      otherHosted: 1,
      otherGameParticipants: 0,
      otherParticipants: 0,
      closes: 1,
      errors: 1,
      system: 1,
      lastUpdate: { commit, joined: 3 },
    });

    // The game's own events: at most MAX_FRAME_EVENTS, the oldest dropped first and counted. A
    // window says how many of the events that came in it were not kept.
    const many = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 50; i++) {
      t = i;
      many.received(update(GAME, i % 7));
    }
    const exact = (count: number) => ({ count, sinceOpened: false });
    const all = many.window(0, Number.MAX_SAFE_INTEGER, 0);
    expect(all.updates).toHaveLength(MAX_FRAME_EVENTS);
    expect(all.updates[0]!.atMs).toBe(50);
    expect(all.notKept).toEqual(exact(50));
    expect(all.controlNotKept).toEqual(exact(0));
    expect(many.totalsNow().updates).toBe(MAX_FRAME_EVENTS + 50);
    // Those dropped came at 0 to 49, one each: a window counts only its own.
    expect(many.window(49, Number.MAX_SAFE_INTEGER, 0).notKept).toEqual(exact(1));
    expect(many.window(40, Number.MAX_SAFE_INTEGER, 0).notKept).toEqual(exact(10));
    expect(many.window(10, 19, 0).notKept).toEqual(exact(10));
    expect(many.window(50, Number.MAX_SAFE_INTEGER, 0).notKept).toEqual(exact(0));
    // 800 dropped before a window and 1 in it: that window lost 1, not the tab's 801.
    const old = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 800; i++) {
      t = Math.floor(i / 4); // bursts: four events in each ms
      old.received(update(GAME, 1));
    }
    t = 100_000;
    old.received(update(GAME, 2));
    expect(old.window(100_000, 100_000, 0).notKept).toEqual(exact(0));
    expect(old.window(0, 199, 0).notKept).toEqual(exact(800));
    expect(old.window(200, 100_000, 0).notKept).toEqual(exact(1));
    expect(old.window(150, 100_000, 0).notKept).toEqual(exact(201));
    // So many dropped one ms apart that the tab no longer knows when the oldest were: a window
    // that may hold those gets the count since the tab opened, marked so; a later one stays exact.
    const flood = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS * 3; i++) {
      t = i;
      flood.received(update(GAME, 1));
    }
    // Dropped: 0 to 599, one each; the runs kept are the last MAX_FRAME_EVENTS (300 to 599).
    expect(flood.window(0, 1_000, 0).notKept).toEqual({ count: 600, sinceOpened: true });
    expect(flood.window(299, 1_000, 0).notKept).toEqual({ count: 600, sinceOpened: true });
    expect(flood.window(300, 1_000, 0).notKept).toEqual(exact(300));
    expect(flood.window(590, 1_000, 0).notKept).toEqual(exact(10));
    // Only the game's UPDATEs and the watched channels' participant changes share that list.
    const own = `realtime:game_participants:me:${UUID}`;
    const roster = `realtime:game_participants:roster:${GAME}`;
    const participant = (topic: string, type: string) =>
      frame(topic, "postgres_changes", { data: { table: "game_participants", type } });
    const busy = new FrameLog(GAME, () => t);
    t = 1_000;
    busy.received(participant(own, "DELETE"));
    busy.received(update(GAME, 0));
    for (let i = 0; i < MAX_FRAME_EVENTS * 2; i++) {
      t = 1_001 + i;
      busy.received(update(`g${i + 9}`, i));
      busy.received(participant(roster, "INSERT"));
    }
    const kept = busy.window(0, Number.MAX_SAFE_INTEGER, 0);
    expect(kept.updates).toEqual([{ atMs: 1_000, commit, joined: 0 }]);
    expect(kept.participants).toEqual([{ atMs: 1_000, type: "DELETE", game: "unknown" }]);
    expect(kept.notKept).toEqual(exact(0));
    // The channels' closes, errors, replies and system frames have a list of their own, and its
    // drops are counted apart from the game's.
    const sysOther = frame("realtime:other", "system", { status: "ok", extension: "presence" });
    const chatty = new FrameLog(GAME, () => t);
    t = 5_000;
    chatty.received(update(GAME, 0));
    for (let i = 0; i < MAX_FRAME_EVENTS + 5; i++) {
      t = 5_001 + i;
      chatty.received(sysOther);
    }
    const loud = chatty.window(5_000, Number.MAX_SAFE_INTEGER, 0);
    expect(loud.updates).toHaveLength(1);
    expect(loud.notKept).toEqual(exact(0));
    expect(loud.controlNotKept).toEqual(exact(5));
    expect(loud.systemCount).toBe(MAX_FRAME_EVENTS);
    expect(busy.totalsNow()).toMatchObject({
      otherHosted: MAX_FRAME_EVENTS * 2,
      otherGameParticipants: 0,
      otherParticipants: MAX_FRAME_EVENTS * 2,
    });
    // A change on a channel that is not watched is counted there first, whatever game it names.
    const elsewhere = new FrameLog(GAME, () => t);
    elsewhere.received(
      frame(roster, "postgres_changes", {
        data: { table: "game_participants", type: "INSERT", record: { game_id: "g2" } },
      }),
    );
    expect(elsewhere.totalsNow()).toMatchObject({ otherParticipants: 1, otherGameParticipants: 0 });
  });

  it("keeps an own-channel participant change for the game or with no game id; one for another game is counted only, never the change reaching A", () => {
    // The viewer's own game_participants channel carries their changes for every game.
    const own = (type: string, data: object) =>
      frame(`realtime:game_participants:me:${UUID}`, "postgres_changes", {
        data: { table: "game_participants", type, ...data },
      });
    const gameOf = (type: string, data: object) => {
      const e = classifyFrame(own(type, data), GAME);
      return e.kind === "participant" ? e.game : e.kind;
    };
    expect(gameOf("INSERT", { record: { id: UUID, game_id: GAME, user_id: UUID } })).toBe("game");
    expect(gameOf("INSERT", { record: { id: UUID, game_id: "g2", user_id: UUID } })).toBe("other");
    // B's leave as Realtime sends it under RLS has only the row's key: it may be the game's.
    expect(gameOf("DELETE", { record: {}, old_record: { id: UUID } })).toBe("unknown");
    expect(gameOf("DELETE", { old_record: { id: UUID, game_id: GAME } })).toBe("game");
    expect(gameOf("DELETE", { old_record: { id: UUID, game_id: "g2" } })).toBe("other");
    // Either side naming the game is enough; a null game_id names none.
    expect(gameOf("UPDATE", { record: { game_id: "g2" }, old_record: { game_id: GAME } })).toBe(
      "game",
    );
    expect(gameOf("UPDATE", { record: { game_id: GAME }, old_record: { game_id: "g2" } })).toBe(
      "game",
    );
    expect(gameOf("UPDATE", { record: { game_id: null }, old_record: null })).toBe("unknown");
    // The game_id is only compared, never kept.
    const kept = classifyFrame(own("INSERT", { record: { game_id: GAME, user_id: UUID } }), GAME);
    expect(JSON.stringify(kept)).not.toMatch(/g1|3f2b8c1e/);

    // In a tab's log the game's list keeps those for the game or with no game id. Those for another
    // game are counted only, so a flood of them pushes nothing of the game's out.
    const log = (...changes: [number, string][]) => {
      let t = 0;
      const l = new FrameLog(GAME, () => t);
      for (const [at, text] of changes) {
        t = at;
        l.received(text);
      }
      return l;
    };
    // `n` of the same frame, one a ms from `from`.
    const repeat = (n: number, from: number, text: string) =>
      Array.from({ length: n }, (_, i): [number, string] => [from + i, text]);
    const otherInsert = own("INSERT", { record: { game_id: "g2", user_id: UUID } });
    const flood = log(
      [1_000, update(GAME, 1)],
      [1_000, own("INSERT", { record: { game_id: GAME } })],
      [1_000, own("DELETE", { old_record: { id: UUID } })],
      ...repeat(MAX_FRAME_EVENTS + 5, 2_000, otherInsert),
    );
    const w = flood.window(0, Number.MAX_SAFE_INTEGER, 0);
    expect(w.updates).toHaveLength(1);
    expect(w.participants).toEqual([
      { atMs: 1_000, type: "INSERT", game: "game" },
      { atMs: 1_000, type: "DELETE", game: "unknown" },
    ]);
    expect(w.notKept).toEqual({ count: 0, sinceOpened: false });
    expect(flood.totalsNow()).toMatchObject({
      otherGameParticipants: MAX_FRAME_EVENTS + 5,
      otherParticipants: 0,
    });

    // What a failure makes of it, waiting on A's profile link (fed by that channel).
    const ok = <T>(value: T): HttpRead<T> => ({ outcome: "ok", status: 200, ms: 80, value });
    const failed = (change: "join" | "leave", l: FrameLog): StepReport => ({
      spec: "join-cross-device-roster",
      step: change,
      change,
      subject: "aProfile",
      phase: null,
      phaseMs: null,
      flipMs: 200,
      failedMs: 22_000,
      db: {
        ticks: [{ atMs: 0, joined: ok(1), row: ok(change === "join" ? "present" : "absent") }],
        limitReached: false,
      },
      writes: { records: [], dropped: 0 },
      frames: [
        {
          tab: "aProfile",
          during: l.window(0, 22_000, 0),
          after: l.window(22_001, 40_000, 0),
          totals: l.totalsNow(),
          channels: l.channels(22_000, 0),
          socketsOpen: null,
        },
      ],
      observers: [
        {
          key: "aProfile",
          value: change === "leave",
          before: change === "leave",
          expected: change === "join",
        },
      ],
      probe: { game: ok(null), auth: ok(null) },
      budgetMs: 5_000,
      collectedMs: 100,
      cutShort: false,
    });
    // B's join, and A's own channel brought only an INSERT for another game: not a frame on A.
    const other = failed("join", log([2_600, otherInsert]));
    expect(classify(other)).toMatchObject({ verdict: "no-frame", fits: "delivery" });
    const otherText = formatStepReport(other);
    expect(otherText).toContain(
      "frames during the step (times after the step started): hosted_games UPDATE for the game 0; own participants channel changes for the game or with no game id INSERT 0, DELETE 0, UPDATE 0;",
    );
    expect(otherText).toContain(", own participants channel changes for other games 1, ");
    expectClean(otherText);
    // The same INSERT for the game is.
    const mine = failed("join", log([2_600, own("INSERT", { record: { game_id: GAME } })]));
    expect(classify(mine)).toMatchObject({ verdict: "frame-view-unchanged", fits: "app" });
    // B's leave as a DELETE with only the row's key still counts: it may be the game's.
    const keyOnly = failed("leave", log([2_600, own("DELETE", { old_record: { id: UUID } })]));
    expect(classify(keyOnly)).toMatchObject({ verdict: "frame-view-unchanged", fits: "app" });
    const keyText = formatStepReport(keyOnly);
    expect(keyText).toContain(
      "own participants channel changes for the game or with no game id INSERT 0, DELETE 1, UPDATE 0, 1 with no game id (first at +2600 ms);",
    );
    expectClean(keyText);
    // A change of another type is kept and shown on its own, never hidden behind the three types.
    const oddType = failed("leave", log([2_600, own("TRUNCATE", { old_record: { id: UUID } })]));
    expect(formatStepReport(oddType)).toContain(
      "own participants channel changes for the game or with no game id INSERT 0, DELETE 0, UPDATE 0, other 1, 1 with no game id (first at +2600 ms);",
    );
    // Only for a leave: in a join, a DELETE (of some row of A's) is not the change.
    const joinKeyOnly = failed("join", log([2_600, own("DELETE", { old_record: { id: UUID } })]));
    expect(classify(joinKeyOnly).verdict).toBe("no-frame");
    // A DELETE naming another game does not, and the step's dropped events never count it.
    const otherDelete = own("DELETE", { old_record: { id: UUID, game_id: "g2" } });
    expect(classify(failed("leave", log([2_600, otherDelete]))).verdict).toBe("no-frame");
    const otherFlood = failed("leave", log(...repeat(MAX_FRAME_EVENTS + 5, 1_000, otherDelete)));
    expect(classify(otherFlood).verdict).toBe("no-frame");
    expect(formatStepReport(otherFlood)).not.toContain("not kept");
  });
});

describe("A's watched channels", () => {
  const topic = "realtime:hosted_games:all";
  const sys = (status: string, extension = "postgres_changes", on = topic) =>
    JSON.stringify([null, null, on, "system", { status, extension, message: `${EMAIL} ${UUID}` }]);
  const join = (status: string, on = topic) =>
    JSON.stringify(["9", "9", on, "phx_reply", { status, response: {} }]);
  const close = (on = topic) => JSON.stringify(["9", "9", on, "phx_close", {}]);
  const err = (on = topic) => JSON.stringify(["9", "9", on, "phx_error", {}]);
  const ev = (atMs: number, what: ChannelEvent["what"], status = "none", extension = "none") => ({
    atMs,
    what,
    status,
    extension,
  });

  it("keeps each watched channel's own events from the tab's first frame, apart from the busy rest", () => {
    let t = 0;
    const log = new FrameLog(GAME, () => t);
    const own = `realtime:game_participants:me:${UUID}`;
    t = 1_000;
    log.received(join("ok"));
    t = 1_001;
    log.received(sys("error"));
    log.received(close(own)); // the viewer's own game_participants channel, kept apart
    log.received(sys("ok", "postgres_changes", own));
    // Channels no observer's view is fed by are not kept.
    log.received(close(`realtime:game_participants:roster:${GAME}`));
    log.received(err("realtime:other"));
    log.received(join("error", "phoenix"));
    // A busy shared sandbox: many more other games' changes than the frame log keeps.
    for (let i = 0; i < MAX_FRAME_EVENTS + 50; i++) {
      t = 2_000 + i;
      log.received(
        JSON.stringify([
          null,
          null,
          topic,
          "postgres_changes",
          { data: { table: "hosted_games", type: "UPDATE", record: { id: "g9", joined: i } } },
        ]),
      );
    }
    t = 60_000;
    log.received(err());
    t = 90_000;
    log.received(sys("ok")); // after the wait ended
    const health = log.channels(80_000, 100_000);
    expect(health).toEqual<Record<WatchedChannel, ChannelHealth>>({
      hosted_games: {
        events: [
          ev(-99_000, "join reply", "ok"),
          ev(-98_999, "system", "error", "postgres_changes"),
          ev(-40_000, "phx_error"),
        ],
        dropped: 0,
      },
      "own participants": {
        events: [ev(-98_999, "phx_close"), ev(-98_999, "system", "ok", "postgres_changes")],
        dropped: 0,
      },
    });
    expect(log.channels(100_000, 100_000).hosted_games.events.at(-1)).toEqual(
      ev(-10_000, "system", "ok", "postgres_changes"),
    );
    expectClean(JSON.stringify(health));

    // At most MAX_CHANNEL_EVENTS per channel: a busy one never pushes out the other's.
    const full = new FrameLog(GAME, () => t);
    full.received(join("ok", own));
    for (let i = 0; i < MAX_CHANNEL_EVENTS + 5; i++) full.received(sys("ok"));
    const kept = full.channels(Infinity, 0);
    expect(kept.hosted_games.events).toHaveLength(MAX_CHANNEL_EVENTS);
    expect(kept.hosted_games.dropped).toBe(5);
    expect(kept["own participants"]).toEqual({ events: [ev(t, "join reply", "ok")], dropped: 0 });
    for (let i = 0; i < MAX_CHANNEL_EVENTS + 2; i++) full.received(close(own));
    const both = full.channels(Infinity, 0);
    expect(both.hosted_games.dropped).toBe(5);
    expect(both["own participants"].events).toHaveLength(MAX_CHANNEL_EVENTS);
    expect(both["own participants"].dropped).toBe(3);
  });

  it("says whether the last trouble was confirmed away, in order, within a span", () => {
    const facts = (events: ChannelEvent[], from = -Infinity, to = Infinity) =>
      channelFacts({ events, dropped: 0 }, from, to);
    // Joined, then the postgres_changes subscription failed: joined but deaf.
    expect(
      facts([ev(-99_000, "join reply", "ok"), ev(-98_999, "system", "error", "postgres_changes")]),
    ).toEqual({
      closes: 0,
      errors: 0,
      errorReplies: 0,
      systemErrors: 1,
      troubleAtMs: -98_999,
      unconfirmed: true,
      firstConfirmationMs: -99_000,
    });
    // Closed, then rejoined and confirmed: no trouble left.
    const rejoined = [
      ev(-5_000, "phx_close"),
      ev(-4_000, "phx_error"),
      ev(-3_000, "join reply", "error"),
      ev(-2_000, "error reply", "timeout"),
      ev(-1_000, "join reply", "ok"),
    ];
    expect(facts(rejoined)).toMatchObject({
      closes: 1,
      errors: 1,
      errorReplies: 2,
      unconfirmed: false,
      troubleAtMs: -2_000,
      firstConfirmationMs: -1_000,
    });
    // A confirmation for another extension, or a system "ok" that is not postgres_changes, is none.
    expect(facts([ev(0, "phx_close"), ev(1, "system", "ok", "presence")]).unconfirmed).toBe(true);
    expect(facts([ev(0, "phx_close"), ev(1, "system", "ok", "postgres_changes")]).unconfirmed).toBe(
      false,
    );
    // The order of the events decides, even within one ms.
    expect(facts([ev(5, "join reply", "ok"), ev(5, "phx_close")]).unconfirmed).toBe(true);
    expect(facts([ev(5, "phx_close"), ev(5, "join reply", "ok")]).unconfirmed).toBe(false);
    // Only the span counts: trouble before `from` and confirmations after `to` are left out.
    expect(facts(rejoined, -1_500)).toMatchObject({
      closes: 0,
      troubleAtMs: null,
      unconfirmed: false,
    });
    expect(facts(rejoined, -Infinity, -1_500)).toMatchObject({
      unconfirmed: true,
      firstConfirmationMs: null,
    });
    expect(facts([])).toMatchObject({
      troubleAtMs: null,
      unconfirmed: false,
      firstConfirmationMs: null,
    });
    expect(channelFacts(undefined as never, 0, 1).unconfirmed).toBe(false);
  });
});

/** The leave's observers: A's detail header, A's feed card count and B's detail header. */
const leaveObservers = (detail: number, feed: number, b: number): ObserverReading[] => [
  { key: "aDetail", value: detail, before: 1, expected: 0 },
  { key: "aFeed", value: feed, before: 1, expected: 0 },
  { key: "bDetail", value: b, before: 1, expected: 0 },
];

describe("observers", () => {
  const r = (
    value: ObserverReading["value"],
    before: number | boolean | null,
    expected: number | boolean | null,
  ): ObserverReading => ({
    key: "aDetail",
    value,
    before,
    expected,
  });

  it("tells current, stale and the rest apart", () => {
    expect(observerState(r(0, 1, 0))).toBe("current");
    expect(observerState(r(1, 1, 0))).toBe("stale");
    expect(observerState(r(2, 1, 0))).toBe("other");
    expect(observerState(r(null, 1, 0))).toBe("not shown");
    expect(observerState(r("unreadable", 1, 0))).toBe("unreadable");
    expect(observerState(r("skipped", 1, 0))).toBe("skipped");
    expect(observerState(r(3, null, null))).toBe("no expectation");
    expect(observerState(r(true, false, 1))).toBe("no expectation");
    expect(observerState(r(true, false, true))).toBe("current");
    expect(observerState(r(false, false, true))).toBe("stale");
  });

  it("sums the observers up from a fixed list", () => {
    expect(observerVerdict(leaveObservers(1, 1, 1), "aDetail")).toBe("all observers stale");
    expect(observerVerdict(leaveObservers(1, 0, 0), "aDetail")).toBe(
      "only A's detail header stale",
    );
    expect(observerVerdict(leaveObservers(1, 1, 0), "aDetail")).toBe("some observers stale");
    expect(observerVerdict(leaveObservers(0, 0, 0), "aDetail")).toBe("no observer stale");
    expect(observerVerdict(leaveObservers(1, 0, 2), "aDetail")).toBe("some observers stale");
    expect(observerVerdict([{ key: "aDetail", value: 1, before: 1, expected: 0 }], "aDetail")).toBe(
      "no other observer read",
    );
    // B's own view (B is the writer) is the only other one read: said so, not "only <label> stale".
    const withB = (b: ObserverReading["value"]): ObserverReading[] => [
      { key: "aDetail", value: 1, before: 1, expected: 0 },
      { key: "bDetail", value: b, before: 1, expected: 0 },
    ];
    expect(observerVerdict(withB(0), "aDetail")).toBe(
      "only A's detail header stale (the only other view read is B's own)",
    );
    expect(observerVerdict(withB("unreadable"), "aDetail")).toBe("no other observer read");
    expect(observerVerdict(withB(1), "aDetail")).toBe("all observers stale");
    expect(
      observerVerdict(
        [...withB(0), { key: "aFeed", value: "unreadable", before: 1, expected: 0 }],
        "aDetail",
      ),
    ).toBe("only A's detail header stale (the only other view read is B's own)");
    expect(
      observerVerdict(
        [
          { key: "aDetail", value: "unreadable", before: 1, expected: 0 },
          { key: "aFeed", value: "skipped", before: 1, expected: 0 },
        ],
        "aDetail",
      ),
    ).toBe("observers unreadable");
    for (const key of Object.keys(OBSERVERS) as (keyof typeof OBSERVERS)[]) {
      const others = leaveObservers(0, 0, 0).filter((o) => o.key !== key);
      const verdict = observerVerdict([{ key, value: 1, before: 1, expected: 0 }, ...others], key);
      expect(OBSERVER_VERDICTS).toContain(verdict);
    }
  });

  it("maps what an observer waited for to the DB's joined count", () => {
    const reading = (key: keyof typeof OBSERVERS, expected: unknown, capacity?: unknown) =>
      ({ key, value: 0, before: 0, expected, capacity }) as ObserverReading;
    expect(expectedJoined(reading("aDetail", 2))).toBe(2);
    expect(expectedJoined(reading("bDetail", 0))).toBe(0);
    expect(expectedJoined(reading("aFeed", 3))).toBe(3);
    expect(expectedJoined(reading("feedCount", 3))).toBe(3);
    // The map shows the spots left: the capacity minus joined.
    expect(expectedJoined(reading("aMap", 8, 10))).toBe(2);
    expect(expectedJoined(reading("aMap", 10, 10))).toBe(0);
    // "Full" reads as 0 whatever joined is; no capacity, or more spots than it, says nothing.
    expect(expectedJoined(reading("aMap", 0, 10))).toBeNull();
    expect(expectedJoined(reading("aMap", 8))).toBeNull();
    expect(expectedJoined(reading("aMap", 8, null))).toBeNull();
    expect(expectedJoined(reading("aMap", 11, 10))).toBeNull();
    expect(expectedJoined(reading("aMap", 8, TITLE))).toBeNull();
    for (const key of ["aProfile", "feedBadge", "profileLink"] as const)
      expect(expectedJoined(reading(key, true))).toBeNull();
    expect(expectedJoined(reading("aDetail", null))).toBeNull();
    expect(expectedJoined(reading("aDetail", -1))).toBeNull();
    expect(expectedJoined(reading("aDetail", 1.5))).toBeNull();
    expect(expectedJoined(reading(UUID as never, 2))).toBeNull();
  });

  it("names the channel each observer's view is fed by", () => {
    for (const [key, meta] of Object.entries(OBSERVERS)) {
      expect(WATCHED_CHANNELS, key).toContain(meta.channel);
      // A link or a badge comes from the viewer's own game_participants channel; a count from
      // hosted_games.
      expect(meta.channel, key).toBe(
        meta.shows === "presence" ? "own participants" : "hosted_games",
      );
    }
  });

  it("fills a text's channel slot only with a watched channel's word", () => {
    const slotted = [...Object.values(VERDICTS), ...Object.values(SIGNALS)].filter((t) =>
      t.includes("{channel}"),
    );
    expect(slotted.length).toBeGreaterThan(0);
    for (const text of slotted) {
      expect(withChannel(text, "aDetail")).not.toContain("{");
      expect(withChannel(text, "aDetail")).toContain("hosted_games channel");
      expect(withChannel(text, "profileLink")).toContain("own participants channel");
    }
    expect(withChannel(SIGNALS["subject-close"], "feedBadge")).toBe(
      "A's tab got phx_close on its own participants channel",
    );
    expect(withChannel(SIGNALS["subject-close"], "aMap")).toBe(
      "A's tab got phx_close on its hosted_games channel",
    );
    // No subject, or one not in OBSERVERS: hosted_games; the slot never takes the subject itself.
    expect(withChannel(VERDICTS["no-frame-no-rejoin"], null)).toBe(
      "DB changed, no frame on A after it came back online, and its hosted_games channel did not rejoin",
    );
    expect(withChannel("{channel} {channel}", UUID as never)).toBe("hosted_games hosted_games");
    expect(withChannel("no slot", "aProfile")).toBe("no slot");
  });
});
