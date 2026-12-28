import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HEADING_TEXTS,
  REDACTED,
  ROSTER_TEST_TIMEOUT_MS,
  RequestLedger,
  STALLED_REQUEST_MS,
  SURFACES_BUDGET_MS,
  SURFACE_ATTEMPT_MS,
  SURFACE_MIN_RELOAD_MS,
  SURFACE_POLL_MS,
  SurfaceNotReadyError,
  attemptBudget,
  canonicalLoader,
  classifyMiss,
  cleanText,
  crossDeviceTestTimeoutMs,
  formatFirstLoads,
  fixedText,
  formatSurfaceState,
  runSurfaceLoad,
  surfacesBudgetMs,
  type FixedText,
  type OpenRequest,
  type SurfaceMiss,
  type SurfaceState,
} from "../../e2e/helpers/surface-load-core";

/**
 * Tests of the first-load helper of the cross-device realtime specs
 * (e2e/helpers/surface-load-core.ts): the request ledger, the page description, and the
 * at-most-one-reload rule, with a fake clock and fake page. What a label or a path may print is in
 * e2e-surface-load-redaction.test.ts. No browser, no network, no Supabase project.
 */

const REF = "abcdefghijklmnopqrst";
const BACKEND = `https://${REF}.supabase.co`;
const UUID = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzZjJiOGMxZSIsInJvbGUiOiJhdXRoZW50aWNhdGVkIn0.c2lnbmF0dXJl";

describe("RequestLedger", () => {
  const info = (label: string, module = false) => ({
    label,
    where: "dev-server" as const,
    module,
  });
  const clocked = () => {
    const clock = { t: 1_000 };
    return { clock, ledger: new RequestLedger(() => clock.t) };
  };

  it("drops a request from the unfinished list once it finishes or fails", () => {
    const { clock, ledger } = clocked();
    const a = {};
    const b = {};
    const c = {};
    ledger.start(a, info("rest a"));
    ledger.start(b, info("rest b"));
    ledger.start(c, info("rest c"));
    clock.t += 500;
    ledger.finish(a, 200);
    ledger.fail(b, "net::ERR_ABORTED");
    expect(ledger.unfinished().map((o) => o.label)).toEqual(["rest c"]);
  });

  it("takes ages from the injected clock, the oldest first", () => {
    const { clock, ledger } = clocked();
    ledger.start({}, info("server fn first"));
    clock.t += 1_500;
    ledger.start({}, info("server fn second"));
    clock.t += 700;
    expect(ledger.unfinished()).toEqual([
      expect.objectContaining({ label: "server fn first", ageMs: 2_200 }),
      expect.objectContaining({ label: "server fn second", ageMs: 700 }),
    ]);
  });

  it("keeps only net::ERR_* codes and statuses of 400 or more", () => {
    const { ledger } = clocked();
    const keys = [{}, {}, {}, {}, {}, {}];
    keys.forEach((k, i) => ledger.start(k, info(`rest t${i}`)));
    ledger.finish(keys[0], 200);
    ledger.finish(keys[1], 503);
    ledger.fail(keys[2], `net::ERR_CONNECTION_RESET at ${BACKEND}/rest/v1/x?apikey=secret`);
    ledger.fail(keys[3], `Request failed: token=${JWT}`);
    ledger.finish(keys[4], 304);
    ledger.finish(keys[5], 400);
    expect(ledger.failures()).toEqual([
      { label: "rest t1", outcome: "HTTP 503" },
      { label: "rest t2", outcome: "net::ERR_CONNECTION_RESET" },
      { label: "rest t3", outcome: "failed" },
      { label: "rest t5", outcome: "HTTP 400" },
    ]);
    const summary = ledger.summary();
    expect(summary).not.toContain("apikey");
    expect(summary).not.toContain("eyJ");
    expect(summary).not.toContain(REF);
  });

  it("collapses the boot's modules into a count and the oldest", () => {
    const { clock, ledger } = clocked();
    ledger.start({}, info("module /src/routes/_tabs.feed.tsx", true));
    clock.t += 200;
    for (let i = 0; i < 37; i++) ledger.start({}, info(`module /src/m${i}.tsx`, true));
    clock.t += 14_000;
    ledger.start({}, info("server fn getMyAgeStatus"));
    clock.t += 3_100;
    expect(ledger.summary()).toBe(
      "unfinished: server fn getMyAgeStatus 3.1 s; " +
        "38 modules unfinished, oldest /src/routes/_tabs.feed.tsx 17.3 s; sockets open: none",
    );
  });

  it("caps the named list with +N more", () => {
    const { ledger } = clocked();
    for (let i = 0; i < 9; i++) ledger.start({}, info(`rest t${i}`));
    expect(ledger.summary(undefined, 6)).toMatch(/^unfinished: (rest t\d 0\.0 s, ){6}\+3 more;/);
  });

  it("lists only the second try's requests after mark(2)", () => {
    const { clock, ledger } = clocked();
    const open = {};
    const aborted = {};
    ledger.start(open, info("rest still open from the first try"));
    ledger.start(aborted, info("rest aborted in the first try"));
    ledger.fail(aborted, "net::ERR_ABORTED");
    ledger.mark(2);
    clock.t += 100;
    ledger.start({}, info("rest from the second try"));
    expect(ledger.unfinished().map((o) => o.label)).toEqual(["rest from the second try"]);
    expect(ledger.failures()).toEqual([]);
    expect(ledger.summary()).not.toContain("first try");
  });

  it("says which sockets are open", () => {
    const { ledger } = clocked();
    const rt = {};
    const hmr = {};
    ledger.socketOpened(rt, "realtime socket");
    ledger.socketOpened(hmr, "dev server socket");
    expect(ledger.summary()).toContain("sockets open: realtime socket, dev server socket");
    ledger.socketClosed(rt);
    expect(ledger.openSockets()).toEqual(["dev server socket"]);
  });
});

