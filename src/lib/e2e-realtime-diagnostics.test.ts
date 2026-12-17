import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHROMIUM_NET_ERRORS,
  DIAGNOSED_SPECS,
  FrameLog,
  MAX_CHANNEL_EVENTS,
  MAX_FRAME_EVENTS,
  MAX_WRITES,
  OBSERVERS,
  OBSERVER_VERDICTS,
  SIGNALS,
  VERDICTS,
  WATCHED_CHANNELS,
  WriteLog,
  answeredRead,
  channelFacts,
  channelKind,
  classifyFrame,
  codeText,
  count,
  expectedJoined,
  formatRead,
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
  type WriteRecord,
} from "../../e2e/helpers/realtime-diagnostics-core";

/**
 * Tests of the failure-only diagnostics of the realtime roster-count specs
 * (e2e/helpers/realtime-diagnostics-core.ts), part 1: what may be printed (counts, statuses,
 * codes, ms, ISO times and fixed words only); how frames, B's writes and database reads are reduced
 * to those values; and, read as source, that the specs run their steps diagnosed and that every
 * catch that rethrows rethrows its own error. The report and its classification are in
 * e2e-realtime-diagnostics-report.test.ts, the step runner in e2e-realtime-diagnostics-step.test.ts.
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
    });
    const roster = frame(`realtime:game_participants:roster:${GAME}`, "postgres_changes", {
      data: { table: "game_participants", eventType: "INSERT", record: { user_id: UUID } },
    });
    expect(classifyFrame(roster, GAME)).toEqual({
      kind: "participant",
      type: "INSERT",
      channel: "roster participants",
    });
    const odd = frame("realtime:x", "postgres_changes", {
      data: { table: "game_participants", type: EMAIL },
    });
    expect(classifyFrame(odd, GAME)).toEqual({
      kind: "participant",
      type: "other",
      channel: "other",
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
      participants: [{ atMs: 1_000, type: "INSERT" }],
      closes: { hosted: 1, all: 1 },
      errors: { hosted: 0, all: 1 },
      replyErrors: { hosted: 1, all: 1 },
      system: [{ atMs: 500, channel: "hosted_games", status: "ok", extension: "postgres_changes" }],
      systemCount: 1,
      notKept: 0,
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
      otherParticipants: 0,
      closes: 1,
      errors: 1,
      system: 1,
      lastUpdate: { commit, joined: 3 },
    });

    // The game's own events: at most MAX_FRAME_EVENTS, the oldest dropped first and counted. A
    // window that may have lost some says how many were not kept.
    const many = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 50; i++) {
      t = i;
      many.received(update(GAME, i % 7));
    }
    const all = many.window(0, Number.MAX_SAFE_INTEGER, 0);
    expect(all.updates).toHaveLength(MAX_FRAME_EVENTS);
    expect(all.updates[0]!.atMs).toBe(50);
    expect(all.notKept).toBe(50);
    expect(many.totalsNow().updates).toBe(MAX_FRAME_EVENTS + 50);
    // The last one dropped came at 49: a window from 49 on may miss some, one from 50 misses none.
    expect(many.window(49, Number.MAX_SAFE_INTEGER, 0).notKept).toBe(50);
    expect(many.window(50, Number.MAX_SAFE_INTEGER, 0).notKept).toBe(0);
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
    expect(kept.participants).toEqual([{ atMs: 1_000, type: "DELETE" }]);
    expect(kept.notKept).toBe(0);
    expect(busy.totalsNow()).toMatchObject({
      otherHosted: MAX_FRAME_EVENTS * 2,
      otherParticipants: MAX_FRAME_EVENTS * 2,
    });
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

// ---------------------------------------------------------------------------------------------
// The specs and helpers, read as source.
// ---------------------------------------------------------------------------------------------

const source = (path: string) => readFileSync(path, "utf8");
const CORE = "e2e/helpers/realtime-diagnostics-core.ts";
const STEP = "e2e/helpers/realtime-diagnostics-step.ts";
const SIDE = "e2e/helpers/realtime-diagnostics.ts";
const JOIN = "e2e/helpers/realtime-join.ts";
const SPECS = {
  "e2e/join-cross-device-roster.spec.ts": {
    steps: 2,
    tabs: ["aDetail", "aFeed", "aMap", "aProfile"],
  },
  "e2e/roster-realtime-reconnect.spec.ts": { steps: 4, tabs: ["aDetail"] },
  "e2e/join-realtime-cross-views.spec.ts": { steps: 2, tabs: ["feedPage", "profilePage"] },
} as const;

/**
 * The text between the bracket at `open` (`(` or `{`) and its match, skipping string literals and
 * comments (an apostrophe in a comment is not a quote).
 */
