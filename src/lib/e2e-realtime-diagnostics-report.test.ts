import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CO_LEADS,
  FAILURE_WORK_MS,
  FRAME_SLACK_MS,
  FrameLog,
  MAX_FRAME_EVENTS,
  OBSERVER_VERDICTS,
  SIGNALS,
  VERDICTS,
  WriteLog,
  classify,
  formatStepReport,
  pgCodeFromBody,
  type ChannelEvent,
  type DbTick,
  type FrameWindow,
  type HttpRead,
  type ObserverReading,
  type StepReport,
  type TabFrames,
} from "../../e2e/helpers/realtime-diagnostics-core";

/**
 * Tests of the failure-only diagnostics of the realtime roster-count specs, part 2: the observers,
 * the classification of a failed step (fixed verdicts, co-leads and signals) and the printed report
 * in every shape, with hostile values forced through it. Part 1 is e2e-realtime-diagnostics.test.ts.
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

// ---------------------------------------------------------------------------------------------
// Reports and their classification.
// ---------------------------------------------------------------------------------------------

const ok = <T>(value: T, msTaken = 80): HttpRead<T> => ({
  outcome: "ok",
  status: 200,
  ms: msTaken,
  value,
});
const tick = (atMs: number, joined: number, row: "present" | "absent"): DbTick => ({
  atMs,
  joined: ok(joined),
  row: ok(row),
});

function emptyWindow(): FrameWindow {
  return {
    updates: [],
    participants: [],
    closes: { hosted: 0, all: 0 },
    errors: { hosted: 0, all: 0 },
    replyErrors: { hosted: 0, all: 0 },
    system: [],
    systemCount: 0,
    notKept: dropped(0),
    controlNotKept: dropped(0),
  };
}

/** A window's count of dropped events, exact. */
const dropped = (count: number) => ({ count, sinceOpened: false });

/** One event of one of A's watched channels, `atMs` after the step started. */
const ev = (
  atMs: number,
  what: ChannelEvent["what"],
  status = "none",
  extension = "none",
): ChannelEvent => ({ atMs, what, status, extension });

/** A channel that joined and confirmed its subscription when the tab first loaded. */
const HEALTHY: ChannelEvent[] = [
  ev(-60_000, "join reply", "ok"),
  ev(-59_900, "system", "ok", "postgres_changes"),
];

/** A tab's frames; `channel` is its hosted_games channel, `own` its own game_participants one. */
function tabFrames(
  tab: TabFrames["tab"],
  during: Partial<FrameWindow> = {},
  after: Partial<FrameWindow> = {},
  channel: ChannelEvent[] = HEALTHY,
  own: ChannelEvent[] = HEALTHY,
): TabFrames {
  return {
    tab,
    during: { ...emptyWindow(), ...during },
    after: { ...emptyWindow(), ...after },
    channels: {
      hosted_games: { events: channel, dropped: 0 },
      "own participants": { events: own, dropped: 0 },
    },
    totals: {
      frames: 40,
      binary: 0,
      unparsed: 0,
      updates: 1,
      otherHosted: 12,
      otherGameParticipants: 2,
      otherParticipants: 3,
      closes: 0,
      errors: 0,
      system: 2,
      lastUpdate: { commit: "2026-12-17T01:45:20.123Z", joined: 1 },
    },
    socketsOpen: ["realtime socket", "dev server socket"],
  };
}

const leaveObservers = (detail: number, feed: number, b: number): ObserverReading[] => [
  { key: "aDetail", value: detail, before: 1, expected: 0 },
  { key: "aFeed", value: feed, before: 1, expected: 0 },
  { key: "bDetail", value: b, before: 1, expected: 0 },
];

/** The leave of join-cross-device-roster failing on A's header: DB changed, no frame on A. */
function leaveReport(over: Partial<StepReport> = {}): StepReport {
  return {
    spec: "join-cross-device-roster",
    step: "leave",
    change: "leave",
    subject: "aDetail",
    phase: null,
    phaseMs: null,
    flipMs: 2_140,
    failedMs: 22_160,
    db: {
      ticks: [tick(0, 1, "present"), tick(1_100, 0, "absent"), tick(2_200, 0, "absent")],
      limitReached: false,
    },
    writes: {
      records: [
        { method: "DELETE", startMs: 2_200, durationMs: 180, status: 204, code: null, error: null },
        { method: "DELETE", startMs: 2_410, durationMs: 95, status: 204, code: null, error: null },
      ],
      dropped: 0,
    },
    frames: [tabFrames("aDetail"), tabFrames("aFeed")],
    observers: leaveObservers(1, 1, 1),
    probe: { game: ok(null, 85), auth: ok(null, 40) },
    budgetMs: FAILURE_WORK_MS,
    collectedMs: 1_210,
    cutShort: false,
    ...over,
  };
}

/** A classification, checked to hold only fixed values (VERDICTS, CO_LEADS and the rest). */
const fixed = (c: ReturnType<typeof classify>) => {
  expect(Object.keys(VERDICTS)).toContain(c.verdict);
  expect(Object.keys(CO_LEADS)).toContain(c.fits);
  expect(OBSERVER_VERDICTS).toContain(c.observers);
  for (const s of c.signals) expect(Object.keys(SIGNALS)).toContain(s);
  return c;
};