describe("formatSurfaceState", () => {
  it("prints the path only, never a query or fragment", () => {
    const text = formatSurfaceState({ path: "/feed?q=Friday%20Night#x", booted: true });
    expect(text).toContain("path /feed;");
    expect(text).not.toMatch(/Friday|[?#=]/);
    expect(formatSurfaceState({ path: `/games/${UUID}` })).toContain(`path /games/${REDACTED}`);
  });

  it("drops fields it does not know", () => {
    const state = {
      path: "/profile",
      booted: false,
      body: "Jordan's private note",
      url: `${BACKEND}/rest/v1/x?apikey=k`,
      cookies: "sb-access-token=abc",
    } as unknown as SurfaceState;
    const text = formatSurfaceState(state);
    expect(text).toBe("path /profile; booted no; showing no loader; headings []");
  });

  it("never prints a game's title as a heading or a status, only counts it", () => {
    const title = `Friday\u0007 Night\nRun ${"and more ".repeat(12)}`;
    const text = formatSurfaceState({ headings: [title], statuses: [title] });
    expect([...text].some((c) => c.charCodeAt(0) < 0x20)).toBe(false);
    expect(text).not.toMatch(/Friday|Night|and more/);
    expect(text).toBe('showing no loader; status ["+1 other"]; headings ["+1 other"]');
  });

  it("prints headings and statuses only from the surfaces' fixed texts, counts keeping their digits", () => {
    const text = formatSurfaceState({
      headings: [
        "Jordan Smith's Friday Night Run",
        "Roster (3/10)7 spots",
        "Upcoming",
        '2 results for "Friday Night Run"',
        "Jordan's games",
        "Jordan Smith's Friday Night Run",
      ],
      statuses: ["Jordan joined", "7 spots left", "Loading…", "Only 2 spots left — filling fast"],
    });
    expect(text).toContain(
      'status ["7 spots left","Loading…","Only 2 spots left — filling fast","+1 other"]',
    );
    expect(text).toContain(
      'headings ["Roster (3/10)","Upcoming","2 results for the search","+2 other"]',
    );
    expect(text).not.toMatch(/Jordan|Friday/);
  });

  it("fills a fixed text's counts with digits only", () => {
    expect(fixedText("Roster (12/20)", HEADING_TEXTS)).toBe("Roster (12/20)");
    expect(fixedText("A game's title", HEADING_TEXTS)).toBeNull();
    const loose: FixedText[] = [[/^Hi (\w+)$/, "Hi $1"]];
    expect(fixedText("Hi Jordan", loose)).toBe("Hi N");
    expect(fixedText("Hi 42", loose)).toBe("Hi 42");
  });

  it("removes duplicate statuses", () => {
    const text = formatSurfaceState({
      statuses: ["Loading…", "Loading…", " Loading… ", "3 spots"],
    });
    expect(text).toContain('status ["Loading…","3 spots"]');
  });

  it("names the app's loaders only from its fixed list, a search without the search", () => {
    const text = formatSurfaceState({
      loaders: [
        'No games match "Friday Night Run · 5v5"',
        "Loading…",
        "Jordan's profile",
        "Loading…",
      ],
    });
    expect(text).toContain('showing "No games match the search", "Loading…"');
    expect(text).not.toMatch(/Friday|Jordan/);
    expect(canonicalLoader("Couldn't load this game yet. Trying again…")).toBe(
      "Couldn't load this game yet",
    );
    expect(canonicalLoader("signed-out preview")).toBe("signed-out preview");
    expect(canonicalLoader("Some other text")).toBeNull();
  });

  it("prints when the app booted, how long since navigation, spinners and facts", () => {
    const text = formatSurfaceState({
      path: "/feed",
      booted: true,
      bootedMs: 1_400,
      sinceNavigationMs: 31_250,
      spinners: 2,
      facts: {
        "saved games": 3,
        "saved copy holds the game": true,
        sports: ["Soccer"],
        "max distance": null,
        "bad key!": "dropped",
        "user id": UUID,
      },
    });
    expect(text).toBe(
      "path /feed; booted yes at 1.4 s; 31.3 s since navigation; showing no loader; spinners 2; " +
        `headings []; facts: saved games 3, saved copy holds the game yes, sports Soccer, ` +
        `max distance none, user id other`,
    );
  });

  it("says a page could not be read without printing the error", () => {
    expect(formatSurfaceState({ closed: true })).toBe("the page is closed");
    expect(
      formatSurfaceState({
        unreadable: `page.evaluate: Execution context was destroyed, at ${BACKEND}/x?apikey=1`,
      }),
    ).toBe("could not read the page (it was navigating)");
    expect(formatSurfaceState({ unreadable: `boom token=${JWT}` })).toBe(
      "could not read the page (the read failed)",
    );
  });

  it("cleanText replaces URLs, e-mail addresses, JWTs, UUIDs and key=value pairs", () => {
    const text = cleanText(`see ${BACKEND}/x jo@example.com ${JWT} ${UUID} apikey=1`, 400);
    expect(text).toBe(`see ${REDACTED} ${REDACTED} ${REDACTED} ${REDACTED} ${REDACTED}`);
  });
});

describe("classifyMiss", () => {
  const req = (ageMs: number): OpenRequest => ({
    label: "rest x",
    where: "backend",
    module: false,
    ageMs,
  });

  it("is not-booted while the app has not set its boot flag", () => {
    expect(classifyMiss({ booted: false }, [])).toBe("not-booted");
    expect(classifyMiss({ unreadable: "navigating" }, [req(30_000)])).toBe("not-booted");
  });

  it("is waiting-on-requests once booted with a request open longer than 2 s", () => {
    expect(classifyMiss({ booted: true }, [req(STALLED_REQUEST_MS + 1)])).toBe(
      "waiting-on-requests",
    );
  });

  it("is idle once booted with nothing open that long", () => {
    expect(classifyMiss({ booted: true }, [])).toBe("idle");
    expect(classifyMiss({ booted: true }, [req(STALLED_REQUEST_MS)])).toBe("idle");
  });
});

describe("attemptBudget", () => {
  it("returns the cap when there is room", () => {
    expect(attemptBudget(0, 150_000, 30_000, 15_000)).toBe(30_000);
  });

  it("never goes past the deadline", () => {
    expect(attemptBudget(130_000, 150_000, 30_000, 15_000)).toBe(20_000);
  });

  it("gives a try exactly the minimum when that is what is left", () => {
    expect(attemptBudget(135_000, 150_000, 30_000, 15_000)).toBe(15_000);
  });

  it("returns null below the minimum, or with no time left", () => {
    expect(attemptBudget(140_000, 150_000, 30_000, 15_000)).toBeNull();
    expect(attemptBudget(150_000, 150_000, 30_000, 1)).toBeNull();
    expect(attemptBudget(160_000, 150_000, 30_000, 1)).toBeNull();
  });
});

describe("budgets", () => {
  it("are the documented values", () => {
    expect(SURFACE_ATTEMPT_MS).toBe(30_000);
    expect(SURFACE_MIN_RELOAD_MS).toBe(15_000);
    expect(SURFACES_BUDGET_MS).toBe(150_000);
    expect(ROSTER_TEST_TIMEOUT_MS).toBe(380_000);
  });

  it("give each spec two full tries per surface, at most the shared budget", () => {
    expect(surfacesBudgetMs(1)).toBe(60_000);
    expect(surfacesBudgetMs(2)).toBe(120_000);
    expect(surfacesBudgetMs(4)).toBe(SURFACES_BUDGET_MS);
    expect(crossDeviceTestTimeoutMs(1)).toBe(290_000);
    expect(crossDeviceTestTimeoutMs(2)).toBe(350_000);
    expect(crossDeviceTestTimeoutMs(4)).toBe(ROSTER_TEST_TIMEOUT_MS);
  });

  /** Each spec's surfaces, its baseline checks around the first loads, and its checks after the leave. */
  const SPEC_MODEL = [
    {
      spec: "e2e/join-cross-device-roster.spec.ts",
      timeout: "ROSTER_TEST_TIMEOUT_MS",
      surfaces: 4,
      baseline: 0,
      failingCheck: 20_000,
    },
    {
      spec: "e2e/join-realtime-cross-views.spec.ts",
      timeout: "crossDeviceTestTimeoutMs(2)",
      surfaces: 2,
      baseline: 20_000,
      failingCheck: 15_000,
    },
    {
      spec: "e2e/join-cross-device-discover-spots.spec.ts",
      timeout: "crossDeviceTestTimeoutMs(1)",
      surfaces: 1,
      baseline: 0,
      failingCheck: 20_000,
    },
  ];
  /** The default expect timeout, for a check that names none. */
  const EXPECT_DEFAULT_MS = 5_000;
  /** The sum of the `N_000` timeouts written in `text`. */
  const written = (text: string) =>
    [...text.matchAll(/\b(\d+)_000\b/g)].reduce((sum, [, n]) => sum + Number(n) * 1_000, 0);

  it("take the join, the leave and ensureNotJoined from realtime-join.ts's own timeouts", () => {
    const source = readFileSync("e2e/helpers/realtime-join.ts", "utf8");
    const body = (name: string) => {
      const start = source.indexOf(`export async function ${name}(`);
      return source.slice(start, source.indexOf("\n}\n", start));
    };
    // 15 + 5 + 5 + 10 s.
    expect(written(body("joinFreeRun"))).toBe(35_000);
    // 10 + 5 + 5 + 10 s, and the late-cancel check at the default expect timeout.
    expect(written(body("leaveFreeRun")) + EXPECT_DEFAULT_MS).toBe(35_000);
    // A 30 s CTA wait and a 10 s roster poll around a leave.
    expect(written(body("ensureNotJoined")) + 35_000).toBe(75_000);
  });

  it("let a check that fails after the leave end with its own message, not the test's timeout", () => {
    // What CROSS_DEVICE_FIXED_STEPS_MS counts: setup 10 s, ensureNotJoined 75 s, the spec's
    // baseline checks, the first loads' budget and 10 s past it, the join 35 s, the checks between
    // the join and the leave passing in 5 s in all, the leave 35 s, one check after the leave
    // failing at its full timeout, 5 s to describe the surfaces and the finally's 5 s cleanup
    // request. Waits with no timeout of their own are not counted.
    for (const { spec, timeout, surfaces, baseline, failingCheck } of SPEC_MODEL) {
      const source = readFileSync(spec, "utf8");
      expect(source, spec).toContain(`test.setTimeout(${timeout});`);
      const beforeJoin = source.slice(
        source.indexOf("await ensureNotJoined("),
        source.indexOf("afterJoin.arm();"),
      );
      expect(
        written(beforeJoin) +
          EXPECT_DEFAULT_MS * (beforeJoin.match(/\.toHaveCount\(0\);/g) ?? []).length,
        spec,
      ).toBe(baseline);
      const afterLeave = source.slice(
        source.indexOf("await leaveFreeRun("),
        source.indexOf("} catch (e) {"),
      );
      const checks = [...afterLeave.matchAll(/timeout: (\d+)_000/g)].map(
        ([, n]) => Number(n) * 1_000,
      );
      expect(Math.max(...checks), spec).toBe(failingCheck);
      // A check between the join and the leave that fails costs no more than that one: none of
      // them waits longer, and the leave then does not run.
      const betweenJoinAndLeave = source.slice(
        source.indexOf("afterJoin.arm();"),
        source.indexOf("await leaveFreeRun("),
      );
      const pending = [...betweenJoinAndLeave.matchAll(/timeout: (\d+)_000/g)].map(
        ([, n]) => Number(n) * 1_000,
      );
      expect(pending.length, spec).toBeGreaterThan(0);
      expect(Math.max(...pending), spec).toBeLessThanOrEqual(failingCheck);
      const worstCase =
        10_000 +
        75_000 +
        baseline +
        surfacesBudgetMs(surfaces) +
        10_000 +
        35_000 +
        5_000 +
        35_000 +
        failingCheck +
        5_000 +
        5_000;
      expect(crossDeviceTestTimeoutMs(surfaces) - worstCase, spec).toBeGreaterThanOrEqual(10_000);
    }
  });
});

/**
 * A fake page on a fake clock. `readyAt(attempt, msIntoTry)` says when the surface shows; `opens`
 * says what each navigation does (how long it takes and whether it times out).
 */
function fakePage(options: {
  deadlineIn?: number;
  readyAt?: (attempt: number, msIntoTry: number) => boolean;
  states?: SurfaceState[];
  open?: OpenRequest[][];
  opens?: { ms: number; result?: "opened" | "timed-out" }[];
  readyError?: Error;
}) {
  const clock = { t: 10_000 };
  const calls = {
    opens: [] as { attempt: number; timeout: number }[],
    readies: 0,
    describes: 0,
    marks: [] as number[],
    firstMisses: [] as SurfaceMiss[],
  };
  let attempt = 0;
  let tryStart = 0;
  const deps = {
    name: "Device A's feed card counter",
    deadline: clock.t + (options.deadlineIn ?? SURFACES_BUDGET_MS),
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
    mark: (a: 1 | 2) => {
      calls.marks.push(a);
    },
    open: async (a: 1 | 2, timeout: number) => {
      attempt = a;
      tryStart = clock.t;
      calls.opens.push({ attempt: a, timeout });
      const o = options.opens?.[a - 1] ?? { ms: 800 };
      if (o.result === "timed-out") {
        clock.t += timeout;
        return "timed-out" as const;
      }
      clock.t += o.ms;
      return "opened" as const;
    },
    ready: async () => {
      calls.readies += 1;
      if (options.readyError) throw options.readyError;
      return options.readyAt?.(attempt, clock.t - tryStart) ?? false;
    },
    describe: async () => {
      calls.describes += 1;
      return options.states?.[attempt - 1] ?? { path: "/feed", booted: false };
    },
    unfinished: () => options.open?.[attempt - 1] ?? [],
    requests: () => {
      const open = options.open?.[attempt - 1] ?? [];
      return `unfinished: ${open.length ? open.map((o) => `${o.label} ${o.ageMs / 1000} s`).join(", ") : "none"}`;
    },
    onFirstMiss: (miss: SurfaceMiss) => {
      calls.firstMisses.push(miss);
    },
  };
  return { clock, calls, deps };
}

const stalled = (label: string, ageMs = 25_000): OpenRequest => ({
  label,
  where: "backend",
  module: false,
  ageMs,
});

describe("runSurfaceLoad", () => {
  it("ready on the first try: one open, no reload, no describe, timing recorded", async () => {
    const { calls, deps } = fakePage({ opens: [{ ms: 1_200 }], readyAt: () => true });
    const result = await runSurfaceLoad(deps);
    expect(result).toEqual({
      name: deps.name,
      ms: 1_200,
      attempts: 1,
      firstMiss: null,
    });
    expect(calls.opens).toEqual([{ attempt: 1, timeout: SURFACE_ATTEMPT_MS }]);
    expect(calls.describes).toBe(0);
    expect(calls.marks).toEqual([1]);
  });

  it("checks every 250 ms until ready", async () => {
    const { calls, deps } = fakePage({ opens: [{ ms: 0 }], readyAt: (_a, ms) => ms >= 2_000 });
    const result = await runSurfaceLoad(deps);
    expect(result.ms).toBe(2_000);
    expect(calls.readies).toBe(2_000 / SURFACE_POLL_MS + 1);
  });

  it("a waiting-on-requests miss, then ready: exactly one reload, and the first state is kept", async () => {
    const { calls, deps } = fakePage({
      opens: [{ ms: 800 }, { ms: 1_000 }],
      readyAt: (attempt, ms) => attempt === 2 && ms >= 1_000,
      states: [{ path: "/profile", booted: true, bootedMs: 1_400, spinners: 1 }],
      open: [[stalled("rest guardian_links", 28_000)], []],
    });
    const result = await runSurfaceLoad(deps);
    expect(calls.opens).toEqual([
      { attempt: 1, timeout: SURFACE_ATTEMPT_MS },
      { attempt: 2, timeout: SURFACE_ATTEMPT_MS },
    ]);
    expect(calls.marks).toEqual([1, 2]);
    expect(result.attempts).toBe(2);
    expect(result.ms).toBe(SURFACE_ATTEMPT_MS + 1_000);
    expect(calls.firstMisses).toHaveLength(1);
    expect(result.firstMiss).toEqual(calls.firstMisses[0]);
    expect(result.firstMiss).toMatchObject({
      attempt: 1,
      kind: "waiting-on-requests",
      ms: SURFACE_ATTEMPT_MS,
      navigationTimedOut: false,
    });
    expect(result.firstMiss!.text).toBe(
      "path /profile; booted yes at 1.4 s; showing no loader; spinners 1; headings []; " +
        "unfinished: rest guardian_links 28 s",
    );
  });

  it("a not-booted miss is reloaded too", async () => {
    const { calls, deps } = fakePage({
      readyAt: (attempt) => attempt === 2,
      states: [{ path: "/feed", booted: false, loaders: ["Loading…"] }],
    });
    const result = await runSurfaceLoad(deps);
    expect(calls.opens.map((o) => o.attempt)).toEqual([1, 2]);
    expect(result.firstMiss?.kind).toBe("not-booted");
  });

  it("two misses: a SurfaceNotReadyError naming the surface, with both states", async () => {
    const { calls, deps } = fakePage({
      states: [
        { path: "/feed", booted: false, loaders: ["Loading…"] },
        { path: "/feed", booted: true, loaders: ["Loading your account…"] },
      ],
      open: [[stalled("module /src/routes/_tabs.feed.tsx")], [stalled("server fn getMyAgeStatus")]],
    });
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SurfaceNotReadyError);
    const e = error as SurfaceNotReadyError;
    expect(e.surface).toBe(deps.name);
    expect(e.misses).toHaveLength(2);
    expect(calls.opens).toHaveLength(2);
    expect(calls.firstMisses).toHaveLength(1);
    expect(e.message).toBe(
      [
        "Device A's feed card counter did not show within its first-load budget: not ready after one reload.",
        'first load (30.0 s, not booted): path /feed; booted no; showing "Loading…"; headings []; ' +
          "unfinished: module /src/routes/_tabs.feed.tsx 25 s",
        'after one reload (30.0 s, waiting on requests): path /feed; booted yes; showing "Loading your account…"; ' +
          "headings []; unfinished: server fn getMyAgeStatus 25 s",
      ].join("\n"),
    );
  });

  it("an idle miss: no reload, and an immediate error saying idle", async () => {
    const { calls, deps } = fakePage({
      states: [
        {
          path: "/feed",
          booted: true,
          loaders: ['No games match "Friday Night Run"'],
          facts: { sports: ["Soccer"], "saved copy holds the game": true },
        },
      ],
      open: [[stalled("rest feed_preferences", 500)]],
    });
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SurfaceNotReadyError);
    expect(calls.opens).toHaveLength(1);
    expect(calls.firstMisses).toEqual([]);
    const message = (error as Error).message;
    expect(message).toMatch(/: idle \(.*\); not reloaded\./);
    expect(message).toContain(
      'first load (30.0 s, idle): path /feed; booted yes; showing "No games match the search"',
    );
    expect(message).toContain("facts: sports Soccer, saved copy holds the game yes");
    expect(message).not.toContain("Friday");
  });

  it("less than 15 s left: no reload, and the error says no time was left", async () => {
    const { calls, deps } = fakePage({
      deadlineIn: SURFACE_ATTEMPT_MS + 10_000,
      states: [{ path: "/feed", booted: false }],
    });
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(calls.opens).toHaveLength(1);
    expect((error as Error).message).toContain(
      "no time was left for a reload (10.0 s of the shared budget left, a reload needs 15.0 s); not reloaded",
    );
  });

  it("a surface that starts with less than 15 s of the shared budget gets one try of what is left", async () => {
    const { calls, deps } = fakePage({
      deadlineIn: 5_000,
      states: [{ path: "/profile", booted: false }],
    });
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SurfaceNotReadyError);
    expect(calls.opens).toEqual([{ attempt: 1, timeout: 5_000 }]);
    expect((error as Error).message).toContain(
      "no time was left for a reload (0.0 s of the shared budget left, a reload needs 15.0 s); not reloaded",
    );
  });

  it("keeps a requests() that throws from hiding the miss, without printing its error", async () => {
    const { calls, deps } = fakePage({ states: [{ path: "/feed", booted: false }] });
    deps.requests = () => {
      throw new Error(`boom ${BACKEND}/x?apikey=1`);
    };
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SurfaceNotReadyError);
    expect(calls.opens).toHaveLength(2);
    const message = (error as Error).message;
    expect(message).toContain("first load (30.0 s, not booted): path /feed; booted no;");
    expect(message).not.toMatch(/boom|apikey/);
  });

  it("gives a reload only what is left of the shared budget", async () => {
    const { calls, deps } = fakePage({
      deadlineIn: SURFACE_ATTEMPT_MS + 20_000,
      readyAt: (attempt) => attempt === 2,
      states: [{ path: "/feed", booted: false }],
    });
    await runSurfaceLoad(deps);
    expect(calls.opens).toEqual([
      { attempt: 1, timeout: SURFACE_ATTEMPT_MS },
      { attempt: 2, timeout: 20_000 },
    ]);
  });

  it("a navigation that times out counts as a miss, and one reload is still allowed", async () => {
    const { calls, deps } = fakePage({
      opens: [{ ms: 0, result: "timed-out" }, { ms: 900 }],
      readyAt: (attempt) => attempt === 2,
      // Even a page that looks settled: DOMContentLoaded never came, so it is not idle.
      states: [{ path: "/feed", booted: true }],
    });
    const result = await runSurfaceLoad(deps);
    expect(calls.opens.map((o) => o.attempt)).toEqual([1, 2]);
    expect(result.firstMiss).toMatchObject({ kind: "not-booted", navigationTimedOut: true });
  });

  it("passes a failing ready() straight through (the target closed)", async () => {
    const closed = new Error("Target page, context or browser has been closed");
    const { calls, deps } = fakePage({ readyError: closed });
    await expect(runSurfaceLoad(deps)).rejects.toBe(closed);
    expect(calls.opens).toHaveLength(1);
    expect(calls.describes).toBe(0);
  });

  it("passes a failing navigation straight through", async () => {
    const refused = new Error("net::ERR_CONNECTION_REFUSED");
    const { deps } = fakePage({});
    deps.open = async () => {
      throw refused;
    };
    await expect(runSurfaceLoad(deps)).rejects.toBe(refused);
  });

  it("never tries more than twice", async () => {
    const { calls, deps } = fakePage({
      deadlineIn: 10 * SURFACES_BUDGET_MS,
      states: [
        { path: "/feed", booted: false },
        { path: "/feed", booted: false },
      ],
    });
    await expect(runSurfaceLoad(deps)).rejects.toBeInstanceOf(SurfaceNotReadyError);
    expect(calls.opens).toHaveLength(2);
    expect(calls.describes).toBe(2);
  });

  it("fails without opening when the shared budget is already spent", async () => {
    const { calls, deps } = fakePage({ deadlineIn: 0 });
    await expect(runSurfaceLoad(deps)).rejects.toThrow(
      "did not show within its first-load budget: no time was left in the shared first-load budget.",
    );
    expect(calls.opens).toEqual([]);
  });

  it("keeps a describe() that throws from hiding the miss", async () => {
    const { deps } = fakePage({});
    deps.describe = async () => {
      throw new Error(`boom ${BACKEND}/x?apikey=1`);
    };
    const error = await runSurfaceLoad(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SurfaceNotReadyError);
    const message = (error as Error).message;
    expect(message).toContain(
      "first load (30.0 s, not booted): could not read the page (the read failed)",
    );
    expect(message).not.toContain("apikey");
  });
});

