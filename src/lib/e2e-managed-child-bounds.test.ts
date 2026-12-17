import { defaultSerovalDeserializerPlugins } from "@tanstack/react-router/ssr/client";
import { fromJSON, toCrossJSONAsync, toCrossJSONStream } from "seroval";
import { describe, expect, it, vi } from "vitest";
import {
  GRANT_RETRY_DELAY_MS,
  GrantFailed,
  passwordGrant,
  type GrantFetch,
} from "../../e2e/helpers/bounded-grant";
import {
  FALLBACK_DELETE_TIMEOUT_MS,
  FALLBACK_LIST_TIMEOUT_MS,
  FALLBACK_MODULE_TIMEOUT_MS,
  MANAGED_CHILDREN_MODULE,
  deleteManagedChildrenNamed,
  describeFallback,
  serverFnOutcome,
  type FallbackFetch,
  type FallbackResult,
} from "../../e2e/helpers/managed-child-fallback";
import {
  RequestLog,
  describeGrantOutcome,
  describeStuckPage,
  pageTexts,
  requestName,
} from "../../e2e/helpers/wait-diagnostics";

/**
 * The E2E helpers that bound and explain managed-child.spec.ts's sign-in and cleanup (e2e/helpers/bounded-grant.ts,
 * wait-diagnostics.ts, managed-child-fallback.ts), against fake servers. No network, no Supabase project.
 */

const SUPA = "https://sandbox.example.test";
const BASE = "http://localhost:8080";
const SECRET = "tok-must-never-appear";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const grantBody = (extra: Record<string, unknown> = {}) => ({
  access_token: "access-1",
  refresh_token: "refresh-1",
  token_type: "bearer",
  expires_in: 3600,
  user: { id: "host-id" },
  ...extra,
});

/** A fetch that answers each call with the next item: a Response, an Error to throw, or "hang" (until aborted). */
function scripted(answers: (Response | Error | "hang")[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: GrantFetch = (url, init) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (next === "hang")
      return new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    if (next instanceof Error) return Promise.reject(next);
    if (!next) throw new Error("unexpected call");
    return Promise.resolve(next);
  };
  return { calls, fetchFn };
}

/** Signs in with SECRET as the password, so every error message can be checked for it. */
const grant = (fetchFn: GrantFetch, timeoutMs = 2_000) =>
  passwordGrant({
    supabaseUrl: SUPA,
    publishableKey: "pk",
    email: "e2e-host@lovable.test",
    password: SECRET,
    fetch: fetchFn,
    timeoutMs,
    retryDelayMs: 0,
  });