describe("classify", () => {
  it("DB changed, no frame on A, all observers stale: Realtime delivery", () => {
    const c = fixed(classify(leaveReport()));
    expect(c).toEqual({
      verdict: "no-frame",
      observers: "all observers stale",
      fits: "delivery",
      signals: [],
    });
  });

  it("DB changed, no frame on A, only A's detail stale: A's channel", () => {
    const c = fixed(classify(leaveReport({ observers: leaveObservers(1, 0, 0) })));
    expect(c.verdict).toBe("no-frame");
    expect(c.observers).toBe("only A's detail header stale");
    expect(c.fits).toBe("channel");
  });

  it("B's own view alone beside A's stale header does not make it A's channel", () => {
    // roster-realtime-reconnect's INSERT: B's POST answered 201, the row is in the DB, no frame on
    // A's detail tab and no trouble on its channel. B's header (B is the writer) is the only other
    // observer: whether it could be read must not change what the evidence fits.
    const insert = (b: number | "unreadable") =>
      leaveReport({
        spec: "roster-realtime-reconnect",
        step: "INSERT",
        change: "join",
        db: { ticks: [tick(0, 0, "absent"), tick(1_000, 1, "present")], limitReached: false },
        writes: {
          records: [
            {
              method: "POST",
              startMs: 2_000,
              durationMs: 120,
              status: 201,
              code: null,
              error: null,
            },
          ],
          dropped: 0,
        },
        frames: [tabFrames("aDetail")],
        observers: [
          { key: "aDetail", value: 0, before: 0, expected: 1 },
          { key: "bDetail", value: b, before: 0, expected: 1 },
        ],
      });
    expect(fixed(classify(insert(1)))).toEqual({
      verdict: "no-frame",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "delivery",
      signals: [],
    });
    expect(classify(insert("unreadable"))).toEqual({
      verdict: "no-frame",
      observers: "no other observer read",
      fits: "delivery",
      signals: [],
    });
    expect(formatStepReport(insert(1))).toContain(
      "observers: only A's detail header stale (the only other view read is B's own)",
    );
    // Trouble on A's channel still fits the channel.
    const deaf = {
      ...insert(1),
      frames: [tabFrames("aDetail", {}, {}, [...HEALTHY, ev(3_000, "phx_close")])],
    };
    expect(classify(deaf).fits).toBe("channel");
    // Another of A's views current beside B's: only A's header stale, so A's channel.
    const roster = leaveReport({ observers: leaveObservers(1, 0, 0) });
    expect(classify(roster)).toMatchObject({
      observers: "only A's detail header stale",
      fits: "channel",
    });
    // B's view alone, not with A's tab followed: undetermined, not the channel.
    expect(classify({ ...insert(1), frames: [] })).toMatchObject({
      verdict: "frames-not-tracked",
      fits: "undetermined",
    });
  });

  it("names trouble on A's channel: phx_close, phx_error, an error reply, a system error", () => {
    const frames = [
      tabFrames("aDetail", {}, {}, [
        ...HEALTHY,
        ev(3_000, "phx_close"),
        ev(3_100, "phx_error"),
        ev(3_200, "error reply", "timeout"),
        ev(3_300, "system", "error", "postgres_changes"),
      ]),
    ];
    const c = fixed(classify(leaveReport({ frames })));
    expect(c.verdict).toBe("no-frame");
    expect(c.fits).toBe("channel");
    expect(c.signals).toEqual([
      "subject-close",
      "subject-error",
      "subject-reply-error",
      "subject-system-error",
      "channel-unconfirmed",
    ]);
    // Trouble the channel got over (it rejoined and confirmed) still names what happened, and the
    // evidence still fits the channel, but it is not left unconfirmed.
    const over = classify(
      leaveReport({
        frames: [
          tabFrames("aDetail", {}, {}, [
            ...HEALTHY,
            ev(3_000, "phx_close"),
            ev(4_000, "join reply", "ok"),
          ]),
        ],
      }),
    );
    expect(over.signals).toEqual(["subject-close"]);
    expect(over.fits).toBe("channel");
  });

  it("a channel that went deaf before the step: a system error at the first load, never confirmed", () => {
    // realtime-js does not act on system frames: the channel looked SUBSCRIBED, but the server
    // said its postgres_changes subscription failed, when the tab first loaded.
    const deaf = [
      ev(-98_100, "join reply", "ok"),
      ev(-98_000, "system", "error", "postgres_changes"),
    ];
    const report = leaveReport({ frames: [tabFrames("aDetail", {}, {}, deaf)] });
    const c = fixed(classify(report));
    expect(c).toEqual({
      verdict: "no-frame",
      observers: "all observers stale",
      fits: "channel",
      signals: ["channel-unconfirmed"],
    });
    const text = formatStepReport(report);
    expect(text).toContain(
      "signals: A's hosted_games channel reported an error or closed (since the tab opened) and did not confirm its subscription after it",
    );
    expect(text).toContain(
      "    hosted_games channel until the wait ended (times after the step started): system frames postgres_changes error 1; join replies ok 1; phx_close 0, phx_error 0, error replies 0; last system frame -98000 ms postgres_changes error; last join reply -98100 ms ok; subscription not confirmed after its last error or close",
    );
    // A later confirmation clears it: the evidence then fits late or missing delivery.
    const confirmed = classify(
      leaveReport({
        frames: [tabFrames("aDetail", {}, {}, [...deaf, ev(-50_000, "join reply", "ok")])],
      }),
    );
    expect(confirmed).toMatchObject({ verdict: "no-frame", fits: "delivery", signals: [] });
    // A confirmation only after the wait ended does not count.
    const tooLate = classify(
      leaveReport({
        frames: [tabFrames("aDetail", {}, {}, [...deaf, ev(30_000, "join reply", "ok")])],
      }),
    );
    expect(tooLate.signals).toEqual(["channel-unconfirmed"]);
    expect(tooLate.fits).toBe("channel");
  });

  it("judges the channel the observer's view is fed by: a link or a badge on A's own game_participants channel", () => {
    // The profile link comes from the viewer's own game_participants channel (games-store), not
    // from hosted_games: trouble on that channel is the channel's; on hosted_games it says nothing.
    const deaf = [
      ev(-98_100, "join reply", "ok"),
      ev(-98_000, "system", "error", "postgres_changes"),
    ];
    const profile = (hosted: ChannelEvent[], own: ChannelEvent[]) =>
      leaveReport({
        subject: "aProfile",
        observers: [
          { key: "aProfile", value: true, before: true, expected: false },
          ...leaveObservers(1, 1, 1).slice(1),
        ],
        frames: [tabFrames("aProfile", {}, {}, hosted, own)],
      });
    const ownDeaf = profile(HEALTHY, deaf);
    expect(fixed(classify(ownDeaf))).toEqual({
      verdict: "no-frame",
      observers: "all observers stale",
      fits: "channel",
      signals: ["channel-unconfirmed"],
    });
    const text = formatStepReport(ownDeaf);
    expect(text).toContain(
      "signals: A's own participants channel reported an error or closed (since the tab opened) and did not confirm its subscription after it",
    );
    expect(text).toContain(
      "    own participants channel until the wait ended (times after the step started): system frames postgres_changes error 1; join replies ok 1; phx_close 0, phx_error 0, error replies 0; last system frame -98000 ms postgres_changes error; last join reply -98100 ms ok; subscription not confirmed after its last error or close",
    );
    expect(text).toContain(
      "    hosted_games channel until the wait ended (times after the step started): system frames postgres_changes ok 1; join replies ok 1; phx_close 0, phx_error 0, error replies 0; last system frame -59900 ms postgres_changes ok; last join reply -60000 ms ok; no error or close",
    );
    const during = [...HEALTHY, ev(3_000, "phx_close"), ev(3_100, "system", "error", "presence")];
    expect(classify(profile(HEALTHY, during)).signals).toEqual([
      "subject-close",
      "subject-system-error",
      "channel-unconfirmed",
    ]);
    expect(formatStepReport(profile(HEALTHY, during))).toContain(
      "signals: A's tab got phx_close on its own participants channel; A's tab got a system frame with status error on its own participants channel;",
    );
    // The same trouble on the hosted_games channel is not the profile link's.
    expect(classify(profile(deaf, HEALTHY))).toMatchObject({ fits: "delivery", signals: [] });
    expect(classify(profile(during, HEALTHY)).signals).toEqual([]);
    // And a header is judged on hosted_games, whatever its tab's own game_participants channel says.
    const header = leaveReport({ frames: [tabFrames("aDetail", {}, {}, HEALTHY, deaf)] });
    expect(classify(header)).toMatchObject({ verdict: "no-frame", fits: "delivery", signals: [] });
    const hostedDeaf = leaveReport({ frames: [tabFrames("aDetail", {}, {}, deaf, HEALTHY)] });
    expect(formatStepReport(hostedDeaf)).toContain(
      "signals: A's hosted_games channel reported an error or closed",
    );
    // A tab whose channel record is missing judges nothing of it.
    const missing = { ...tabFrames("aProfile"), channels: undefined as never };
    expect(classify({ ...ownDeaf, frames: [missing] })).toMatchObject({
      verdict: "no-frame",
      fits: "delivery",
      signals: [],
    });
    expect(formatStepReport({ ...ownDeaf, frames: [missing] })).toContain(
      "    own participants channel until the wait ended (times after the step started): system frames none; join replies none; phx_close 0, phx_error 0, error replies 0; last system frame none; last join reply none; no error or close",
    );
  });

  it("write not visible in DB: B's write failed or stalled", () => {
    const report = leaveReport({
      db: { ticks: [tick(0, 1, "present"), tick(1_000, 1, "present")], limitReached: false },
      writes: {
        records: [
          {
            method: "DELETE",
            startMs: 2_200,
            durationMs: 5_000,
            status: 503,
            code: "PGRST003",
            error: null,
          },
          {
            method: "DELETE",
            startMs: 2_300,
            durationMs: 40,
            status: null,
            code: null,
            error: "net::err_connection_reset",
          },
          {
            method: "DELETE",
            startMs: 2_400,
            durationMs: null,
            status: null,
            code: null,
            error: null,
          },
        ],
        dropped: 0,
      },
    });
    const c = fixed(classify(report));
    expect(c.verdict).toBe("write-not-visible");
    expect(c.fits).toBe("write");
    expect(c.signals).toEqual(["write-http-error", "write-failed", "write-open"]);
  });

  it("frame on A, header unchanged (or view unchanged): the app", () => {
    const withFrame = [
      tabFrames("aDetail", {
        updates: [{ atMs: 2_500, commit: "2026-12-17T01:45:23.000Z", joined: 0 }],
      }),
    ];
    const c = fixed(classify(leaveReport({ frames: withFrame })));
    expect(c.verdict).toBe("frame-header-unchanged");
    expect(c.fits).toBe("app");
    // A frame carrying another count is not the change.
    const stale = [
      tabFrames("aDetail", {
        updates: [{ atMs: 2_500, commit: "x", joined: 1 }],
      }),
    ];
    expect(classify(leaveReport({ frames: stale })).verdict).toBe("no-frame");
    // A presence observer waits on a participant change.
    const profile = leaveReport({
      subject: "aProfile",
      observers: [
        { key: "aProfile", value: true, before: true, expected: false },
        ...leaveObservers(0, 0, 0).slice(1),
      ],
      frames: [
        tabFrames("aProfile", {
          participants: [{ atMs: 2_600, type: "DELETE", game: "unknown" }],
        }),
      ],
    });
    expect(fixed(classify(profile)).verdict).toBe("frame-view-unchanged");
    expect(classify({ ...profile, frames: [tabFrames("aProfile")] }).verdict).toBe("no-frame");
  });

  it("a busy shared sandbox never pushes the game's UPDATE out; dropped frames are never 'no frame'", () => {
    const hosted = (id: string, joined: number) =>
      JSON.stringify([
        null,
        null,
        "realtime:hosted_games:all",
        "postgres_changes",
        { data: { table: "hosted_games", type: "UPDATE", record: { id, joined, title: TITLE } } },
      ]);
    const roster = JSON.stringify([
      null,
      null,
      `realtime:game_participants:roster:${GAME}`,
      "postgres_changes",
      { data: { table: "game_participants", type: "DELETE" } },
    ]);
    // A's own channel's changes for another game: counted only, never in the game's list.
    const ownOther = JSON.stringify([
      null,
      null,
      `realtime:game_participants:me:${UUID}`,
      "postgres_changes",
      { data: { table: "game_participants", type: "INSERT", record: { game_id: "g2" } } },
    ]);
    const tab = (log: FrameLog): TabFrames => ({
      tab: "aDetail",
      during: log.window(0, 22_160, 0),
      after: log.window(22_161, 30_000, 0),
      totals: log.totalsNow(),
      channels: log.channels(22_160, 0),
      socketsOpen: null,
    });
    // The game's UPDATE at +1500 ms, then 300 other changes (and as many roster changes, and A's
    // own changes for another game) before the wait ends; A's header stays stale.
    let t = 0;
    const busy = new FrameLog(GAME, () => t);
    t = 1_500;
    busy.received(hosted(GAME, 0));
    for (let i = 0; i < 300; i++) {
      t = 1_600 + i * 10;
      busy.received(hosted(`g${i + 9}`, i));
      busy.received(roster);
      busy.received(ownOther);
    }
    const kept = fixed(classify(leaveReport({ frames: [tab(busy)] })));
    expect(kept).toMatchObject({ verdict: "frame-header-unchanged", fits: "app" });
    const text = formatStepReport(leaveReport({ frames: [tab(busy)] }));
    expect(text).toContain(
      "hosted_games UPDATE for the game 1 [+1500 ms commit unreadable joined 0]",
    );
    expect(text).toContain(
      "other hosted_games changes 300, own participants channel changes for other games 300, participant changes on other channels 300",
    );
    expect(text).not.toContain("not kept");
    expectClean(text);

    // More of the game's own events than a tab keeps, the last dropped during the step: the
    // change may have been one of them, so not "no frame"; and the frames line says so.
    const flood = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 25; i++) {
      t = 1_000 + i;
      flood.received(hosted(GAME, 1));
    }
    const lost = leaveReport({ frames: [tab(flood)] });
    expect(fixed(classify(lost))).toMatchObject({
      verdict: "frames-not-kept",
      fits: "undetermined",
    });
    expect(formatStepReport(lost)).toContain(
      "verdict: DB changed, some of A's frames for the game or with no game id were not kept",
    );
    expect(formatStepReport(lost)).toMatch(
      /A's detail tab frames during the step \(times after the step started\): .*; system frames 0; 25 of the events for the game or with no game id not kept\n/,
    );
    // Caught up after the wait with none of its frames kept: undetermined, not late delivery.
    expect(classify({ ...lost, observers: leaveObservers(0, 0, 0) }).fits).toBe("undetermined");
    // Nor a late frame: what came after the wait may have come during it too.
    t = 25_000;
    flood.received(hosted(GAME, 0));
    expect(classify(leaveReport({ frames: [tab(flood)] })).signals).not.toContain("late-frame");
    // Dropped before the step started: nothing of the step can be missing; no frame is no frame.
    const old = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 25; i++) {
      t = -60_000 + i;
      old.received(hosted(GAME, 1));
    }
    expect(classify(leaveReport({ frames: [tab(old)] })).verdict).toBe("no-frame");
    expect(formatStepReport(leaveReport({ frames: [tab(old)] }))).not.toContain("not kept");
    // 800 of the game's events dropped before the step, and just 1 of the step's: that window
    // lost 1 (not the tab's 801), and 1 is enough to leave "no frame" unknown.
    const one = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 800; i++) {
      t = -60_000 + i;
      one.received(hosted(GAME, 1));
    }
    t = 500; // the step's own event, the oldest still kept
    one.received(hosted(GAME, 1));
    for (let i = 0; i < MAX_FRAME_EVENTS; i++) {
      t = 23_000 + i; // after the wait: they push the step's event out
      one.received(hosted(GAME, 1));
    }
    const onlyOne = leaveReport({ frames: [tab(one)] });
    expect(onlyOne.frames !== "unreadable" && onlyOne.frames[0]!.during.notKept).toEqual(
      dropped(1),
    );
    expect(fixed(classify(onlyOne))).toMatchObject({
      verdict: "frames-not-kept",
      fits: "undetermined",
    });
    expect(formatStepReport(onlyOne)).toMatch(
      /A's detail tab frames during the step \(times after the step started\): hosted_games UPDATE for the game 0; .*; system frames 0; 1 of the events for the game or with no game id not kept\n/,
    );
    // When the tab no longer knows when its oldest drops came, it says how many since it opened.
    expect(
      formatStepReport(
        leaveReport({
          frames: [tabFrames("aDetail", { notKept: { count: 1_100, sinceOpened: true } })],
        }),
      ),
    ).toContain(
      "system frames 0; 1100 of the events for the game or with no game id not kept since the tab opened\n",
    );

    // Over MAX_FRAME_EVENTS system frames on another channel during the step, and no frame for the
    // game: none of the game's events was dropped, so no frame is no frame, and the channels' own
    // dropped events are printed apart.
    const sys = JSON.stringify([
      null,
      null,
      "realtime:other",
      "system",
      { status: "ok", extension: "presence" },
    ]);
    const chatty = new FrameLog(GAME, () => t);
    for (let i = 0; i < MAX_FRAME_EVENTS + 5; i++) {
      t = 1_000 + i;
      chatty.received(sys);
    }
    const loud = leaveReport({ frames: [tab(chatty)] });
    expect(fixed(classify(loud))).toMatchObject({ verdict: "no-frame", fits: "delivery" });
    const loudText = formatStepReport(loud);
    expect(loudText).toMatch(
      /A's detail tab frames during the step \(times after the step started\): .*; system frames 300 \[.*\]; 5 channel events not kept\n/,
    );
    expect(loudText).not.toContain("of the events for the game or with no game id not kept");
    expect(
      formatStepReport(
        leaveReport({
          frames: [tabFrames("aDetail", { controlNotKept: { count: 7, sinceOpened: true } })],
        }),
      ),
    ).toContain("; 7 channel events not kept since the tab opened\n");
  });

  it("A caught up after the wait: late delivery, or the app when the frame came in time", () => {
    const c = fixed(
      classify(
        leaveReport({
          observers: leaveObservers(0, 0, 0),
          frames: [
            tabFrames(
              "aDetail",
              {},
              {
                updates: [{ atMs: 23_000, commit: "x", joined: 0 }],
              },
            ),
          ],
        }),
      ),
    );
    expect(c.verdict).toBe("caught-up");
    expect(c.fits).toBe("delivery");
    expect(c.signals).toContain("late-frame");
    const inTime = [
      tabFrames("aDetail", {
        updates: [{ atMs: 2_300, commit: "x", joined: 0 }],
      }),
    ];
    expect(classify(leaveReport({ observers: leaveObservers(0, 0, 0), frames: inTime })).fits).toBe(
      "app",
    );
  });

  it("B's flip not seen, DB unreadable, frames not followed", () => {
    const noFlip = fixed(
      classify(
        leaveReport({
          flipMs: null,
          db: { ticks: [], limitReached: false },
          writes: { records: [], dropped: 0 },
        }),
      ),
    );
    expect(noFlip).toMatchObject({ verdict: "flip-not-seen", fits: "undetermined" });
    expect(noFlip.signals).toContain("no-write");
    const refused = leaveReport({
      flipMs: null,
      writes: {
        records: [
          { method: "POST", startMs: 10, durationMs: 50, status: 403, code: "42501", error: null },
        ],
        dropped: 0,
      },
    });
    expect(classify(refused)).toMatchObject({ verdict: "flip-not-seen", fits: "write" });

    const unreadable = leaveReport({
      db: {
        ticks: [
          {
            atMs: 0,
            joined: { outcome: "timeout", ms: 2_500 },
            row: { outcome: "skipped", reason: "stopped" },
          },
          {
            atMs: 3_500,
            joined: { outcome: "http-error", status: 503, ms: 2_100, code: "PGRST003" },
            row: { outcome: "failed", ms: 3, error: "ECONNRESET" },
          },
        ],
        limitReached: false,
      },
    });
    const c = fixed(classify(unreadable));
    expect(c).toMatchObject({ verdict: "db-unreadable", fits: "undetermined" });
    expect(c.signals).toEqual(expect.arrayContaining(["db-reads-failed", "db-slow"]));

    expect(classify(leaveReport({ frames: [] }))).toMatchObject({
      verdict: "frames-not-tracked",
      fits: "delivery",
    });
    expect(
      classify(leaveReport({ frames: "unreadable", observers: leaveObservers(1, 0, 0) })),
    ).toMatchObject({ verdict: "frames-not-tracked", fits: "channel" });
    expect(classify(leaveReport({ frames: [], observers: leaveObservers(1, 1, 0) }))).toMatchObject(
      { verdict: "frames-not-tracked", fits: "undetermined" },
    );
  });

  it("names the rest of the signals", () => {
    const report = leaveReport({
      db: {
        ticks: [tick(0, 1, "present"), tick(1_000, 0, "absent"), tick(2_000, 1, "present")],
        limitReached: true,
      },
      writes: { records: [], dropped: 0 },
      probe: { game: ok(null, 2_500), auth: { outcome: "failed", ms: 3, error: "ECONNRESET" } },
      cutShort: true,
    });
    const c = fixed(classify(report));
    expect(c.signals).toEqual(["no-write", "db-limit", "db-reverted", "probe-slow", "cut-short"]);
    expect(classify(leaveReport({ probe: "skipped" })).signals).toEqual(["no-time"]);
    // A probe that never put its answer together (the failure work was cut short) is a slow one.
    expect(classify(leaveReport({ probe: "unreadable" })).signals).toEqual(["probe-slow"]);
    // Each read on its own: one that timed out is slow; one whose bound the budget cut below
    // PROBE_MS, unanswered by then, is too little time (whichever read it is), never slow.
    const cut = { outcome: "cut", ms: 1_500 } as const;
    const unsent = { outcome: "skipped", reason: "no backend configured" } as const;
    const probes: [StepReport["probe"], string[]][] = [
      [{ game: { outcome: "timeout", ms: 3_000 }, auth: ok(null, 20) }, ["probe-slow"]],
      [{ game: unsent, auth: unsent }, []],
      [{ game: ok(null, 85), auth: cut }, ["no-time"]],
      [{ game: cut, auth: ok(null, 40) }, ["no-time"]],
      [{ game: cut, auth: cut }, ["no-time"]],
    ];
    for (const [probe, signals] of probes)
      expect(classify(leaveReport({ probe })).signals, JSON.stringify(probe)).toEqual(signals);
  });

  it("reads a join the other way round", () => {
    const join = leaveReport({
      step: "join",
      change: "join",
      db: { ticks: [tick(0, 0, "absent"), tick(1_000, 1, "present")], limitReached: false },
      observers: [
        { key: "aDetail", value: 0, before: 0, expected: 1 },
        { key: "aMap", value: 10, before: 10, expected: 9 },
      ],
      writes: {
        records: [
          { method: "POST", startMs: 2_000, durationMs: 120, status: 201, code: null, error: null },
        ],
        dropped: 0,
      },
    });
    expect(classify(join)).toMatchObject({
      verdict: "no-frame",
      observers: "all observers stale",
      fits: "delivery",
    });
    expect(
      classify({ ...join, db: { ticks: [tick(0, 0, "absent")], limitReached: false } }).verdict,
    ).toBe("write-not-visible");
  });
});