function balanced(src: string, open: number): string {
  const close = src[open] === "{" ? "}" : ")";
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i) + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < src.length && src[i] !== ch; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (ch === src[open]) depth += 1;
    else if (ch === close && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error(`unbalanced at ${open}`);
}

/** `src` without its `//` and block comments. */
const withoutComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/** Every call of `callee` in `src`, as its argument text (whitespace collapsed, no trailing comma). */
function callArgs(src: string, callee: string): string[] {
  const re = new RegExp(`(?<![\\w.$])${callee.replace(/[.$]/g, "\\$&")}\\(`, "g");
  return [...src.matchAll(re)].map((m) =>
    balanced(src, m.index! + m[0].length - 1)
      .replace(/\s+/g, " ")
      .trim()
      .replace(/,$/, ""),
  );
}

/** The body of the function or method whose declaration starts with `signature` (ending in "("). */
function functionBody(src: string, signature: string): string {
  const at = src.indexOf(signature);
  if (at < 0) throw new Error(`no ${signature}`);
  const paramsOpen = at + signature.length - 1;
  const afterParams = paramsOpen + balanced(src, paramsOpen).length + 2;
  return balanced(src, src.indexOf("{", afterParams));
}

/** Each `catch (binding) { … }` block of `src` (not `.catch(…)` calls), with its body. */
function catchBlocks(src: string): { binding: string | null; body: string }[] {
  const out: { binding: string | null; body: string }[] = [];
  const re = /(?<!\.)\bcatch\s*(?:\(\s*([A-Za-z_$][\w$]*)\s*\))?\s*\{/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let depth = 1;
    let i = re.lastIndex;
    while (depth > 0 && i < src.length) {
      const ch = src[i++];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
    out.push({ binding: m[1] ?? null, body: src.slice(re.lastIndex, i - 1) });
  }
  return out;
}

describe("source", () => {
  it("each catch that rethrows rethrows its own error, unwrapped and not reassigned", () => {
    for (const path of [CORE, STEP, SIDE, JOIN, ...Object.keys(SPECS)]) {
      for (const { binding, body } of catchBlocks(source(path))) {
        if (!/\bthrow\b/.test(body)) continue;
        expect(binding, `${path}: a catch that throws names its error`).not.toBeNull();
        const throws = body.match(/\bthrow\b[^;]*;/g) ?? [];
        expect(throws, `${path}: ${body}`).toEqual([`throw ${binding};`]);
        expect(body.trim().endsWith(`throw ${binding};`), `${path}: ${body}`).toBe(true);
        expect(body, path).not.toMatch(new RegExp(`\\b${binding}\\s*=(?!=)`));
        expect(body, path).not.toMatch(/new \w*Error\(/);
      }
    }
  });

  it("the step runner prints, then rethrows the step's error, and always stops", () => {
    const src = source(STEP);
    const runner = src.slice(src.indexOf("export async function runDiagnosedStep"));
    expect(runner).toMatch(
      /try \{\s*return await body\(\);\s*\} catch \(e\) \{\s*await recorder\.reportFailure\(\);\s*throw e;\s*\} finally \{\s*await recorder\.stop\(\);\s*\}/,
    );
    // Nothing else in the diagnostics throws: every other catch swallows, and the Playwright side
    // has no throw at all.
    const rethrowing = catchBlocks(src).filter((c) => /\bthrow\b/.test(c.body));
    expect(rethrowing).toHaveLength(1);
    expect(source(CORE)).not.toMatch(/\bthrow\b/);
    expect(source(SIDE)).not.toMatch(/\bthrow\b/);
    // No Playwright in the core or the step runner: the unit tests import them.
    for (const path of [CORE, STEP]) expect(source(path), path).not.toMatch(/@playwright\/test/);
  });

  it("the specs run their steps diagnosed, follow frames before the first navigation, and clean up", () => {
    for (const [path, { steps, tabs }] of Object.entries(SPECS)) {
      const src = source(path);
      expect(src.match(/\bdiag\.step\(/g) ?? [], path).toHaveLength(steps);
      expect(src.match(/\bstep\.flipped\(\);/g) ?? [], path).toHaveLength(steps);
      // Each flip follows B's join or leave helper at once.
      expect(
        src.match(/await (?:joinFreeRun|leaveFreeRun)\(\w+\);\s*step\.flipped\(\);/g) ?? [],
        path,
      ).toHaveLength(steps);
      const finallyAt = src.lastIndexOf("} finally {");
      expect(src.indexOf("diag.dispose();", finallyAt), path).toBeGreaterThan(finallyAt);
      for (const tab of tabs) {
        const follow = src.search(new RegExp(`diag\\.followFrames\\(${tab}, `));
        expect(follow, `${path} follows ${tab}`).toBeGreaterThan(-1);
        const firstNav = src.search(new RegExp(`(?:${tab}\\.goto\\(|openSurface\\(${tab}, )`));
        expect(firstNav, `${path}: ${tab} navigates`).toBeGreaterThan(-1);
        expect(follow, `${path}: ${tab} is followed before its first navigation`).toBeLessThan(
          firstNav,
        );
      }
      // The diagnostics are constructed right after the test's timeout is set, with the same value.
      expect(src, path).toMatch(
        /test\.setTimeout\(([^)]+(?:\([^)]*\))?)\);\s*(?:\/\/[^\n]*\n\s*)*const diag = new RealtimeDiagnostics\(\{[^}]*testTimeoutMs: \1,/,
      );
    }
  });

  it("join-cross-device-roster waits for exactly one more on A's header", () => {
    const src = source("e2e/join-cross-device-roster.spec.ts");
    expect(src).not.toContain(".not.toBe(beforeRoster)");
    expect(src).toMatch(
      /rosterHeaderCount\(await readSpotsFromDetail\(aDetail\)\), \{\s*timeout: 20_000,[\s\S]{0,200}\.toBe\(beforeJoined! \+ 1\)/,
    );
  });

  it("onRosterInDb prints only fixed text: never the body, never a request's error message", () => {
    const src = source(JOIN);
    const fn = functionBody(src, "async function onRosterInDb(");
    // The body is read once, as text, and only parsed in memory (answeredRead with parseRowBody):
    // no res.json(), whose parse error would quote it.
    expect(fn).not.toMatch(/\.json\(/);
    expect(fn.match(/\.text\(\)/g) ?? []).toHaveLength(1);
    expect(fn).toContain('const body = await res.text().catch(() => "");');
    expect(withoutComments(fn).match(/\bbody\b/g) ?? []).toHaveLength(2);
    expect(callArgs(fn, "answeredRead")).toEqual([
      "res.status(), res.ok(), body, Date.now() - started, parseRowBody",
    ]);
    // A caught error's message goes only to requestError, which keeps a fixed word.
    expect(fn.match(/\.message\b/g) ?? []).toHaveLength(1);
    expect(callArgs(fn, "requestError")).toEqual([
      'e instanceof Error ? e.message : "", e instanceof errors.TimeoutError, Date.now() - started',
    ]);
    // Every expectation has a fixed message, and the read's failure is the fixed text of
    // rosterReadFailure: no template, no concatenation, nothing appended.
    expect(callArgs(fn, "expect")).toEqual([
      'base && key, "SUPABASE_URL and the publishable key are needed"',
      'rosterReadFailure(read), "the roster read should answer"',
    ]);
    expect(fn).toContain(
      'expect(rosterReadFailure(read), "the roster read should answer").toBeNull();',
    );
    expect(fn).not.toMatch(/console\.|throw\b/);
    // The request is bounded (Playwright's own default, made explicit).
    expect(fn).toContain("timeout: ROSTER_READ_MS,");
    expect(src).toContain("const ROSTER_READ_MS = 30_000;");
  });

  it("the Playwright side prints only through its one print, and only the core's report", () => {
    const side = source(SIDE);
    expect(side.match(/console\./g) ?? []).toHaveLength(1);
    expect(side).toContain("print: (text) => console.log(text),");
    for (const banned of [/process\.std(?:out|err)/, /\btest\.info\b/, /\.attach\(/, /annotations/])
      expect(side).not.toMatch(banned);
    // A caught error's message (it carries Playwright's call log: the URL, the apikey and the
    // session token) goes only to requestError.
    const messages = side.match(/\.message\b/g) ?? [];
    expect(messages.length).toBeGreaterThan(0);
    const fed = callArgs(side, "requestError<T>").filter((args) =>
      args.startsWith('e instanceof Error ? e.message : "",'),
    );
    expect(fed).toHaveLength(messages.length);
    // The step runner prints a formatted report or UNREADABLE_REPORT, nothing added to either; the
    // core prints nothing itself.
    for (const path of [CORE, STEP])
      expect(source(path), path).not.toMatch(/console\.|process\.std|\.attach\(|annotations/);
    expect(source(CORE)).not.toMatch(/\bprint\(/);
    const printed = callArgs(source(STEP), "deps.print");
    expect(printed).toHaveLength(2);
    expect(printed[1]).toBe("UNREADABLE_REPORT");
    expect(printed[0]).toMatch(/^formatStepReport\(\{[\s\S]*\}\),?$/);
    const report = balanced(printed[0]!, "formatStepReport".length);
    expect(printed[0]!.replace(/,$/, "")).toBe(`formatStepReport(${report})`);
    // The specs print nothing of their own.
    for (const path of Object.keys(SPECS)) expect(source(path), path).not.toMatch(/console\./);
  });

  it("formatStepReport puts every line through the last guard", () => {
    const core = source(CORE);
    expect(functionBody(core, "export function formatStepReport(")).toMatch(
      /return guardLines\(lines\);\s*$/,
    );
    expect(functionBody(core, "export function guardLines(")).toMatch(
      /^\s*return lines\s*\.map\(\(line, i\) => \(i === 0 \? "" : ` {2}\$\{\/\^ \*\/\.exec\(line\)!\[0\]\}`\) \+ cleanText\(line, 4_000\)\)\s*\.join\("\\n"\);\s*$/,
    );
  });

  it("the Playwright side wires each step through diagnoseStep, and bounds every read", () => {
    const side = source(SIDE);
    const step = functionBody(side, "  async step<T>(");
    expect(step).toMatch(
      /^\s*const \{ actor \} = options;\s*const session = sessionReader\(actor\);\s*return diagnoseStep\(/,
    );
    const [args] = callArgs(step, "diagnoseStep");
    for (const wire of [
      "now: () => Date.now(),",
      "readDb: (stopped) => readDbTruth(actor, this.options.gameId, session, stopped),",
      "probeGame: () => probeGameRow(actor, this.options.gameId, session),",
      "probeAuth: () => probeAuthHealth(actor),",
      "frames: (stepStart, failedAt) => this.framesFor(stepStart, failedAt),",
      "flight: this.flight,",
      "followWrites: (log) => followWrites(actor, log),",
    ])
      expect(args, wire).toContain(wire);
    expect(args).toMatch(/\}, body,?$/);
    expect(side).not.toMatch(/runDiagnosedStep|new StepRecorder|new WriteLog/);
    // Each followed tab's frames: during the step, after it, and its hosted_games channel since
    // the tab opened (a channel that went deaf before the step is classified from it).
    const framesFor = functionBody(side, "  private framesFor(");
    for (const field of [
      "during: log.window(stepStart, failedAt, stepStart),",
      "after: log.window(failedAt + 1, now, stepStart),",
      "channels: log.channels(failedAt, stepStart),",
    ])
      expect(framesFor, field).toContain(field);
    // The session read is bounded; every request has Playwright's own timeout.
    expect(side).toContain("within(readPageSession(page), SESSION_READ_MS, null)");
    expect(side.match(/actor\.request\.get\(/g) ?? []).toHaveLength(4);
    expect(side.match(/timeout: (?:DB_REQUEST_MS|PROBE_REQUEST_MS),?\s/g) ?? []).toHaveLength(4);
    // The step runner reads the DB only through SingleFlight under within(), and each probe read
    // under its own bound.
    const core = source(STEP);
    expect(core.match(/deps\.readDb\(/g) ?? []).toHaveLength(1);
    expect(core).toMatch(
      /const read = this\.deps\.flight\.run\(\(\) => this\.deps\.readDb\(\(\) => this\.stopped\), fallback\);\s*const result = await this\.until\(within\(read, DB_TICK_MS, timedOut\)\);/,
    );
    expect(core.match(/deps\.probe(?:Game|Auth)\b/g) ?? []).toHaveLength(2);
    expect(core).toContain("this.probeRead(deps.probeGame, probeLimit),");
    expect(core).toContain("this.probeRead(deps.probeAuth, probeLimit),");
    const probeRead = functionBody(core, "  private probeRead(");
    expect(probeRead).toContain("return within<HttpRead<null>>(answered, limitMs, unanswered);");
    expect(probeRead).toMatch(
      /const unanswered: HttpRead<null> =\s*limitMs < PROBE_MS\s*\? skipped\("cut short by the time bound"\)\s*: \{ outcome: "timeout", ms: limitMs \};/,
    );
    expect(functionBody(core, "export function diagnoseStep<T>(")).toMatch(
      /detachWrites = wiring\.followWrites\(writes\);[\s\S]*return runDiagnosedStep\(recorder, \(\) => body\(handle\)\);\s*$/,
    );
  });

  it("the specs keep the branch's timeouts, and A's first wait follows B's flip at once", () => {
    // Every number of 1000 or more in each spec (timeouts, waits, ports, issue numbers), as on the
    // branch before the diagnostics: none added, none changed.
    const NUMBERS: Record<keyof typeof SPECS, string[]> = {
      "e2e/join-cross-device-roster.spec.ts": [
        ...["1332", "1462", "1586", "1599", "8080"],
        ...Array<string>(5).fill("20_000"),
      ],
      "e2e/roster-realtime-reconnect.spec.ts": [
        ...["25_000", "2_500", "30_000", "8080", "90_000"],
        ...Array<string>(3).fill("20_000"),
      ],
      "e2e/join-realtime-cross-views.spec.ts": ["1334", "8080", ...Array<string>(5).fill("15_000")],
    };
    for (const [path, want] of Object.entries(NUMBERS)) {
      const src = source(path);
      const got = src.match(/\b\d{1,3}(?:_\d{3})+\b|\b\d{4,}\b/g) ?? [];
      expect([...got].sort(), path).toEqual([...want].sort());
      // From B's flip to A's first wait: only comments and naming the wait or the phase.
      const flips = [...src.matchAll(/step\.flipped\(\);([\s\S]*?)await (\S+)/g)];
      expect(flips.length, path).toBe(SPECS[path as keyof typeof SPECS].steps);
      for (const [, between, awaited] of flips) {
        const rest = between!
          .replace(/\/\/[^\n]*/g, "")
          .replace(/step\.(?:waitingOn|phase)\("\w+"\);/g, "")
          .trim();
        expect(rest, `${path}: ${between}`).toBe("");
        expect(awaited, path).toMatch(/^(?:expect\b|aDetail\.waitForTimeout\(2_500\);)/);
      }
    }
  });

  it("the reconnect step names its two phases where they start, and A's map knows the capacity", () => {
    const reconnect = withoutComments(source("e2e/roster-realtime-reconnect.spec.ts"));
    expect(reconnect.match(/\bstep\.phase\(/g) ?? []).toHaveLength(2);
    expect(reconnect).toMatch(
      /step\.flipped\(\);\s*step\.phase\("offline"\);\s*await aDetail\.waitForTimeout\(2_500\);\s*expect\(/,
    );
    expect(reconnect).toMatch(
      /\.toBe\(baseline!\);\s*step\.phase\("resync"\);\s*await deviceA\.setOffline\(false\);\s*step\.waitingOn\("aDetail"\);\s*await expect\s*\.poll\(/,
    );
    for (const path of [
      "e2e/join-cross-device-roster.spec.ts",
      "e2e/join-realtime-cross-views.spec.ts",
    ])
      expect(source(path), path).not.toMatch(/\bstep\.phase\(/);
    // The map shows spots left: its count is set against the database's through the header's Y.
    expect(source("e2e/join-cross-device-roster.spec.ts")).toMatch(
      /key: "aMap",[^}]*capacity: rosterHeaderCapacity\(beforeRoster\),\s*\}/,
    );
  });

  it("the Playwright side counts the test's time from its deadline, keeps the reserve, and sleeps for real", () => {
    const side = withoutComments(source(SIDE));
    // The deadline: the test's own timeout from the diagnostics' construction, which each spec
    // makes right after test.setTimeout with the same value (pinned above).
    expect(functionBody(side, "  constructor(").trim()).toBe(
      "this.deadline = Date.now() + options.testTimeoutMs;",
    );
    expect(side).toContain("private readonly deadline: number;");
    expect(side.match(/this\.deadline\b/g) ?? []).toHaveLength(2);
    const [args] = callArgs(functionBody(side, "  async step<T>("), "diagnoseStep");
    // The spec's name, which names its reserve (DIAGNOSED_SPECS), and the time left against it.
    expect(args).toMatch(
      /^\{ spec: this\.options\.spec, step: options\.step, change: options\.change \}, options\.observers \?\? \[\], \{/,
    );
    expect(args).toContain("remainingMs: () => this.deadline - Date.now(),");
    // The poller waits for real between reads.
    expect(args).toContain("sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),");
    // The step runner budgets the failure work against that time and the spec's reserve.
    const step = source(STEP);
    expect(step).toContain(
      "const reserve = DIAGNOSED_SPECS[this.info.spec]?.reserveMs ?? FAILURE_WORK_MS * 3;",
    );
    expect(step).toContain("const budget = failureBudgetMs(Number(deps.remainingMs()), reserve);");
  });

  it("the Playwright side removes every listener it adds, and follows only what it should", () => {
    const side = withoutComments(source(SIDE));
    // B's writes: four listeners on, the same four off in the remover it returns.
    const writes = functionBody(side, "function followWrites(");
    const pairs = (verb: "on" | "off") =>
      [...writes.matchAll(new RegExp(`page\\.${verb}\\("(\\w+)", (\\w+)\\);`, "g"))].map(
        (m) => `${m[1]} ${m[2]}`,
      );
    expect(pairs("on")).toEqual([
      "request onRequest",
      "response onResponse",
      "requestfinished onFinished",
      "requestfailed onFailed",
    ]);
    expect(pairs("off")).toEqual(pairs("on"));
    expect(writes).toMatch(/return \(\) => \{\s*(?:page\.off\("\w+", \w+\);\s*){4}\};\s*$/);
    // A write answered with 400 or more has its PostgREST code read; a failed one keeps its error
    // word; a finished one its time.
    expect(writes).toMatch(
      /if \(status >= 400\)\s*log\.code\(r, within\(res\.text\(\)\.then\(pgCodeFromBody\), WRITE_CODE_MS, "unreadable"\)\);/,
    );
    expect(writes).toContain(
      'const onFailed = (r: Request) => log.fail(r, r.failure()?.errorText ?? "");',
    );
    expect(writes).toContain("const onFinished = (r: Request) => log.finish(r);");
    expect(writes).toContain("const onResponse = (res: Response) => {");
    expect(writes).toContain("if (method) log.start(r, method);");
    // A's frames: only Realtime websockets, each frame listener removed by the tab's detach.
    const frames = functionBody(side, "  followFrames(");
    expect(frames).toMatch(
      /const onSocket = \(ws: WebSocket\) => \{\s*if \(!isRealtimeSocketUrl\(ws\.url\(\)\)\) return;/,
    );
    expect(frames).toContain('ws.on("framereceived", onFrame);');
    expect(frames).toContain('page.on("websocket", onSocket);');
    expect(frames).toMatch(
      /const detach = \(\) => \{\s*page\.off\("websocket", onSocket\);\s*for \(const \{ ws, onFrame \} of sockets\.splice\(0\)\) ws\.off\("framereceived", onFrame\);\s*\};/,
    );
    expect(frames).toContain("this.tabs.set(tab, { page, log, detach });");
    // dispose() detaches every tab, each inside its own try, then forgets them.
    expect(functionBody(side, "  dispose(")).toMatch(
      /^\s*for \(const \{ detach \} of this\.tabs\.values\(\)\) \{\s*try \{\s*detach\(\);\s*\} catch \{\s*\}\s*\}\s*this\.tabs\.clear\(\);\s*$/,
    );
    // The reads: the game's row by id only (select=id), joined, the own row, auth's health.
    expect(functionBody(side, "async function probeGameRow(")).toContain(
      "`${be.base}/rest/v1/hosted_games?select=id&id=eq.${encodeURIComponent(gameId)}`",
    );
    expect(functionBody(side, "async function probeAuthHealth(")).toContain(
      "`${be.base}/auth/v1/health`",
    );
    const db = functionBody(side, "async function readDbTruth(");
    expect(db).toContain("`${be.base}/rest/v1/hosted_games?select=joined&id=eq.${game}`");
    expect(db).toMatch(
      /`\$\{be\.base\}\/rest\/v1\/game_participants\?select=id&game_id=eq\.\$\{game\}` \+\s*`&user_id=eq\.\$\{encodeURIComponent\(s\.userId\)\}`/,
    );
    expect(side.match(/\/rest\/v1\/|\/auth\/v1\//g) ?? []).toHaveLength(4);
  });

  /**
   * Each spec's steps, as wired: per step its name, change and actor; which of A's tabs is followed
   * under which key; and the page each observer key names (what its read and a wait on it use).
   */
  const WIRING: Record<
    keyof typeof SPECS,
    {
      steps: [step: string, change: "join" | "leave", actor: string][];
      follows: string[];
      pages: Record<string, string>;
    }
  > = {
    "e2e/join-cross-device-roster.spec.ts": {
      steps: [
        ["join", "join", "bDetail"],
        ["leave", "leave", "bDetail"],
      ],
      follows: ['aDetail, "aDetail"', 'aFeed, "aFeed"', 'aMap, "aMap"', 'aProfile, "aProfile"'],
      pages: {
        aDetail: "aDetail",
        aFeed: "aFeed",
        aMap: "aMap",
        aProfile: "aProfile",
        bDetail: "bDetail",
      },
    },
    "e2e/roster-realtime-reconnect.spec.ts": {
      steps: [
        ["INSERT", "join", "bDetail"],
        ["DELETE", "leave", "bDetail"],
        ["reconnect", "join", "bDetail"],
        ["cleanup leave", "leave", "bDetail"],
      ],
      follows: ['aDetail, "aDetail"'],
      pages: { aDetail: "aDetail", bDetail: "bDetail" },
    },
    "e2e/join-realtime-cross-views.spec.ts": {
      steps: [
        ["join", "join", "detailPage"],
        ["leave", "leave", "detailPage"],
      ],
      follows: ['feedPage, "feed"', 'profilePage, "profile"'],
      // The feed's badge is read off its card, a locator on the feed tab.
      pages: { feedBadge: "feedCard", profileLink: "profilePage", feedCount: "feedPage" },
    },
  };

  it("each spec's diagnostics carry its own reserve, and dispose() runs first in its finally", () => {
    const paths = Object.keys(SPECS) as (keyof typeof SPECS)[];
    const names = paths.map((path) => /e2e\/(.+)\.spec\.ts$/.exec(path)![1]!);
    expect([...names].sort()).toEqual(Object.keys(DIAGNOSED_SPECS).sort());
    for (const [path, name] of paths.map((p, i) => [p, names[i]!] as const)) {
      const src = withoutComments(source(path));
      // One diagnostics object, made with this spec's name (so DIAGNOSED_SPECS gives its reserve),
      // and every step run through it.
      expect(src.match(/new RealtimeDiagnostics\(/g) ?? [], path).toHaveLength(1);
      expect(src, path).toMatch(
        new RegExp(
          `const diag = new RealtimeDiagnostics\\(\\{\\s*spec: "${name}",\\s*gameId: GAME_ID,`,
        ),
      );
      expect(src.match(/\.step\(/g) ?? [], path).toHaveLength(SPECS[path].steps);
      expect(src.match(/\bdiag\.step\(/g) ?? [], path).toHaveLength(SPECS[path].steps);
      // The frame listeners go first, before the cleanup that may wait on the backend.
      expect(src.match(/\} finally \{/g) ?? [], path).toHaveLength(1);
      expect(src, path).toMatch(/\} finally \{\s*diag\.dispose\(\);/);
    }
  });

  it("each spec's steps name their actor, change, followed tabs, observers and waits as wired", () => {
    for (const [path, wiring] of Object.entries(WIRING)) {
      const src = withoutComments(source(path));
      const pageNames = Object.values(wiring.pages);
      const pagesIn = (text: string) =>
        pageNames.filter((p) => new RegExp(`\\b${p}\\b`).test(text));
      // Each of A's tabs followed under its own key.
      expect(callArgs(src, "diag.followFrames"), path).toEqual(wiring.follows);
      // Each observer reads the page its key names, and no other.
      const listAt = src.indexOf("const observers = (change: Change): ObserverSpec[] => [");
      expect(listAt, path).toBeGreaterThan(-1);
      const list = src.slice(listAt, src.indexOf("];", listAt));
      const reads = [
        ...list
          .replace(/\s+/g, " ")
          .matchAll(/\{ key: "(\w+)", read: (.*?), (?:\.\.\.beforeAfter\(|before: )/g),
      ];
      expect(reads.map((m) => m[1]).sort(), path).toEqual(Object.keys(wiring.pages).sort());
      for (const [, key, read] of reads)
        expect(pagesIn(read!), `${path}: ${key} reads ${read}`).toEqual([wiring.pages[key!]]);
      const steps = callArgs(src, "diag.step");
      expect(steps).toHaveLength(wiring.steps.length);
      steps.forEach((args, i) => {
        const [name, change, actor] = wiring.steps[i]!;
        const m =
          /^\{ step: "([^"]+)", change: "(\w+)", actor: (\w+), observers: observers\("(\w+)"\) \}, async \(step\) => \{([\s\S]*)\}$/.exec(
            args,
          );
        expect(m, `${path}: ${args.slice(0, 120)}`).not.toBeNull();
        expect(m!.slice(1, 5), path).toEqual([name, change, actor, change]);
        const body = m![5]!;
        // B's action is the actor's own join or leave, as the change says, and nothing else.
        expect(body.match(/\b(?:joinFreeRun|leaveFreeRun)\(\w+\)/g), `${path}: ${name}`).toEqual([
          `${change === "join" ? "joinFreeRun" : "leaveFreeRun"}(${actor})`,
        ]);
        // Each wait named comes right before it, on the page its observer names.
        const named = [...body.matchAll(/step\.waitingOn\("(\w+)"\);/g)];
        expect(named.length, `${path}: ${name}`).toBeGreaterThan(0);
        named.forEach((w, j) => {
          const end = named[j + 1]?.index ?? body.length;
          const wait = body.slice(w.index! + w[0].length, end);
          expect(wait, `${path}: ${name} ${w[1]}`).toMatch(/^\s*await /);
          expect(pagesIn(wait), `${path}: ${name} waits on ${w[1]}: ${wait}`).toEqual([
            wiring.pages[w[1]!],
          ]);
        });
      });
    }
  });
});