describe("passwordGrant (bounded node-side grant)", () => {
  it("posts one password grant and returns its session, filling in expires_at when the answer has none", async () => {
    const { calls, fetchFn } = scripted([json(200, grantBody())]);
    const before = Math.floor(Date.now() / 1000);
    const session = await grant(fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${SUPA}/auth/v1/token?grant_type=password`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      email: "e2e-host@lovable.test",
      password: SECRET,
    });
    expect(session.access_token).toBe("access-1");
    expect(session.expires_at).toBeGreaterThanOrEqual(before + 3600);
    expect(session.expires_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
  });

  it.each([
    ["no answer (the request failed)", new TypeError("fetch failed")],
    ["a server error", json(503, { msg: SECRET })],
    ["a 500", json(500, { msg: SECRET })],
    ["a rate limit", json(429, { msg: SECRET })],
  ])("retries once after %s and returns the second answer's session", async (_, first) => {
    const { calls, fetchFn } = scripted([first, json(200, grantBody({ expires_at: 42 }))]);
    const session = await grant(fetchFn);
    expect(calls).toHaveLength(2);
    expect(session.expires_at).toBe(42);
  });

  it("never retries a refusal: a 400 is one try and an error naming its status", async () => {
    const { calls, fetchFn } = scripted([json(400, { error_description: "Invalid login" })]);
    const error = await grant(fetchFn).catch((e: unknown) => e);
    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(GrantFailed);
    expect((error as Error).message).toMatch(
      /^e2e-host@lovable\.test could not be signed in from the test process: 400 after \d+ ms\.$/,
    );
    expect((error as Error).message).not.toContain(SECRET);
  });

  it("tries at most twice", async () => {
    const { calls, fetchFn } = scripted([json(503, {}), json(503, {}), json(200, grantBody())]);
    const error = await grant(fetchFn).catch((e: unknown) => e);
    expect(calls).toHaveLength(2);
    expect((error as Error).message).toMatch(/: 503 after \d+ ms, then 503 after \d+ ms\.$/);
    expect((error as Error).message).not.toContain(SECRET);
  });

  it.each([
    ["the default pause", undefined, GRANT_RETRY_DELAY_MS],
    ["the pause it is given", 250, 250],
  ])("waits %s before its one retry", async (_, retryDelayMs, pause) => {
    vi.useFakeTimers();
    try {
      const { calls, fetchFn } = scripted([json(503, {}), json(200, grantBody())]);
      const pending = passwordGrant({
        supabaseUrl: SUPA,
        publishableKey: "pk",
        email: "e2e-host@lovable.test",
        password: "pw",
        fetch: fetchFn,
        timeoutMs: 60_000,
        retryDelayMs,
      });
      await vi.advanceTimersByTimeAsync(pause - 1);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);
      await expect(pending).resolves.toMatchObject({ access_token: "access-1" });
      // Each try's timeout is cleared once it has an answer: nothing is left to fire.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds each try: one with no answer is abandoned at the timeout and called 'no response after N s'", async () => {
    const { calls, fetchFn } = scripted(["hang", "hang"]);
    const error = await grant(fetchFn, 30).catch((e: unknown) => e);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.init.signal?.aborted)).toBe(true);
    expect((error as Error).message).toMatch(
      /: no response after \d+\.\d s, then no response after \d+\.\d s\.$/,
    );
    expect((error as Error).message).not.toContain(SECRET);
  });

  it.each([
    ["no refresh token", grantBody({ refresh_token: undefined })],
    ["a user with no id", grantBody({ user: {} })],
    ["no user", grantBody({ user: undefined })],
  ])(
    "counts a 200 with %s as no usable session: it retries once, then names it",
    async (_, body) => {
      const { calls, fetchFn } = scripted([json(200, body), json(200, body)]);
      const error = await grant(fetchFn).catch((e: unknown) => e);
      expect(calls).toHaveLength(2);
      expect(error).toBeInstanceOf(GrantFailed);
      expect((error as Error).message).toMatch(
        /: 200 after \d+ ms with no usable session, then 200 after \d+ ms with no usable session\.$/,
      );
    },
  );

  it("names status and timing only, never what the answer said", async () => {
    const refused = scripted([json(400, { error_description: `Invalid login ${SECRET}` })]);
    const unusable = scripted([
      json(200, { access_token: SECRET }),
      json(200, { access_token: SECRET }),
    ]);
    const messages = [
      ((await grant(refused.fetchFn).catch((e: unknown) => e)) as Error).message,
      ((await grant(unusable.fetchFn).catch((e: unknown) => e)) as Error).message,
    ];
    expect(messages[1]).toMatch(/200 after \d+ ms with no usable session, then 200 after/);
    for (const m of messages) {
      expect(m).not.toContain(SECRET);
      expect(m).not.toMatch(/invalid login/i);
    }
  });
});

/** A `vite dev` server-function id: base64url JSON naming the module and export. */
const devId = (file: string, name: string) =>
  Buffer.from(
    JSON.stringify({
      file: `/${file}?tss-serverfn-split`,
      export: `${name}_createServerFn_handler`,
    }),
  ).toString("base64url");

describe("wait diagnostics", () => {
  it("describes the browser's password grant by status and time, or as no response after the wait", () => {
    expect(describeGrantOutcome({ kind: "response", status: 503, ms: 1234.4 }, 30_000)).toBe(
      "password grant: 503 after 1234 ms",
    );
    expect(describeGrantOutcome(null, 30_012)).toBe("password grant: no response after 30.0 s");
    expect(
      describeGrantOutcome(
        { kind: "failed", ms: 812, reason: "net::ERR_CONNECTION_REFUSED" },
        30_000,
      ),
    ).toBe("password grant: request failed after 812 ms (net::ERR_CONNECTION_REFUSED)");
  });

  it("names server-function and auth requests by export or path, never by query, and ignores the rest", () => {
    const id = devId("src/lib/child-safety.functions.ts", "listMyChildren");
    expect(requestName(`${BASE}/_serverFn/${id}?payload=${encodeURIComponent(SECRET)}`)).toBe(
      "listMyChildren",
    );
    expect(requestName(`${BASE}/_serverFn/not-a-dev-id?payload=${SECRET}`)).toBe(
      "/_serverFn/not-a-dev-id",
    );
    expect(requestName(`${SUPA}/auth/v1/token?grant_type=password&x=${SECRET}`)).toBe(
      "/auth/v1/token",
    );
    expect(requestName(`${SUPA}/rest/v1/profiles?select=id`)).toBeNull();
    expect(requestName(`${BASE}/src/routes/parent.index.tsx`)).toBeNull();
  });

  it("says where a stuck page stood: URL without query or fragment, states, unfinished requests and the watched read's answers", () => {
    let t = 0;
    const log = new RequestLog(() => t);
    const list = devId("src/lib/child-safety.functions.ts", "listMyChildren");
    const [a, b, c, d, e] = [{}, {}, {}, {}, {}];
    log.started(a, `${BASE}/_serverFn/${list}`);
    log.started(e, `${SUPA}/rest/v1/profiles`); // not followed
    t = 1_000;
    log.answered(a, 500);
    log.ended(a);
    log.started(b, `${BASE}/_serverFn/${list}`);
    t = 2_000;
    log.started(c, `${SUPA}/auth/v1/user`);
    log.started(d, `${SUPA}/auth/v1/token?grant_type=refresh_token`);
    t = 2_500;
    log.ended(d, "net::ERR_ABORTED");
    t = 20_000;
    const text = describeStuckPage({
      url: `${BASE}/parent?x=${SECRET}#access_token=${SECRET}`,
      shown: {
        '"Your family" heading': true,
        'a "Loading…" text': true,
        "the account loader": false,
      },
      log,
      watch: "listMyChildren",
    });
    expect(text).toBe(
      [
        `page: ${BASE}/parent`,
        'showing: "Your family" heading, a "Loading…" text; not showing: the account loader',
        "unfinished requests: listMyChildren for 19.0 s, /auth/v1/user for 18.0 s",
        "listMyChildren: 500 after 1.0 s, no answer after 19.0 s",
      ].join("\n"),
    );
    expect(text).not.toContain(SECRET);
    expect(log.history("/auth/v1/token")).toEqual(["failed after 0.5 s (net::ERR_ABORTED)"]);
  });

  it.each([
    [
      "a fragment of several keys and no query",
      `${BASE}/parent#access_token=${SECRET}&refresh_token=${SECRET}`,
    ],
    ["a fragment with no token key and no query", `${BASE}/parent#state=${SECRET}`],
    ["a query and no fragment", `${BASE}/parent?code=${SECRET}`],
  ])("keeps a stuck page's URL to origin and path when it has %s", (_, url) => {
    const text = describeStuckPage({
      url,
      shown: {},
      log: new RequestLog(() => 0),
      watch: "listMyChildren",
    });
    expect(text.split("\n")[0]).toBe(`page: ${BASE}/parent`);
    expect(text).not.toContain(SECRET);
  });

  it("lists unfinished requests longest-running first, whatever order they were logged in", () => {
    // Date.now() can step back, so the order requests were logged in is not always the order of their age.
    let t = 5_000;
    const log = new RequestLog(() => t);
    const [user, token, done] = [{}, {}, {}];
    log.started(user, `${SUPA}/auth/v1/user`);
    t = 1_000;
    log.started(token, `${SUPA}/auth/v1/token`);
    log.started(done, `${SUPA}/auth/v1/logout`);
    log.ended(done);
    t = 10_000;
    expect(log.unfinished()).toEqual([
      { name: "/auth/v1/token", ms: 9_000 },
      { name: "/auth/v1/user", ms: 5_000 },
    ]);
  });

  it("keeps a request's first answer and first end: later events for it change nothing", () => {
    let t = 0;
    const log = new RequestLog(() => t);
    const [user, token] = [{}, {}];
    log.started(user, `${SUPA}/auth/v1/user`);
    log.started(token, `${SUPA}/auth/v1/token`);
    t = 1_000;
    log.answered(user, 500);
    log.ended(user);
    log.ended(token, "net::ERR_FAILED");
    t = 3_000;
    log.answered(user, 200);
    log.ended(user, "net::ERR_ABORTED");
    log.ended(token);
    expect(log.history("/auth/v1/user")).toEqual(["500 after 1.0 s"]);
    expect(log.history("/auth/v1/token")).toEqual(["failed after 1.0 s (net::ERR_FAILED)"]);
    expect(log.unfinished()).toEqual([]);
  });

  it("keeps page texts to one line each, cut short, and at most a few", () => {
    expect(pageTexts(["  Please\n wait…  ", ""])).toEqual(["Please wait…"]);
    const long = pageTexts(["x".repeat(500)])[0];
    expect(long).toHaveLength(160);
    expect(long.endsWith("…")).toBe(true);
    expect(pageTexts(["a", "b", "c", "d", "e", "f", "g"])).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "(2 more)",
    ]);
  });
});