describe("classify: the end of the wait, the DB's count, and the reconnect's phases", () => {
  const updateAt = (atMs: number, joined = 0): Partial<FrameWindow> => ({
    updates: [{ atMs, commit: "2026-12-17T01:45:23.000Z", joined }],
  });
  const FAILED = 22_160;

  it("a frame in the last FRAME_SLACK_MS of the wait was never checked: late delivery, not the app", () => {
    const at = (atMs: number) =>
      classify(leaveReport({ frames: [tabFrames("aDetail", updateAt(atMs))] }));
    expect(fixed(at(FAILED - 100))).toMatchObject({
      verdict: "frame-at-end",
      fits: "delivery",
    });
    expect(at(FAILED - FRAME_SLACK_MS + 1).verdict).toBe("frame-at-end");
    expect(at(FAILED - FRAME_SLACK_MS)).toMatchObject({
      verdict: "frame-header-unchanged",
      fits: "app",
    });
    expect(at(FAILED)).toMatchObject({ verdict: "frame-at-end", fits: "delivery" });
    // Caught up after the wait with the frame only at its end: late delivery too.
    const caught = (atMs: number) =>
      classify(
        leaveReport({
          observers: leaveObservers(0, 0, 0),
          frames: [tabFrames("aDetail", updateAt(atMs))],
        }),
      );
    expect(caught(FAILED - 100)).toMatchObject({ verdict: "caught-up", fits: "delivery" });
    expect(caught(FAILED - FRAME_SLACK_MS)).toMatchObject({ verdict: "caught-up", fits: "app" });
    expect(VERDICTS["frame-at-end"]).toBe("frame on A only at the end of the wait");
  });

  it("a change seen both during and after the wait is not a late frame", () => {
    const both = classify(
      leaveReport({ frames: [tabFrames("aDetail", updateAt(2_500), updateAt(23_000))] }),
    );
    expect(both.signals).not.toContain("late-frame");
    const afterOnly = classify(
      leaveReport({ frames: [tabFrames("aDetail", {}, updateAt(23_000))] }),
    );
    expect(afterOnly.signals).toContain("late-frame");
  });

  it("DB count is not the count A waited for: the row changed, the joined count did not follow", () => {
    // The row is present, but hosted_games.joined stays at 1 while A waits for 2.
    const join = leaveReport({
      step: "join",
      change: "join",
      db: { ticks: [tick(0, 1, "absent"), tick(1_000, 1, "present")], limitReached: false },
      observers: [
        { key: "aDetail", value: 1, before: 1, expected: 2 },
        { key: "aMap", value: 9, before: 9, expected: 8, capacity: 10 },
        { key: "bDetail", value: 2, before: 1, expected: 2 },
      ],
      writes: {
        records: [
          { method: "POST", startMs: 2_000, durationMs: 120, status: 201, code: null, error: null },
        ],
        dropped: 0,
      },
    });
    expect(fixed(classify(join))).toMatchObject({
      verdict: "db-count-mismatch",
      fits: "undetermined",
    });
    const text = formatStepReport(join);
    expect(text).toContain("verdict: DB count is not the count A waited for");
    expect(text).toContain("A waited for joined 2, the DB's joined after the change: 1");
    // The map's spots left map through the capacity: 8 spots of 10 is joined 2.
    const map = { ...join, subject: "aMap" as const };
    expect(classify(map).verdict).toBe("db-count-mismatch");
    expect(formatStepReport(map)).toContain(
      "A waited for joined 2, the DB's joined after the change: 1",
    );
    const agrees = {
      ...map,
      db: { ticks: [tick(0, 1, "absent"), tick(1_000, 2, "present")], limitReached: false },
    };
    // (A's map tab is not followed in this report, so the verdict goes on to that.)
    expect(classify(agrees).verdict).toBe("frames-not-tracked");
    // Without a capacity the map says nothing about the count.
    const noCapacity = {
      ...map,
      observers: map.observers.map((o) => (o.key === "aMap" ? { ...o, capacity: null } : o)),
    };
    expect(classify(noCapacity).verdict).toBe("frames-not-tracked");
    expect(formatStepReport(noCapacity)).not.toContain("A waited for joined");
  });

  it("the reconnect's offline check: A showing the change while offline is its own verdict", () => {
    const offline = (value: number | null) =>
      leaveReport({
        spec: "roster-realtime-reconnect",
        step: "reconnect",
        change: "join",
        subject: null,
        phase: "offline",
        phaseMs: 2_300,
        failedMs: 4_900,
        db: { ticks: [tick(0, 1, "present")], limitReached: false },
        // The deliberate outage closed A's channel: that says nothing here.
        frames: [tabFrames("aDetail", {}, {}, [...HEALTHY, ev(100, "phx_close")])],
        observers: [
          { key: "aDetail", value, before: 0, expected: 1 },
          { key: "bDetail", value: 1, before: 0, expected: 1 },
        ],
      });
    const leak = fixed(classify(offline(1)));
    expect(leak).toMatchObject({ verdict: "offline-leak", fits: "none" });
    expect(leak.signals).toEqual([]);
    expect(classify(offline(null))).toMatchObject({
      verdict: "offline-not-baseline",
      fits: "none",
    });
    const text = formatStepReport(offline(1));
    expect(text).toContain(
      "the reconnect step failed in the check that A's detail header keeps its baseline while A is offline.",
    );
    expect(text).toContain("verdict: A showed the change while offline");
    expect(text).toContain(
      "evidence fits: none of them (this check expects A to miss the change while offline)",
    );
    expect(text).toContain(
      "B's flip at +2140 ms; offline phase from +2300 ms; the wait ended at +4900 ms",
    );
  });

  // The reconnect step's resync phase: A comes back online at PHASE, the wait ends at END.
  const PHASE = 5_000;
  const END = 30_000;
  const resync = (tab: TabFrames | null, aValue = 0, b: number | "unreadable" = 1) =>
    leaveReport({
      spec: "roster-realtime-reconnect",
      step: "reconnect",
      change: "join",
      subject: "aDetail",
      phase: "resync",
      phaseMs: PHASE,
      failedMs: END,
      db: { ticks: [tick(0, 1, "present")], limitReached: false },
      frames: tab ? [tab] : [],
      observers: [
        { key: "aDetail", value: aValue, before: 0, expected: 1 },
        { key: "bDetail", value: b, before: 0, expected: 1 },
      ],
    });
  /** When the step started on the clock of aDetailTab's FrameLog. */
  const STEP = 60_000;
  /** A's detail tab, as its FrameLog keeps it: `feed` gets the frames at the times it sets. */
  const aDetailTab = (feed: (at: (t: number, frame: string) => void) => void): TabFrames => {
    let now = 0;
    const log = new FrameLog(GAME, () => now);
    log.received(
      JSON.stringify(["1", "1", "realtime:hosted_games:all", "phx_reply", { status: "ok" }]),
    );
    feed((t, frame) => {
      now = t;
      log.received(frame);
    });
    return {
      tab: "aDetail",
      during: log.window(STEP, STEP + END, STEP),
      after: log.window(STEP + END + 1, STEP + END + 10_000, STEP),
      totals: log.totalsNow(),
      channels: log.channels(STEP + END, STEP),
      socketsOpen: ["realtime socket"],
    };
  };
  const hostedUpdate = (id: string, joined: number) =>
    JSON.stringify([
      null,
      null,
      "realtime:hosted_games:all",
      "postgres_changes",
      {
        data: {
          table: "hosted_games",
          type: "UPDATE",
          commit_timestamp: "2026-12-17T01:45:23.000Z",
          record: { id, joined, title: TITLE },
        },
      },
    ]);
  /** A's channel rejoined (its "ok" join reply, realtime-js's SUBSCRIBED) at `atMs`. */
  const rejoinedAt = (atMs: number) =>
    tabFrames("aDetail", {}, {}, [...HEALTHY, ev(atMs, "join reply", "ok")]);

  it("the reconnect's resync, held frames: the UPDATE that came once A was back online decides first", () => {
    // Chromium's setOffline held the socket's frames and delivered them in a burst the moment A
    // was back online: the game's UPDATE with the DB's new count among other games' changes.
    const held = aDetailTab((at) => {
      for (let i = 0; i < 40; i++) at(STEP + PHASE + 20 + i, hostedUpdate(`g${i + 9}`, i));
      at(STEP + PHASE + 30, hostedUpdate(GAME, 1));
    });
    expect(held.during.updates).toEqual([
      { atMs: PHASE + 30, commit: "2026-12-17T01:45:23.000Z", joined: 1 },
    ]);
    const app = fixed(classify(resync(held)));
    expect(app).toEqual({
      verdict: "frame-header-unchanged",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "app",
      signals: [],
    });
    const text = formatStepReport(resync(held));
    expect(text).toContain(
      "the reconnect step failed while waiting on A's detail header (the resync after A came back online).",
    );
    expect(text).toContain("verdict: frame on A, header unchanged");
    expect(text).toContain("evidence fits: A received the change but did not show it in time");
    expect(text).toContain("hosted_games UPDATE for the game 1 [+5030 ms commit");
    expect(text).toContain("other hosted_games changes 40");
    expect(text).toContain("resync phase from +5000 ms");
    expectClean(text);
    // The same held UPDATE in the wait's last FRAME_SLACK_MS was never checked: late delivery.
    const atEnd = tabFrames("aDetail", updateAt(END - 100, 1));
    expect(fixed(classify(resync(atEnd)))).toMatchObject({
      verdict: "frame-at-end",
      fits: "delivery",
    });
    expect(classify(resync(tabFrames("aDetail", updateAt(END - FRAME_SLACK_MS, 1))))).toMatchObject(
      { verdict: "frame-header-unchanged", fits: "app" },
    );
    // Only after the wait ended: late delivery, named both ways.
    const after = tabFrames("aDetail", {}, updateAt(END + 400, 1));
    expect(fixed(classify(resync(after)))).toEqual({
      verdict: "frame-after-wait",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "delivery",
      signals: ["late-frame"],
    });
    expect(formatStepReport(resync(after))).toContain(
      "verdict: frame on A only after the wait ended",
    );
    // A frame first, even with the channel rejoined: the held frame is what reached A.
    const both = {
      ...rejoinedAt(PHASE + 800),
      during: { ...emptyWindow(), ...updateAt(PHASE + 900, 1) },
    };
    expect(classify(resync(both))).toMatchObject({
      verdict: "frame-header-unchanged",
      fits: "app",
    });
    // One carrying another count is not the change.
    expect(classify(resync(tabFrames("aDetail", updateAt(PHASE + 300, 0)))).verdict).toBe(
      "no-frame-no-rejoin",
    );
    expect(classify(resync(tabFrames("aDetail", updateAt(PHASE, 1)))).verdict).toBe(
      "frame-header-unchanged",
    );
  });

  it("the reconnect's resync, a frame while A was offline: A had the change, never 'delivery'", () => {
    // The game's UPDATE with the new count reached A before it was back online (A is offline from
    // before the step until the phase), and A's header stayed stale.
    const offline = tabFrames("aDetail", updateAt(PHASE - 1, 1));
    expect(fixed(classify(resync(offline)))).toEqual({
      verdict: "frame-while-offline",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "app",
      signals: [],
    });
    const text = formatStepReport(resync(offline));
    expect(text).toContain(
      "verdict: frame on A while it was offline, not shown after it came back online",
    );
    expect(text).toContain("evidence fits: A received the change but did not show it in time");
    expect(text).toContain("hosted_games UPDATE for the game 1 [+4999 ms commit");
    for (const atMs of [0, 2_140, PHASE - 1])
      expect(classify(resync(tabFrames("aDetail", updateAt(atMs, 1)))).verdict).toBe(
        "frame-while-offline",
      );
    // Before a frame at the end of the wait, after the wait or a rejoin: A had it first.
    for (const tab of [
      tabFrames("aDetail", {
        updates: [...updateAt(1_000, 1).updates!, ...updateAt(END - 100, 1).updates!],
      }),
      tabFrames("aDetail", updateAt(1_000, 1), updateAt(END + 400, 1)),
      { ...rejoinedAt(PHASE + 800), during: { ...emptyWindow(), ...updateAt(1_000, 1) } },
    ])
      expect(classify(resync(tab))).toMatchObject({ verdict: "frame-while-offline", fits: "app" });
    // An offline frame and a held one in time: the held one names it, the app either way.
    expect(
      classify(
        resync(
          tabFrames("aDetail", {
            updates: [...updateAt(1_000, 1).updates!, ...updateAt(PHASE + 30, 1).updates!],
          }),
        ),
      ),
    ).toMatchObject({ verdict: "frame-header-unchanged", fits: "app" });
    // The change reached A before the wait ended: no late frame, even with another after it.
    expect(
      classify(resync(tabFrames("aDetail", updateAt(1_000, 1), updateAt(END + 400, 1)))).signals,
    ).not.toContain("late-frame");
    // Caught up after the wait, with the change on A since it was offline: the app, too.
    expect(classify(resync(offline, 1))).toMatchObject({ verdict: "caught-up", fits: "app" });
    // Another count while offline is not the change.
    expect(classify(resync(tabFrames("aDetail", updateAt(PHASE - 1, 0)))).verdict).toBe(
      "no-frame-no-rejoin",
    );
    // A frame at the phase's very start came once A was back online: judged as a held frame
    // (here only in the wait's last FRAME_SLACK_MS), not as one from while it was offline.
    const short = (atMs: number) =>
      classify({
        ...resync(tabFrames("aDetail", updateAt(atMs, 1))),
        failedMs: PHASE + 1_000,
      });
    expect(short(PHASE)).toMatchObject({ verdict: "frame-at-end", fits: "delivery" });
    expect(short(PHASE - 1)).toMatchObject({ verdict: "frame-while-offline", fits: "app" });
  });

  it("the reconnect's resync, no held frame: the rejoin, else no frame and no rejoin", () => {
    // No frame and no rejoin: Realtime did not deliver the change, unless the channel shows trouble.
    const quiet = fixed(classify(resync(tabFrames("aDetail"))));
    expect(quiet).toEqual({
      verdict: "no-frame-no-rejoin",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "delivery",
      signals: [],
    });
    expect(formatStepReport(resync(tabFrames("aDetail")))).toContain(
      "verdict: DB changed, no frame on A after it came back online, and its hosted_games channel did not rejoin",
    );
    // Trouble before A came back online (setOffline keeps the socket: these frames are the
    // server's, not the outage's), never confirmed after it, and no frame and no rejoin: A's
    // channel, as in any other step.
    const beforeStep = [...HEALTHY, ev(-5_000, "system", "error", "postgres_changes")];
    const beforePhase = [...HEALTHY, ev(2_000, "phx_error"), ev(2_100, "phx_close")];
    for (const events of [beforeStep, beforePhase]) {
      expect(fixed(classify(resync(tabFrames("aDetail", {}, {}, events))))).toEqual({
        verdict: "no-frame-no-rejoin",
        observers: "only A's detail header stale (the only other view read is B's own)",
        fits: "channel",
        signals: ["channel-unconfirmed"],
      });
    }
    const deafText = formatStepReport(resync(tabFrames("aDetail", {}, {}, beforeStep)));
    expect(deafText).toContain("evidence fits: A's channel closed, errored or joined but deaf");
    expect(deafText).toContain(
      "signals: A's hosted_games channel reported an error or closed (since the tab opened) and did not confirm its subscription after it",
    );
    expect(deafText).toContain("subscription not confirmed after its last error or close");
    // The same evidence outside the resync gives the same co-lead.
    expect(
      classify({
        ...resync(tabFrames("aDetail", {}, {}, beforeStep)),
        step: "INSERT",
        phase: null,
        phaseMs: null,
      }),
    ).toMatchObject({ verdict: "no-frame", fits: "channel", signals: ["channel-unconfirmed"] });
    // A rejoin after A was back online confirms it away: the resync's reload is what failed.
    for (const events of [beforeStep, beforePhase])
      expect(
        fixed(
          classify(
            resync(
              tabFrames("aDetail", {}, {}, [...events, ev(PHASE + 1_000, "join reply", "ok")]),
            ),
          ),
        ),
      ).toMatchObject({ verdict: "rejoined-no-resync", fits: "resync", signals: [] });
    // So does a confirmation before the phase: no trouble left, Realtime delivery.
    expect(
      classify(
        resync(tabFrames("aDetail", {}, {}, [...beforePhase, ev(3_000, "join reply", "ok")])),
      ),
    ).toMatchObject({ verdict: "no-frame-no-rejoin", fits: "delivery", signals: [] });
    // A held frame still decides first.
    expect(
      classify(resync(tabFrames("aDetail", updateAt(PHASE + 30, 1), {}, beforeStep))),
    ).toMatchObject({
      verdict: "frame-header-unchanged",
      fits: "app",
      signals: ["channel-unconfirmed"],
    });
    // Trouble after A was back online, never confirmed away: the channel.
    const deaf = [...HEALTHY, ev(PHASE + 500, "system", "error", "postgres_changes")];
    expect(classify(resync(tabFrames("aDetail", {}, {}, deaf)))).toMatchObject({
      verdict: "no-frame-no-rejoin",
      fits: "channel",
      signals: ["subject-system-error", "channel-unconfirmed"],
    });
    // Rejoined (SUBSCRIBED, which runs the reload), but A did not resync.
    expect(fixed(classify(resync(rejoinedAt(PHASE + 1_000))))).toMatchObject({
      verdict: "rejoined-no-resync",
      fits: "resync",
      signals: [],
    });
    expect(formatStepReport(resync(rejoinedAt(PHASE + 1_000)))).toContain(
      "evidence fits: A rejoined but its resync reload did not show the change in time",
    );
    // A rejoin before A was back online is not the resync's.
    expect(classify(resync(rejoinedAt(PHASE - 1))).verdict).toBe("no-frame-no-rejoin");
    // Trouble after the rejoin, never confirmed again: the channel.
    const lost = tabFrames("aDetail", {}, {}, [
      ...HEALTHY,
      ev(PHASE + 1_000, "join reply", "ok"),
      ev(PHASE + 2_000, "phx_close"),
    ]);
    expect(classify(resync(lost))).toMatchObject({
      verdict: "rejoined-no-resync",
      fits: "channel",
      signals: ["subject-close", "channel-unconfirmed"],
    });
    // The tab dropped some of the game's events during the step: never "no frame".
    const someLost = tabFrames("aDetail", { notKept: dropped(4) });
    expect(fixed(classify(resync(someLost)))).toMatchObject({
      verdict: "frames-not-kept",
      fits: "undetermined",
    });
    expect(classify(resync(tabFrames("aDetail", { notKept: dropped(4) }, {}, deaf)))).toMatchObject(
      {
        verdict: "frames-not-kept",
        fits: "channel",
      },
    );
    // Dropped frames during the wait and the change only after it: it may have come during the
    // wait too, so not "only after the wait ended", and not a late frame.
    const lateButLost = tabFrames("aDetail", { notKept: dropped(4) }, updateAt(END + 400, 1));
    expect(fixed(classify(resync(lateButLost)))).toEqual({
      verdict: "frames-not-kept",
      observers: "only A's detail header stale (the only other view read is B's own)",
      fits: "undetermined",
      signals: [],
    });
    expect(
      classify(resync(tabFrames("aDetail", { notKept: dropped(1) }, updateAt(END + 400, 1))))
        .verdict,
    ).toBe("frames-not-kept");
    // The DB's count is not the one A waited for; A's tab not followed.
    expect(
      classify({
        ...resync(tabFrames("aDetail")),
        db: { ticks: [tick(0, 2, "present")], limitReached: false },
      }),
    ).toMatchObject({ verdict: "db-count-mismatch", fits: "undetermined" });
    expect(classify(resync(null))).toMatchObject({
      verdict: "frames-not-tracked",
      fits: "undetermined",
    });
  });

  it("the reconnect's resync, caught up after the wait: what came, and when", () => {
    const caught = (tab: TabFrames | null) => classify(resync(tab, 1));
    expect(fixed(caught(tabFrames("aDetail", updateAt(PHASE + 30, 1))))).toMatchObject({
      verdict: "caught-up",
      fits: "app",
    });
    expect(caught(tabFrames("aDetail", updateAt(END - 100, 1))).fits).toBe("delivery");
    // A late held frame fits delivery.
    expect(caught(tabFrames("aDetail", {}, updateAt(END + 400, 1))).fits).toBe("delivery");
    expect(caught(rejoinedAt(PHASE + 1_000)).fits).toBe("resync");
    expect(caught(tabFrames("aDetail")).fits).toBe("delivery");
    expect(
      caught(tabFrames("aDetail", {}, {}, [...HEALTHY, ev(PHASE + 500, "phx_error")])).fits,
    ).toBe("channel");
    expect(caught(tabFrames("aDetail", { notKept: dropped(2) })).fits).toBe("undetermined");
    // Caught up with the change only after the wait, but some of the wait's frames dropped: the
    // change may have come during it, so undetermined, not late delivery.
    expect(
      fixed(caught(tabFrames("aDetail", { notKept: dropped(2) }, updateAt(END + 400, 1)))),
    ).toMatchObject({ verdict: "caught-up", fits: "undetermined", signals: [] });
    expect(caught(tabFrames("aDetail", { notKept: dropped(1) }, updateAt(END + 400, 1))).fits).toBe(
      "undetermined",
    );
    // With a rejoin as well: the rejoin's reload.
    expect(
      caught({
        ...rejoinedAt(PHASE + 1_000),
        during: { ...emptyWindow(), notKept: dropped(2) },
        after: { ...emptyWindow(), ...updateAt(END + 400, 1) },
      }).fits,
    ).toBe("resync");
    expect(caught(null).fits).toBe("undetermined");
  });
});

