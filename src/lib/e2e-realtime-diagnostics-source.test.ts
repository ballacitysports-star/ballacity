import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DIAGNOSED_SPECS } from "../../e2e/helpers/realtime-diagnostics-core";

/**
 * Tests of the failure-only diagnostics of the realtime roster-count specs: the specs and the
 * helpers read as source. The specs run each step diagnosed, with the actor, change, followed
 * tabs, observers (their pages and their before and expected values) and waits as wired, and keep
 * their timeouts and A's wait; every catch that rethrows rethrows its own error; the Playwright side
 * prints only the core's report, bounds every read, and removes every listener it adds. The values
 * and the reductions are in e2e-realtime-diagnostics.test.ts, the report and its classification in
 * e2e-realtime-diagnostics-report.test.ts, the step runner in e2e-realtime-diagnostics-step.test.ts.
 * No browser, no network, no Supabase project.
 */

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
    expect(probeRead).toContain("return within<ProbeRead>(answered, limitMs, unanswered);");
    expect(probeRead).toMatch(
      /const unanswered: ProbeRead =\s*limitMs < PROBE_MS \? \{ outcome: "cut", ms: limitMs \} : \{ outcome: "timeout", ms: limitMs \};/,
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
    // A step that ended sends no second request: the stop check sits between the two.
    expect(db).toMatch(
      /const joined = await httpRead\([\s\S]*?parseJoinedBody,\s*\);\s*if \(stopped\(\)\) return \{ joined, row: skip\("stopped"\) \};\s*const row = await httpRead\(/,
    );
    expect(db.match(/\bstopped\(\)/g) ?? []).toHaveLength(1);
    // Every answered request's body is released, whatever reading it did.
    expect(functionBody(side, "async function httpRead<T>(")).toMatch(
      /\} finally \{\s*await res\.dispose\(\)\.catch\(\(\) => undefined\);\s*\}\s*$/,
    );
    // A text frame is read; a binary one is only counted (FrameLog.received(null)), never read as
    // text.
    const onFrame = functionBody(side, "  followFrames(");
    expect(onFrame).toContain(
      'log.received(typeof frame.payload === "string" ? frame.payload : null);',
    );
    expect(onFrame.match(/log\.received\(/g) ?? []).toHaveLength(1);
  });

  /**
   * Each spec's steps, as wired: per step its name, change and actor; which of A's tabs is followed
   * under which key; the page each observer key names (what its read and a wait on it use); and what
   * each observer showed before a join and should show after it (beforeAfter turns it round for a
   * leave), or that it has no expectation. Every classification is judged against those values.
   */
  const WIRING: Record<
    keyof typeof SPECS,
    {
      steps: [step: string, change: "join" | "leave", actor: string][];
      follows: string[];
      pages: Record<string, string>;
      values: Record<string, string>;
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
      values: {
        aDetail: "beforeAfter(change, beforeJoined!, beforeJoined! + 1)",
        aFeed: "beforeAfter(change, beforeFeed, beforeFeed + 1)",
        // The map shows the spots left: one fewer after a join.
        aMap: "beforeAfter(change, beforeMap!, beforeMap! - 1)",
        aProfile: "beforeAfter(change, false, true)",
        bDetail: "beforeAfter(change, beforeJoined!, beforeJoined! + 1)",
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
      values: {
        aDetail: "beforeAfter(change, baseline!, baseline! + 1)",
        bDetail: "beforeAfter(change, baseline!, baseline! + 1)",
      },
    },
    "e2e/join-realtime-cross-views.spec.ts": {
      steps: [
        ["join", "join", "detailPage"],
        ["leave", "leave", "detailPage"],
      ],
      follows: ['feedPage, "feed"', 'profilePage, "profile"'],
      // The feed's badge is read off its card, a locator on the feed tab.
      pages: { feedBadge: "feedCard", profileLink: "profilePage", feedCount: "feedPage" },
      values: {
        feedBadge: "beforeAfter(change, false, true)",
        profileLink: "beforeAfter(change, false, true)",
        // Only printed: no value to judge it by.
        feedCount: "before: null, expected: null",
      },
    },
  };

  it("beforeAfter turns an observer's values round for a leave", () => {
    const side = withoutComments(source(SIDE));
    expect(side).toMatch(
      /export function beforeAfter<T extends ObserverValue>\(\s*change: Change,\s*off: T,\s*on: T,?\s*\): \{ before: T; expected: T \} \{\s*return change === "join" \? \{ before: off, expected: on \} : \{ before: on, expected: off \};\s*\}/,
    );
  });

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
      // Each observer's before and expected values, and nothing after them that could override
      // them (only the map's capacity, pinned elsewhere).
      const objects = [...list.matchAll(/\{\s*key: "/g)].map((m) =>
        balanced(list, m.index!).replace(/\s+/g, " ").trim().replace(/,$/, ""),
      );
      const values = Object.fromEntries(
        objects.map((o) => {
          const key = /^key: "(\w+)",/.exec(o)![1]!;
          const spread = o.indexOf("...beforeAfter(");
          const at = spread >= 0 ? spread + "...".length : o.search(/\bbefore: /);
          expect(at, `${path}: ${o}`).toBeGreaterThan(-1);
          const rest = o.slice(at);
          const value =
            spread >= 0
              ? `beforeAfter(${balanced(rest, "beforeAfter".length)})`
              : /^before: [^,]+, expected: [^,]+/.exec(rest)![0];
          expect(rest.slice(value.length), `${path}: ${key}`).toMatch(
            key === "aMap" ? /^, capacity: [^,]+$/ : /^$/,
          );
          expect(
            o.match(/\b(?:before|expected): |\.\.\.\w/g) ?? [],
            `${path}: ${key}`,
          ).toHaveLength(spread >= 0 ? 1 : 2);
          return [key, value];
        }),
      );
      expect(values, path).toEqual(wiring.values);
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