/**
 * A server function's answer as TanStack Start's server encodes it (serializeResult in start-server-core): one
 * record, with the seroval plugins the server passes. A thrown error goes in with one of those plugins.
 */
function serverAnswer(value: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const records: string[] = [];
    toCrossJSONStream(value, {
      refs: new Map(),
      plugins: defaultSerovalDeserializerPlugins,
      onParse: (node) => records.push(JSON.stringify(node)),
      onDone: () =>
        records.length === 1
          ? resolve(records[0])
          : reject(new Error(`expected one record, got ${records.length}`)),
      onError: reject,
    });
  });
}

/** What the server sends when a server function throws before it has a result: the error on its own, no envelope. */
async function serverThrown(error: Error): Promise<string> {
  return JSON.stringify(
    await toCrossJSONAsync(error, { refs: new Map(), plugins: defaultSerovalDeserializerPlugins }),
  );
}

const DONE_ENVELOPE = { result: { ok: true }, error: undefined, context: undefined };

describe("serverFnOutcome (a delete's answer, decoded as the app's client decodes it)", () => {
  it("reads a result envelope with no error as done", async () => {
    const answer = await serverAnswer(DONE_ENVELOPE);
    expect(serverFnOutcome(answer)).toBe("done");
  });

  it("reads the server's encoding of a thrown error as refused, inside the envelope or on its own", async () => {
    const inEnvelope = await serverAnswer({
      result: undefined,
      error: new Error(SECRET),
      context: undefined,
    });
    expect(inEnvelope).toContain("$TSR/Error");
    expect(serverFnOutcome(inEnvelope)).toBe("refused");
    const alone = await serverThrown(new Error(SECRET));
    expect(alone).toContain("$TSR/Error");
    expect(serverFnOutcome(alone)).toBe("refused");
  });

  it("never reads an answer that is not a result envelope as done", async () => {
    expect(serverFnOutcome(await serverAnswer({ ok: true }))).toBe("unreadable");
    expect(serverFnOutcome(await serverAnswer("ok"))).toBe("unreadable");
    expect(serverFnOutcome(JSON.stringify({ result: { ok: true } }))).toBe("unreadable");
    expect(serverFnOutcome("<html>")).toBe("unreadable");
  });
});