describe("formatFirstLoads", () => {
  it("prints one line with each surface's time and its boot", () => {
    expect(
      formatFirstLoads([
        { name: "detail", ms: 2_100, bootedMs: 1_400, attempts: 1 },
        { name: "feed", ms: 1_800, bootedMs: null, attempts: 1 },
        { name: "map", ms: 2_000, bootedMs: null, attempts: 1 },
        { name: "profile", ms: 2_600, bootedMs: null, attempts: 1 },
      ]),
    ).toBe(
      "[first loads] detail 2.1 s (booted 1.4 s) · feed 1.8 s · map 2.0 s · profile 2.6 s · no reloads",
    );
  });

  it("names the reloads and a failure, and says when nothing was opened", () => {
    expect(
      formatFirstLoads([
        { name: "detail", ms: 33_000, bootedMs: 3_000, attempts: 2 },
        { name: "feed", ms: 60_000, bootedMs: null, attempts: 2, failed: true },
      ]),
    ).toBe(
      "[first loads] detail 33.0 s (booted 3.0 s) · feed failed after 60.0 s · reloaded: detail, feed",
    );
    expect(formatFirstLoads([])).toBe(
      "[first loads] none (the test stopped before the first loads)",
    );
  });
});

describe("the specs that use it", () => {
  const SPECS = [
    "e2e/join-cross-device-roster.spec.ts",
    "e2e/join-realtime-cross-views.spec.ts",
    "e2e/join-cross-device-discover-spots.spec.ts",
  ];

  it("the core has no Playwright import, so it stays testable here", () => {
    const core = readFileSync("e2e/helpers/surface-load-core.ts", "utf8");
    expect(core).not.toMatch(/from "@playwright\/test"|from "playwright/);
  });

  it("open each surface before the join and never navigate an observer after it", () => {
    for (const spec of SPECS) {
      const source = readFileSync(spec, "utf8");
      const armed = source.indexOf("afterJoin.arm();");
      expect(armed, spec).toBeGreaterThan(0);
      const before = source.slice(0, armed);
      const after = source.slice(armed, source.indexOf("} catch (e) {", armed));
      expect(before, spec).toContain("openSurface(");
      expect(after, spec).not.toMatch(/openSurface\(|\.goto\(|\.reload\(/);
      // The tripwire is armed right before the join, so a navigation the join sets off is seen.
      expect(source.slice(armed).split("\n")[1]!.trim(), spec).toMatch(
        /^await joinFreeRun\(\w+\);$/,
      );
      // The tripwire is checked before the leave and again at the end.
      expect(after.match(/afterJoin\.navigations\(\)/g), spec).toHaveLength(2);
      expect(after.indexOf("afterJoin.navigations()"), spec).toBeLessThan(
        after.indexOf("leaveFreeRun("),
      );
      // A failed check after the join also says whether a tab navigated, and the catch throws the
      // original error, with that added to it, rather than one of its own.
      const catchBlock = source.slice(
        source.indexOf("} catch (e) {", armed),
        source.indexOf("} finally {", armed),
      );
      expect(catchBlock, spec).toContain("afterJoin.summary()");
      expect(catchBlock.trimEnd().split("\n").pop()!.trim(), spec).toBe("throw e;");
      expect(catchBlock, spec).not.toContain("new Error(");
      expect(source, spec).toMatch(/test\.setTimeout\(/);
    }
  });

  it("the helpers' catches throw the original error, never one of their own", () => {
    /** A top-level function of `source`, from its signature to its closing brace. */
    const fn = (source: string, signature: string) => {
      const start = source.indexOf(signature);
      expect(start, signature).toBeGreaterThanOrEqual(0);
      return source.slice(start, source.indexOf("\n}\n", start));
    };
    /** Each `catch (e) { … }` in `text`, up to the brace that closes it. */
    const catches = (text: string) =>
      [...text.matchAll(/catch \(e\) \{/g)].map(({ index }) => {
        let depth = 0;
        for (let i = index + "catch (e) ".length; i < text.length; i++) {
          if (text[i] === "{") depth += 1;
          else if (text[i] === "}" && (depth -= 1) === 0) return text.slice(index, i + 1);
        }
        return text.slice(index);
      });
    const throws = (text: string) => text.match(/\bthrow\b[^;]*;/g);
    const join = readFileSync("e2e/helpers/realtime-join.ts", "utf8");
    const load = readFileSync("e2e/helpers/surface-load.ts", "utf8");
    // expectCtaVisible adds what the game page showed to Playwright's error, then throws it.
    const cta = catches(fn(join, "export async function expectCtaVisible("));
    expect(cta).toHaveLength(1);
    expect(cta[0]).toContain("e.message +=");
    // openSurface: the navigation's catch (a timeout is a miss) and the one that logs the failure.
    const open = catches(fn(load, "export async function openSurface("));
    expect(open).toHaveLength(2);
    expect(open[1]).toContain("failed: true,");
    // Only a navigation timeout returns early; any other error is thrown.
    const lines = (block: string) => block.split("\n").map((line) => line.trim());
    expect(lines(open[0]!)).toContain('if (e instanceof errors.TimeoutError) return "timed-out";');
    expect(open[0]!.match(/\breturn\b/g), open[0]).toHaveLength(1);
    for (const block of [cta[0]!, open[1]!]) expect(block, block).not.toMatch(/\breturn\b/);
    for (const block of [...cta, ...open]) {
      expect(block.slice(0, -1).trimEnd().split("\n").pop()!.trim(), block).toBe("throw e;");
      expect(throws(block), block).toEqual(["throw e;"]);
      // `e` is still the error caught: never assigned, plainly or compound (`e = …`, `e ??= …`).
      expect(block, block).not.toMatch(/\be\s*=(?!=)/);
      expect(block, block).not.toMatch(/\be\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])=/);
      // Playwright's own text stays in the error: added to (`e.message +=`), never replaced.
      expect(block, block).not.toMatch(/\be\.(?:message|stack|name)\s*=(?!=)/);
      expect(block, block).not.toMatch(/Object\.(?:assign|setPrototypeOf|defineProperty)\(\s*e\b/);
    }
    // No `.catch(` inside these helpers swallows an error before their own catch sees it.
    expect(fn(join, "export async function expectCtaVisible(")).not.toMatch(/\.catch\(/);
    expect(fn(load, "export async function openSurface(")).not.toMatch(/\.catch\(/);
    // boundedReady: a ready check's error that does not mean "not ready yet" is thrown as it is.
    expect(throws(fn(load, "async function boundedReady("))).toEqual(["throw out.error;"]);
  });
});