describe("formatStepReport", () => {
  it("prints the classified report, every value from a formatter", () => {
    const text = formatStepReport(
      leaveReport({
        db: {
          ticks: [
            tick(0, 1, "present"),
            tick(1_100, 0, "absent"),
            {
              atMs: 2_300,
              joined: { outcome: "timeout", ms: 2_500 },
              row: { outcome: "skipped", reason: "stopped" },
            },
            {
              atMs: 5_000,
              joined: { outcome: "http-error", status: 503, ms: 30, code: "PGRST003" },
              row: ok("absent", 70),
            },
          ],
          limitReached: false,
        },
        frames: [
          tabFrames(
            "aDetail",
            {
              system: [
                {
                  atMs: 500,
                  channel: "hosted_games",
                  status: "error",
                  extension: "postgres_changes",
                },
              ],
              systemCount: 1,
            },
            {},
            [...HEALTHY, ev(500, "system", "error", "postgres_changes")],
          ),
        ],
        observers: [
          { key: "aDetail", value: 1, before: 1, expected: 0 },
          { key: "aFeed", value: 0, before: 1, expected: 0 },
          { key: "aMap", value: "unreadable", before: 9, expected: 10 },
          { key: "aProfile", value: false, before: true, expected: false },
          { key: "bDetail", value: 0, before: 1, expected: 0 },
        ],
        probe: {
          game: ok(null, 85),
          auth: { outcome: "failed", ms: 12, error: "net::err_connection_reset" },
        },
      }),
    );
    expect(text.split("\n")).toEqual([
      "[realtime diagnostics] join-cross-device-roster: the leave step failed while waiting on A's detail header. A is the observing device or tab, B the one that joins or leaves; collected in the background, printed only on failure.",
      "  verdict: DB changed, no frame on A",
      "  observers: only A's detail header stale",
      "  evidence fits: A's channel closed, errored or joined but deaf",
      "  signals: some DB reads failed, timed out or were refused; some DB reads took over 2000 ms; A's tab got a system frame with status error on its hosted_games channel; A's hosted_games channel reported an error or closed (since the tab opened) and did not confirm its subscription after it; the latency probe was slow (over 2000 ms), timed out or failed",
      "  timeline (ms after the step started): B's flip at +2140 ms; the wait ended at +22160 ms",
      "  B's game_participants writes (2, times after the step started): DELETE HTTP 204 code none at +2200 ms, 180 ms; DELETE HTTP 204 code none at +2410 ms, 95 ms",
      "  DB truth (B's session, about every 1000 ms from B's flip; times after the flip): 4 reads; joined: 2 HTTP 200, 1 timed out, 1 HTTP 503, median 80 ms, max 2500 ms; own row: 3 HTTP 200, 1 skipped (stopped), median 80 ms, max 80 ms",
      "    own row absent (as expected) from +1100 ms; joined 1 at +0 ms, then joined 0 at +1100 ms; last read at +5000 ms: joined HTTP 503 code PGRST003 in 30 ms, own row absent; A waited for joined 0, the DB's joined after the change: 0",
      "    reads that did not answer 2xx: joined at +2300 ms timed out after 2500 ms; joined at +5000 ms HTTP 503 code PGRST003 in 30 ms",
      "  A's detail tab frames during the step (times after the step started): hosted_games UPDATE for the game 0; own participants channel changes for the game or with no game id INSERT 0, DELETE 0, UPDATE 0; phx_close 0 (hosted_games 0); phx_error 0 (hosted_games 0); error replies 0 (hosted_games 0); system frames 1 [+500 ms hosted_games postgres_changes error]",
      "    after the wait ended: hosted_games UPDATE for the game 0; own participants channel changes for the game or with no game id INSERT 0, DELETE 0, UPDATE 0; phx_close 0 (hosted_games 0); phx_error 0 (hosted_games 0); error replies 0 (hosted_games 0); system frames 0",
      "    since the tab opened: 40 frames (0 binary, 0 unparsed), hosted_games UPDATE for the game 1 (last commit 2026-12-17T01:45:20.123Z, joined 1), other hosted_games changes 12, own participants channel changes for other games 2, participant changes on other channels 3, phx_close 0, phx_error 0, system 2; sockets open now: realtime socket, dev server socket",
      "    hosted_games channel until the wait ended (times after the step started): system frames postgres_changes ok 1, postgres_changes error 1; join replies ok 1; phx_close 0, phx_error 0, error replies 0; last system frame +500 ms postgres_changes error; last join reply -60000 ms ok; subscription not confirmed after its last error or close",
      "    own participants channel until the wait ended (times after the step started): system frames postgres_changes ok 1; join replies ok 1; phx_close 0, phx_error 0, error replies 0; last system frame -59900 ms postgres_changes ok; last join reply -60000 ms ok; no error or close",
      "  observers at failure: A's detail header 1 (expected 0, before 1, stale); A's feed card count 0 (expected 0, before 1, current); A's map spots left unreadable (expected 10, before 9, unreadable); A's profile link absent (expected absent, before present, current); B's detail header 0 (expected 0, before 1, current)",
      "  latency probe: game row read HTTP 200 in 85 ms; auth health failed (net::err_connection_reset) after 12 ms",
      "  diagnostics took 1210 ms of a 5000 ms bound",
    ]);
    // The last guard (cleanText) changed nothing in an ordinary report.
    expect(text).not.toContain("(…)");
    expectClean(text);
  });

  it("prints every other shape of each line", () => {
    const text = formatStepReport(
      leaveReport({
        step: "reconnect",
        spec: "roster-realtime-reconnect",
        change: "join",
        subject: null,
        flipMs: null,
        db: { ticks: [], limitReached: false },
        writes: "unreadable",
        frames: "unreadable",
        observers: [],
        probe: "skipped",
        cutShort: true,
        budgetMs: 0,
        collectedMs: 0,
      }),
    );
    expect(text).toContain(
      "the reconnect step failed before B's flip was seen (in B's join or leave). A is the observing",
    );
    expect(text).toContain("verdict: B's flip not seen, so no DB truth");
    expect(text).toContain("observers: observers unreadable");
    expect(text).toContain("evidence fits: undetermined");
    expect(text).toContain(
      "signals: too little test time was left for the observers and the probe; the diagnostics hit their time bound",
    );
    expect(text).toContain("B's flip not seen; the wait ended at +22160 ms");
    expect(text).toContain("B's game_participants writes: unreadable");
    expect(text).toContain("DB truth: not read (B's flip was not seen)");
    expect(text).toContain("frames: unreadable");
    expect(text).toContain("observers at failure: none in this spec");
    expect(text).toContain("latency probe: skipped (too little test time left)");
    expect(text).toContain("diagnostics took 0 ms of a 0 ms bound (cut short)");

    const more = formatStepReport(
      leaveReport({
        db: { ticks: [], limitReached: false },
        writes: {
          records: [
            {
              method: "POST",
              startMs: 10,
              durationMs: null,
              status: null,
              code: null,
              error: null,
            },
            {
              method: "POST",
              startMs: 20,
              durationMs: 30,
              status: null,
              code: null,
              error: "ECONNRESET",
            },
            { method: "DELETE", startMs: 30, durationMs: 40, status: 500, code: null, error: null },
            {
              method: "DELETE",
              startMs: 40,
              durationMs: 40,
              status: 409,
              code: "unreadable",
              error: null,
            },
          ],
          dropped: 2,
        },
        frames: [],
        observers: [
          { key: "aDetail", value: null, before: 1, expected: 0 },
          { key: "aFeed", value: "skipped", before: 1, expected: 0 },
          { key: "feedCount", value: 3, before: null, expected: null },
          { key: "feedBadge", value: true, before: false, expected: true },
        ],
        probe: "unreadable",
      }),
    );
    expect(more).toContain(
      "B's game_participants writes (4, times after the step started): POST no answer at +10 ms, still open; POST failed (ECONNRESET) at +20 ms, 30 ms; DELETE HTTP 500 code not read at +30 ms, 40 ms; DELETE HTTP 409 code unreadable at +40 ms, 40 ms; +2 not kept",
    );
    expect(more).toContain("DB truth: no read finished before the wait ended");
    expect(more).toContain("frames: no tab followed");
    expect(more).toContain(
      "observers at failure: A's detail header not shown (expected 0, before 1, not shown); A's feed card count skipped (expected 0, before 1, skipped); the feed tab's card count 3; the feed tab's Joined badge present (expected present, before absent, current)",
    );
    expect(more).toContain("latency probe: unreadable");

    const none = formatStepReport(leaveReport({ writes: { records: [], dropped: 0 } }));
    expect(none).toContain("B's game_participants writes: none seen");
    expect(none).toContain("signals: no game_participants write by B was seen");

    const limit = formatStepReport(
      leaveReport({
        db: { ticks: [tick(0, 1, "present"), tick(1_000, 1, "present")], limitReached: true },
        frames: [
          {
            ...tabFrames("aMap", {
              updates: Array.from({ length: 8 }, (_, i) => ({
                atMs: i,
                commit: "2026-12-17T01:45:20.123Z",
                joined: 1,
              })),
              participants: [
                { atMs: 2_300, type: "DELETE", game: "unknown" },
                { atMs: 2_400, type: "DELETE", game: "game" },
                { atMs: 2_500, type: "INSERT", game: "game" },
              ],
            }),
            socketsOpen: [],
          },
          {
            ...tabFrames("feed"),
            socketsOpen: null,
            totals: { ...tabFrames("feed").totals, lastUpdate: null },
          },
        ],
      }),
    );
    expect(limit).toContain("own row never absent (expected absent)");
    expect(limit).toContain("the poller stopped after 40 reads");
    expect(limit).toContain("A's map tab frames during the step");
    expect(limit).toContain(
      "hosted_games UPDATE for the game 8 [+0 ms commit 2026-12-17T01:45:20.123Z joined 1,",
    );
    expect(limit).toContain("+5 ms commit 2026-12-17T01:45:20.123Z joined 1, …]");
    expect(limit).toContain(
      "own participants channel changes for the game or with no game id INSERT 1, DELETE 2, UPDATE 0, 1 with no game id (first at +2300 ms)",
    );
    expect(limit).toContain("; sockets open now: none");
    expect(limit).toContain("the feed tab frames during the step");
    expect(limit).toMatch(
      /hosted_games UPDATE for the game 1, other hosted_games changes 12, own participants channel changes for other games 2, participant changes on other channels 3, phx_close 0, phx_error 0, system 2\n/,
    );
    expect(limit).toContain("verdict: write not visible in DB");
    expect(limit).toContain("evidence fits: B's write failed or stalled");
  });

  it("prints only fixed words, digits and ISO times, whatever the values held", () => {
    // Values no formatter should ever be handed, forced through the types: none of them may print.
    const hostile = leaveReport({
      spec: TITLE as never,
      step: EMAIL as never,
      subject: UUID as never,
      db: {
        ticks: [
          {
            atMs: 0,
            joined: { outcome: "ok", status: 200, ms: 80, value: TITLE as never },
            row: { outcome: "ok", status: 200, ms: 80, value: EMAIL as never },
          },
          {
            atMs: 900,
            joined: { outcome: "http-error", status: 401, ms: 80, code: JWT },
            row: {
              outcome: "failed",
              ms: 3,
              error: `${BACKEND}/rest/v1/game_participants?user_id=eq.${UUID}`,
            },
          },
          {
            atMs: 1_800,
            joined: { outcome: "skipped", reason: EMAIL as never },
            row: { outcome: "weird" } as never,
          },
        ],
        limitReached: false,
      },
      writes: {
        records: [
          {
            method: UUID as never,
            startMs: 1,
            durationMs: 2,
            status: 400,
            code: `${EMAIL}`,
            error: null,
          },
          {
            method: "POST",
            startMs: 1,
            durationMs: 2,
            status: null,
            code: null,
            error: `net::ERR_X ${BACKEND}`,
          },
        ],
        dropped: 0,
      },
      frames: [
        {
          ...tabFrames(UUID as never, {
            updates: [{ atMs: 1, commit: TITLE, joined: UUID as never }],
            system: [
              {
                atMs: 1,
                channel: `realtime:game_participants:me:${UUID}` as never,
                status: JWT,
                extension: EMAIL,
              },
            ],
            systemCount: 1,
          }),
          socketsOpen: [`wss://${REF}.supabase.co/realtime/v1/websocket?apikey=${JWT}`],
          totals: {
            ...tabFrames("aDetail").totals,
            lastUpdate: { commit: UUID, joined: TITLE as never },
          },
        },
      ],
      observers: [
        { key: "aDetail", value: TITLE as never, before: EMAIL as never, expected: UUID as never },
        { key: JWT as never, value: 1, before: 1, expected: 0 },
      ],
      probe: {
        game: { outcome: "http-error", status: 400, ms: 3, code: `${UUID}` },
        auth: { outcome: "failed", ms: 3, error: `getaddrinfo ${REF}.supabase.co` },
      },
    });
    vi.stubEnv("VITE_SUPABASE_URL", BACKEND);
    const text = formatStepReport(hostile);
    expectClean(text);
    expect(text).toContain(
      "[realtime diagnostics] (spec): the (step) step failed while waiting on A.",
    );
    expect(text).toContain("other HTTP 400 code other");
    expect(text).toContain("a tab frames during the step");
    expect(text).toContain("sockets open now: other socket");
    expect(text).toContain(
      "observers at failure: A's detail header unreadable (expected unreadable, before unreadable, other); unreadable",
    );
  });

  it("prints a game's title, a user's id or e-mail nowhere even when a frame or a body carries them", () => {
    let t = 0;
    const log = new FrameLog(GAME, () => t);
    t = 2_000;
    log.received(
      JSON.stringify([
        "3",
        null,
        `realtime:game_participants:me:${UUID}`,
        "postgres_changes",
        {
          data: {
            table: "hosted_games",
            type: "UPDATE",
            commit_timestamp: "2026-12-17T01:45:21Z",
            record: {
              id: GAME,
              joined: 0,
              title: TITLE,
              contact: EMAIL,
              host_id: UUID,
              token: JWT,
            },
          },
        },
      ]),
    );
    log.received(
      JSON.stringify([
        "3",
        null,
        "realtime:hosted_games:all",
        "system",
        { status: "error", extension: "postgres_changes", message: `${EMAIL} ${UUID} ${JWT}` },
      ]),
    );
    const writes = new WriteLog(() => t, 0);
    const k = {};
    writes.start(k, "DELETE");
    writes.answer(k, 400);
    writes.code(
      k,
      Promise.resolve(
        pgCodeFromBody(
          JSON.stringify({
            code: "22P02",
            message: `invalid input syntax for type uuid: "${EMAIL}"`,
          }),
        ),
      ),
    );
    writes.finish(k);
    return writes.settle().then(() => {
      const text = formatStepReport(
        leaveReport({
          writes: writes.snapshot(),
          frames: [
            {
              tab: "aDetail",
              during: log.window(0, 10_000, 0),
              after: log.window(10_001, 20_000, 0),
              totals: log.totalsNow(),
              channels: log.channels(10_000, 0),
              socketsOpen: null,
            },
          ],
        }),
      );
      expectClean(text);
      expect(text).toContain("DELETE HTTP 400 code 22P02");
      expect(text).toContain("+2000 ms commit 2026-12-17T01:45:21.000Z joined 0");
      expect(text).toContain("system frames 1 [+2000 ms hosted_games postgres_changes error]");
      expect(text).toContain("verdict: frame on A, header unchanged");
      expect(text).toContain("evidence fits: A received the change but did not show it in time");
    });
  });
});