describe("deleteManagedChildrenNamed (cleanup fallback)", () => {
  const ids = Object.fromEntries(
    ["startManagedSession", "deleteManagedChild", "createManagedChild"].map((n) => [
      n,
      devId(MANAGED_CHILDREN_MODULE, n),
    ]),
  );
  const moduleSource = Object.entries(ids)
    .map(([n, id]) => `export const ${n} = createClientRpc("${id}");`)
    .join("\n");

  /** A request that never answers ("hang": it fails only once its signal aborts) or fails outright (an Error). */
  type NoAnswer = "hang" | Error;
  type Exact = { status: number; body: string };
  type DeleteAnswer = "done" | "refused" | "done, still listed" | Exact | NoAnswer;

  /**
   * A sandbox and dev server: the guardian's children, the module, and the server function. `answer` is what each
   * delete answers ("done, still listed": done, but the child stays; a status and body: that exact answer, and the
   * child stays). `listAnswers` are the list reads' answers, in order (a bare status other than 200 comes with a body
   * naming SECRET; 200 with the children once they run out). `moduleAnswer` replaces the module's source.
   * `state.aborted` counts the requests that hung until their signal aborted.
   */
  function fakeBackend(
    children: { child_user_id: string; display_name: string }[],
    {
      answer: answers = "done",
      listAnswers = [],
      moduleAnswer,
    }: {
      answer?: DeleteAnswer | DeleteAnswer[];
      listAnswers?: (number | Exact | NoAnswer)[];
      moduleAnswer?: Exact | NoAnswer;
    } = {},
  ) {
    const posts: { id: string; childUserId: string; headers: Headers }[] = [];
    const state = { aborted: 0 };
    const noAnswer = (how: NoAnswer, init: RequestInit): Promise<Response> =>
      how instanceof Error
        ? Promise.reject(how)
        : new Promise((_, reject) =>
            init.signal?.addEventListener("abort", () => {
              state.aborted += 1;
              reject(new Error("aborted"));
            }),
          );
    const isNoAnswer = (a: unknown): a is NoAnswer => a === "hang" || a instanceof Error;
    const fetchFn: FallbackFetch = async (url, init) => {
      if (url === `${SUPA}/rest/v1/rpc/guardian_children_overview`) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer guardian-token");
        const next = listAnswers.shift() ?? 200;
        if (isNoAnswer(next)) return noAnswer(next, init);
        if (typeof next === "object") return new Response(next.body, { status: next.status });
        return json(next, next === 200 ? children : { message: SECRET });
      }
      if (url === `${BASE}/${MANAGED_CHILDREN_MODULE}`) {
        if (isNoAnswer(moduleAnswer)) return noAnswer(moduleAnswer, init);
        if (moduleAnswer) return new Response(moduleAnswer.body, { status: moduleAnswer.status });
        return new Response(moduleSource);
      }
      const id = url.startsWith(`${BASE}/_serverFn/`) ? url.slice(`${BASE}/_serverFn/`.length) : "";
      if (!id) throw new Error(`unexpected ${url}`);
      const { data } = fromJSON<{ data: { childUserId: string } }>(JSON.parse(String(init.body)));
      posts.push({ id, childUserId: data.childUserId, headers: new Headers(init.headers) });
      const answer = Array.isArray(answers) ? answers[posts.length - 1] : answers;
      if (isNoAnswer(answer)) return noAnswer(answer, init);
      if (id === ids.deleteManagedChild && answer === "done") {
        const i = children.findIndex((c) => c.child_user_id === data.childUserId);
        if (i >= 0) children.splice(i, 1);
      }
      if (typeof answer === "object")
        return new Response(answer.body, {
          status: answer.status,
          headers: { "content-type": "application/json", "x-tss-serialized": "true" },
        });
      const envelope =
        answer === "refused"
          ? { result: undefined, error: new Error(SECRET), context: undefined }
          : DONE_ENVELOPE;
      return new Response(await serverAnswer(envelope), {
        headers: { "content-type": "application/json", "x-tss-serialized": "true" },
      });
    };
    return { posts, fetchFn, state };
  }

  const run = (fetchFn: FallbackFetch, onPlan?: (n: number) => void) =>
    deleteManagedChildrenNamed({
      baseUrl: BASE,
      supabaseUrl: SUPA,
      publishableKey: "pk",
      accessToken: "guardian-token",
      name: "Eetwoemanaged",
      max: 10,
      fetch: fetchFn,
      onPlan,
    });

  it("deletes only the test children, through deleteManagedChild with the guardian's token, then reads the list again", async () => {
    const children = [
      { child_user_id: "c1", display_name: "Eetwoemanaged T." },
      { child_user_id: "c2", display_name: "Someone Else" },
      { child_user_id: "c3", display_name: "Eetwoemanaged T." },
    ];
    const { posts, fetchFn } = fakeBackend(children);
    const planned: number[] = [];
    const result = await run(fetchFn, (n) => planned.push(n));
    expect(posts.map((p) => [p.id, p.childUserId])).toEqual([
      [ids.deleteManagedChild, "c1"],
      [ids.deleteManagedChild, "c3"],
    ]);
    for (const p of posts) {
      expect(p.headers.get("x-tsr-serverfn")).toBe("true");
      expect(p.headers.get("authorization")).toBe("Bearer guardian-token");
    }
    expect(planned).toEqual([2]);
    expect(result).toEqual({ found: 2, deleted: 2, left: 0, problems: [] });
    expect(children.map((c) => c.child_user_id)).toEqual(["c2"]);
    expect(describeFallback(result)).toBe("Server-side cleanup: found 2, deleted 2, 0 left.");
  });

  it("does not count a delete the server function refused, even though it answered 200", async () => {
    const { posts, fetchFn } = fakeBackend(
      [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
      { answer: "refused" },
    );
    const result = await run(fetchFn);
    expect(posts.map((p) => p.childUserId)).toEqual(["c1"]);
    expect(result).toEqual({
      found: 1,
      deleted: 0,
      left: 1,
      problems: ["a delete was refused by the server function"],
    });
    expect(describeFallback(result)).not.toContain(SECRET);
  });

  it.each([
    ["a page instead of a server function answer", async () => "<!doctype html><html></html>"],
    ["JSON that is not a result envelope", () => serverAnswer({ ok: true })],
  ])(
    "never counts a delete that answered 200 with %s: it says the answer could not be read",
    async (_, body) => {
      const { posts, fetchFn } = fakeBackend(
        [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
        { answer: { status: 200, body: await body() } },
      );
      const result = await run(fetchFn);
      expect(posts.map((p) => p.childUserId)).toEqual(["c1"]);
      expect(result).toEqual({
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["a delete answered 200 with an answer that could not be read"],
      });
      expect(describeFallback(result)).toBe(
        "Server-side cleanup: found 1, deleted 0, 1 left (a delete answered 200 with an answer that could not be read).",
      );
    },
  );

  it.each([
    [
      500,
      "the server's error on its own, as it sends when the function throws",
      () => serverThrown(new Error(SECRET)),
    ],
    [500, "a result envelope with no error", () => serverAnswer(DONE_ENVELOPE)],
    [401, "a result envelope with no error", () => serverAnswer(DONE_ENVELOPE)],
  ])("never counts a delete that answered %i, whatever its body: %s", async (status, _, body) => {
    const { posts, fetchFn } = fakeBackend(
      [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
      { answer: { status, body: await body() } },
    );
    const result = await run(fetchFn);
    expect(posts.map((p) => p.childUserId)).toEqual(["c1"]);
    expect(result).toEqual({
      found: 1,
      deleted: 0,
      left: 1,
      problems: [`a delete answered ${status}`],
    });
    expect(describeFallback(result)).not.toContain(SECRET);
  });

  it("keeps going after a failed delete: the next test child is still deleted", async () => {
    const children = [
      { child_user_id: "c1", display_name: "Eetwoemanaged T." },
      { child_user_id: "c2", display_name: "Eetwoemanaged T." },
    ];
    const { posts, fetchFn } = fakeBackend(children, {
      answer: [{ status: 500, body: JSON.stringify({ message: SECRET }) }, "done"],
    });
    const result = await run(fetchFn);
    expect(posts.map((p) => p.childUserId)).toEqual(["c1", "c2"]);
    expect(result).toEqual({
      found: 2,
      deleted: 1,
      left: 1,
      problems: ["a delete answered 500"],
    });
    expect(children.map((c) => c.child_user_id)).toEqual(["c1"]);
    expect(describeFallback(result)).toBe(
      "Server-side cleanup: found 2, deleted 1, 1 left (a delete answered 500).",
    );
  });

  it("reports what the second list read finds, not what the deletes answered: a child still listed is left", async () => {
    const { posts, fetchFn } = fakeBackend(
      [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
      { answer: "done, still listed" },
    );
    const result = await run(fetchFn);
    expect(posts.map((p) => p.childUserId)).toEqual(["c1"]);
    expect(result).toEqual({ found: 1, deleted: 1, left: 1, problems: [] });
    expect(describeFallback(result)).toBe("Server-side cleanup: found 1, deleted 1, 1 left.");
  });

  it("says it could not re-read what is left when the second list read fails", async () => {
    const { posts, fetchFn } = fakeBackend(
      [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
      { listAnswers: [200, 500] },
    );
    const result = await run(fetchFn);
    expect(posts.map((p) => p.childUserId)).toEqual(["c1"]);
    expect(result).toEqual({
      found: 1,
      deleted: 1,
      left: null,
      problems: ["listing the children answered 500"],
    });
    expect(describeFallback(result)).toBe(
      "Server-side cleanup: found 1, deleted 1, could not re-read what is left (listing the children answered 500).",
    );
  });

  it("deletes nothing when more children match than a guardian can have", async () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      child_user_id: `c${i}`,
      display_name: "Eetwoemanaged T.",
    }));
    const { posts, fetchFn } = fakeBackend(many);
    const result = await run(fetchFn);
    expect(posts).toHaveLength(0);
    expect(result.deleted).toBe(0);
    expect(result.problems).toEqual([
      "11 children match, more than a guardian can have: deleted none",
    ]);
  });

  it("never throws: a list it cannot read is reported by status, and nothing is deleted", async () => {
    const { posts, fetchFn } = fakeBackend(
      [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }],
      { listAnswers: [500] },
    );
    const result = await run(fetchFn);
    expect(posts).toHaveLength(0);
    expect(describeFallback(result)).toBe(
      "Server-side cleanup: could not list the guardian's children (listing the children answered 500).",
    );
  });

  const oneTestChild = () => [{ child_user_id: "c1", display_name: "Eetwoemanaged T." }];
  type Row = {
    request: string;
    options: Parameters<typeof fakeBackend>[1];
    posts: number;
    result: FallbackResult;
    text: string;
  };

  it.each<Row & { bound: number }>([
    {
      request: "the first list read",
      options: { listAnswers: ["hang"] },
      bound: FALLBACK_LIST_TIMEOUT_MS,
      posts: 0,
      result: {
        found: null,
        deleted: 0,
        left: null,
        problems: ["listing the children answered no response within 20 s"],
      },
      text: "Server-side cleanup: could not list the guardian's children (listing the children answered no response within 20 s).",
    },
    {
      request: "the module read",
      options: { moduleAnswer: "hang" },
      bound: FALLBACK_MODULE_TIMEOUT_MS,
      posts: 0,
      result: {
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["reading the module answered no response within 15 s"],
      },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (reading the module answered no response within 15 s).",
    },
    {
      request: "a delete",
      options: { answer: "hang" },
      bound: FALLBACK_DELETE_TIMEOUT_MS,
      posts: 1,
      result: {
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["a delete answered no response within 60 s"],
      },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (a delete answered no response within 60 s).",
    },
    {
      request: "the second list read",
      options: { listAnswers: [200, "hang"] },
      bound: FALLBACK_LIST_TIMEOUT_MS,
      posts: 1,
      result: {
        found: 1,
        deleted: 1,
        left: null,
        problems: ["listing the children answered no response within 20 s"],
      },
      text: "Server-side cleanup: found 1, deleted 1, could not re-read what is left (listing the children answered no response within 20 s).",
    },
  ])(
    "abandons $request when it never answers, at its own bound, and says so",
    async ({ options, bound, posts: postCount, result, text }) => {
      vi.useFakeTimers();
      try {
        const { posts, fetchFn, state } = fakeBackend(oneTestChild(), options);
        let settled = false;
        const pending = run(fetchFn).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(bound - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        const got = await pending;
        expect(state.aborted).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(posts).toHaveLength(postCount);
        expect(got).toEqual(result);
        expect(describeFallback(got)).toBe(text);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  const failed = () => new TypeError(`fetch failed ${SECRET}`);

  it.each<Row>([
    {
      request: "the first list read",
      options: { listAnswers: [failed()] },
      posts: 0,
      result: {
        found: null,
        deleted: 0,
        left: null,
        problems: ["listing the children answered no response within 20 s"],
      },
      text: "Server-side cleanup: could not list the guardian's children (listing the children answered no response within 20 s).",
    },
    {
      request: "the module read",
      options: { moduleAnswer: failed() },
      posts: 0,
      result: {
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["reading the module answered no response within 15 s"],
      },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (reading the module answered no response within 15 s).",
    },
    {
      request: "a delete",
      options: { answer: failed() },
      posts: 1,
      result: {
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["a delete answered no response within 60 s"],
      },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (a delete answered no response within 60 s).",
    },
  ])(
    "never throws when $request fails outright: it returns a result that leaves out the error's text",
    async ({ options, posts: postCount, result, text }) => {
      vi.useFakeTimers();
      try {
        const { posts, fetchFn } = fakeBackend(oneTestChild(), options);
        const pending = run(fetchFn);
        await vi.advanceTimersByTimeAsync(0);
        await expect(pending).resolves.toEqual(result);
        const got = await pending;
        expect(vi.getTimerCount()).toBe(0);
        expect(posts).toHaveLength(postCount);
        expect(describeFallback(got)).toBe(text);
        expect(describeFallback(got)).not.toContain(SECRET);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  const moduleWithoutDelete = Object.entries(ids)
    .filter(([n]) => n !== "deleteManagedChild")
    .map(([n, id]) => `export const ${n} = createClientRpc("${id}");`)
    .concat(`// ${SECRET}`)
    .join("\n");

  it.each<Row>([
    {
      request: "a list answer (200) that is not JSON",
      options: { listAnswers: [{ status: 200, body: `<!doctype html><p>${SECRET}</p>` }] },
      posts: 0,
      result: {
        found: null,
        deleted: 0,
        left: null,
        problems: ["listing the children answered with no list"],
      },
      text: "Server-side cleanup: could not list the guardian's children (listing the children answered with no list).",
    },
    {
      request: "a list answer (200) that is no list",
      options: { listAnswers: [{ status: 200, body: JSON.stringify({ message: SECRET }) }] },
      posts: 0,
      result: {
        found: null,
        deleted: 0,
        left: null,
        problems: ["listing the children answered with no list"],
      },
      text: "Server-side cleanup: could not list the guardian's children (listing the children answered with no list).",
    },
    {
      request: "a module read that answers 404",
      options: { moduleAnswer: { status: 404, body: `Not found: ${SECRET}` } },
      posts: 0,
      result: { found: 1, deleted: 0, left: 1, problems: ["reading the module answered 404"] },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (reading the module answered 404).",
    },
    {
      request: "a module read that answers 500, even with the module's ids in its body",
      options: { moduleAnswer: { status: 500, body: `${moduleSource}\n// ${SECRET}` } },
      posts: 0,
      result: { found: 1, deleted: 0, left: 1, problems: ["reading the module answered 500"] },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (reading the module answered 500).",
    },
    {
      request: "a module with no delete id",
      options: { moduleAnswer: { status: 200, body: moduleWithoutDelete } },
      posts: 0,
      result: {
        found: 1,
        deleted: 0,
        left: 1,
        problems: ["the dev server's module names no deleteManagedChild id"],
      },
      text: "Server-side cleanup: found 1, deleted 0, 1 left (the dev server's module names no deleteManagedChild id).",
    },
  ])(
    "deletes nothing after $request, and says so in its own words only",
    async ({ options, posts: postCount, result, text }) => {
      const { posts, fetchFn } = fakeBackend(oneTestChild(), options);
      const got = await run(fetchFn);
      expect(posts).toHaveLength(postCount);
      expect(got).toEqual(result);
      expect(describeFallback(got)).toBe(text);
      expect(JSON.stringify(got)).not.toContain(SECRET);
      expect(describeFallback(got)).not.toContain(SECRET);
    },
  );
});
