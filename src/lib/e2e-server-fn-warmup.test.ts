import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVER_FN_BASE,
  SERVER_FN_MODULE,
  ServerFnWarmupError,
  WARMUP_DEADLINE_MS,
  WARMUP_MAX_CONSECUTIVE_FAILURES,
  WARMUP_REQUEST_TIMEOUT_MS,
  devServerFnTarget,
  listServerFnModules,
  serverFnIdsIn,
  warmServerFns,
  type WarmupFetch,
} from "../../e2e/helpers/server-fn-warmup";

/**
 * Tests of the E2E server-function warm-up (e2e/helpers/server-fn-warmup.ts), with a fake
 * dev server. No network, no Supabase project.
 */

const BASE = "http://localhost:8080";

/** A `vite dev` server-function id: base64url JSON naming the provider module and export. */
const devId = (file: string, name: string) =>
  Buffer.from(
    JSON.stringify({
      file: `/${file}?tss-serverfn-split`,
      export: `${name}_createServerFn_handler`,
    }),
  ).toString("base64url");

/** What the dev server sends for a module, shaped like TanStack Start's client transform. */
const clientTransform = (file: string, names: string[]) =>
  [
    `import { createClientRpc } from "/node_modules/.vite/deps/@tanstack_react-start_client-rpc.js?v=0";`,
    `import { createServerFn } from "/node_modules/.vite/deps/@tanstack_react-start.js?v=0";`,
    ...names.map(
      (n) =>
        `export const ${n} = createServerFn({ method: "POST" }).handler(createClientRpc("${devId(file, n)}"));`,
    ),
  ].join("\n");

type Seen = { method: string; url: string; init: RequestInit };

/**
 * A dev server holding these modules. Every server function rejects a PUT with 405, as
 * TanStack Start does straight after the lookup. `answer` overrides the reply to a call.
 */
function fakeServer(
  modules: Record<string, string>,
  answer?: (id: string) => Response | undefined,
) {
  const seen: Seen[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch: WarmupFetch = async (url, init) => {
    seen.push({ method: String(init.method), url, init });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Uneven delays, so overlapping requests would show up in maxInFlight.
      await new Promise((r) => setTimeout(r, 1 + (seen.length % 3) * 4));
      const path = url.slice(BASE.length);
      if (init.method === "GET") {
        const code = modules[path.slice(1)];
        return code === undefined
          ? new Response("not found", { status: 404 })
          : new Response(code, { status: 200, headers: { "content-type": "text/javascript" } });
      }
      const id = path.slice(`${SERVER_FN_BASE}/`.length);
      return (
        answer?.(id) ??
        new Response("expected POST method. Got PUT", {
          status: 405,
          headers: { allow: "POST", "content-type": "text/plain;charset=UTF-8" },
        })
      );
    } finally {
      inFlight -= 1;
    }
  };
  return { fetch, seen, maxInFlight: () => maxInFlight };
}

const A = "src/lib/a.functions.ts";
const B = "src/lib/b.functions.ts";
const C = "src/utils/c.functions.ts";
const threeModules = () => ({
  [A]: clientTransform(A, ["listA", "saveA"]),
  [B]: clientTransform(B, ["listB"]),
  [C]: clientTransform(C, ["c1", "c2", "c3"]),
});

describe("the warm-up loads each module once, one request at a time", () => {
  it("reads each module's ids, then calls one of its functions, never two requests at once", async () => {
    const server = fakeServer(threeModules());
    const result = await warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch: server.fetch });
    expect(server.maxInFlight()).toBe(1);
    expect(server.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${BASE}/${A}`,
      `PUT ${BASE}${SERVER_FN_BASE}/${devId(A, "listA")}`,
      `GET ${BASE}/${B}`,
      `PUT ${BASE}${SERVER_FN_BASE}/${devId(B, "listB")}`,
      `GET ${BASE}/${C}`,
      `PUT ${BASE}${SERVER_FN_BASE}/${devId(C, "c1")}`,
    ]);
    expect(result.modules).toBe(3);
    expect(result.slowest?.module).toMatch(/functions\.ts$/);
  });

  it("calls with a PUT no function accepts, the RPC header and no body, so no handler runs", async () => {
    const server = fakeServer(threeModules());
    await warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch: server.fetch });
    const calls = server.seen.filter((s) => s.url.includes(SERVER_FN_BASE));
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.method).toBe("PUT");
      // src/start.ts refuses /_serverFn requests without this header.
      expect(call.init.headers).toEqual({ "x-tsr-serverFn": "true" });
      expect(call.init.body).toBeUndefined();
    }
  });

  it("talks only to the server it is given, with or without a trailing slash", async () => {
    const server = fakeServer(threeModules());
    await warmServerFns({ baseUrl: `${BASE}/`, modules: [A, B, C], fetch: server.fetch });
    expect(server.seen.length).toBe(6);
    for (const s of server.seen) expect(s.url.startsWith(`${BASE}/`)).toBe(true);
    expect(server.seen.some((s) => s.url.includes("//src") || s.url.includes("//_serverFn"))).toBe(
      false,
    );
  });

  it("gives every request an abort signal, and leaves no timer behind when it is done", async () => {
    vi.useFakeTimers();
    try {
      const server = fakeServer(threeModules());
      const run = warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch: server.fetch });
      // Enough for the fake server's few-millisecond answers, far short of any timeout, so a
      // request timer that was not cleared would still be pending here.
      await vi.advanceTimersByTimeAsync(1_000);
      await run;
      for (const s of server.seen) expect(s.init.signal).toBeInstanceOf(AbortSignal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the warm-up fails loudly when it cannot show it did its job", () => {
  const failure = async (run: Promise<unknown>) => {
    const err = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ServerFnWarmupError);
    return err as ServerFnWarmupError;
  };

  it("refuses an empty module list (discovery found nothing)", async () => {
    const server = fakeServer({});
    const err = await failure(warmServerFns({ baseUrl: BASE, modules: [], fetch: server.fetch }));
    expect(err.problems).toEqual(["No server-function modules were found under src/."]);
    expect(server.seen).toHaveLength(0);
  });

  it("refuses a module whose transform names no server function", async () => {
    const server = fakeServer({ ...threeModules(), [B]: "export const x = 1;" });
    const err = await failure(
      warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch: server.fetch }),
    );
    expect(err.problems).toHaveLength(1);
    expect(err.problems[0]).toMatch(/^src\/lib\/b\.functions\.ts: .*names no server function/);
    // The other modules are still loaded, and named in the order they were tried.
    expect(server.seen.filter((s) => s.method === "PUT")).toHaveLength(2);
  });

  it("refuses the 500 page a failed lookup (or a module that throws while loading) produces", async () => {
    const server = fakeServer(threeModules(), (id) =>
      id === devId(B, "listB")
        ? new Response("<html>Something went wrong</html>", {
            status: 500,
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        : undefined,
    );
    const err = await failure(
      warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch: server.fetch }),
    );
    expect(err.problems).toHaveLength(1);
    expect(err.problems[0]).toContain(B);
    expect(err.problems[0]).toContain("listB_createServerFn_handler answered 500 text/html");
    expect(err.message).toContain("server-fn-warmup.ts");
  });

  it("refuses any answer but the method rejection, a 200 (a handler ran) included", async () => {
    for (const reply of [
      new Response('{"result":null}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      new Response("Method Not Allowed", { status: 405 }),
      new Response('{"error":"Server function requests must use the app RPC client."}', {
        status: 400,
      }),
    ]) {
      const server = fakeServer(threeModules(), (id) =>
        id === devId(A, "listA") ? reply : undefined,
      );
      const err = await failure(
        warmServerFns({ baseUrl: BASE, modules: [A], fetch: server.fetch }),
      );
      expect(err.problems[0]).toContain(`answered ${reply.status}`);
    }
  });

  it("refuses an id that does not name the module it came from", async () => {
    const server = fakeServer({ [A]: clientTransform(B, ["listB"]) });
    const err = await failure(warmServerFns({ baseUrl: BASE, modules: [A], fetch: server.fetch }));
    expect(err.problems[0]).toMatch(/does not name the module/);
    expect(server.seen.filter((s) => s.method === "PUT")).toHaveLength(0);
  });

  it("refuses a module the dev server does not serve", async () => {
    const server = fakeServer({ [A]: clientTransform(A, ["listA"]) });
    const err = await failure(
      warmServerFns({ baseUrl: BASE, modules: [A, B], fetch: server.fetch }),
    );
    expect(err.problems).toEqual([`${B}: the dev server answered 404 for the module.`]);
  });

  it("reports a request that fails instead of swallowing it", async () => {
    const server = fakeServer(threeModules());
    const fetch: WarmupFetch = (url, init) =>
      url.includes(SERVER_FN_BASE) && url.endsWith(devId(C, "c1"))
        ? Promise.reject(new Error("The operation was aborted due to timeout"))
        : server.fetch(url, init);
    const err = await failure(warmServerFns({ baseUrl: BASE, modules: [A, B, C], fetch }));
    expect(err.problems).toEqual([
      `${C}: the request failed (The operation was aborted due to timeout).`,
    ]);
  });
});

describe("it cannot outlive its deadline or keep calling a server that is gone", () => {
  // Fake timers drive both the per-request timeout and the deadline: setTimeout and Date.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const many = Array.from(
    { length: 76 },
    (_, i) => `src/lib/m${String(i).padStart(2, "0")}.functions.ts`,
  );
  const manyModules = () => Object.fromEntries(many.map((m) => [m, clientTransform(m, ["fn"])]));

  /** Runs the warm-up to the end on fake time; returns its error and how much fake time passed. */
  async function runOnFakeTime(options: Parameters<typeof warmServerFns>[0]) {
    const started = Date.now();
    let elapsed = -1;
    const settled = warmServerFns({ now: () => Date.now(), ...options }).then(
      () => {
        elapsed = Date.now() - started;
        return null;
      },
      (e: unknown) => {
        elapsed = Date.now() - started;
        return e;
      },
    );
    await vi.runAllTimersAsync();
    const err = await settled;
    expect(vi.getTimerCount()).toBe(0);
    return { err: err as ServerFnWarmupError | null, elapsed };
  }

  /** A server that accepts every request and never answers, until the request is aborted. */
  const hung: WarmupFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  it("has the documented limits: 3 minutes in all, 60 s a request, 3 failures in a row", () => {
    expect(WARMUP_DEADLINE_MS).toBe(180_000);
    expect(WARMUP_REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(WARMUP_MAX_CONSECUTIVE_FAILURES).toBe(3);
  });

  it("stops a hung server after three timed-out modules, within the deadline, naming the rest", async () => {
    let calls = 0;
    const fetch: WarmupFetch = (url, init) => {
      calls += 1;
      return hung(url, init);
    };
    const { err, elapsed } = await runOnFakeTime({ baseUrl: BASE, modules: many, fetch });
    expect(err).toBeInstanceOf(ServerFnWarmupError);
    expect(elapsed).toBeLessThanOrEqual(WARMUP_DEADLINE_MS);
    expect(calls).toBe(3);
    expect(err!.problems).toEqual(
      many.slice(0, 3).map((m) => `${m}: the request failed (no answer within 60 s).`),
    );
    expect(err!.notTried).toEqual(many.slice(3));
    expect(err!.stoppedBecause).toMatch(/^3 requests in a row failed/);
    // The error printed at the end of setup lists both what failed and what was not tried.
    expect(err!.message).toContain(`- ${many[2]}: the request failed`);
    expect(err!.message).toContain("Not tried (73):");
    expect(
      err!.message.endsWith(
        many
          .slice(3)
          .map((m) => `  - ${m}`)
          .join("\n"),
      ),
    ).toBe(true);
  });

  it("stops at once after three refused connections, without trying the other modules", async () => {
    const seen: string[] = [];
    const fetch: WarmupFetch = async (url) => {
      seen.push(url);
      throw new TypeError("fetch failed (connect ECONNREFUSED 127.0.0.1:8080)");
    };
    const { err, elapsed } = await runOnFakeTime({ baseUrl: BASE, modules: many, fetch });
    expect(elapsed).toBe(0);
    expect(seen).toEqual(many.slice(0, 3).map((m) => `${BASE}/${m}`));
    expect(err!.problems).toHaveLength(3);
    expect(err!.problems[0]).toContain("ECONNREFUSED");
    expect(err!.notTried).toEqual(many.slice(3));
  });

  it("stops at the deadline when every module answers, but slowly, naming what it did not try", async () => {
    // 5 s per request, 10 s per module: 76 modules would need 760 s.
    const server = fakeServer(manyModules());
    const fetch: WarmupFetch = async (url, init) => {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5_000);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(init.signal?.reason);
        });
      });
      return server.fetch(url, init);
    };
    const { err, elapsed } = await runOnFakeTime({ baseUrl: BASE, modules: many, fetch });
    expect(elapsed).toBe(WARMUP_DEADLINE_MS);
    // 17 modules finish in 170 s; the 18th is cut off at 180 s, the deadline, not after 60 s.
    expect(err!.problems).toEqual([
      `${many[17]}: the request failed (the warm-up's 180 s deadline passed).`,
    ]);
    expect(err!.stoppedBecause).toBe("the warm-up's 180 s deadline passed");
    expect(err!.notTried).toEqual(many.slice(18));
    expect(err!.message).toContain(
      "Stopped early: the warm-up's 180 s deadline passed. Not tried (58):",
    );
  });

  it("cuts a hung request short at the deadline instead of waiting out its own 60 s", async () => {
    const server = fakeServer(threeModules());
    const fetch: WarmupFetch = (url, init) =>
      url.endsWith(B) ? hung(url, init) : server.fetch(url, init);
    const { err, elapsed } = await runOnFakeTime({
      baseUrl: BASE,
      modules: [A, B, C],
      fetch,
      deadlineMs: 30_000,
    });
    expect(elapsed).toBe(30_000);
    expect(err!.problems).toEqual([
      `${B}: the request failed (the warm-up's 30 s deadline passed).`,
    ]);
    expect(err!.notTried).toEqual([C]);
  });

  it("keeps going after one hung module and reports it once its request times out", async () => {
    const server = fakeServer(threeModules());
    const fetch: WarmupFetch = (url, init) =>
      url.endsWith(B) ? hung(url, init) : server.fetch(url, init);
    const { err, elapsed } = await runOnFakeTime({ baseUrl: BASE, modules: [A, B, C], fetch });
    expect(elapsed).toBeGreaterThanOrEqual(WARMUP_REQUEST_TIMEOUT_MS);
    expect(elapsed).toBeLessThan(WARMUP_REQUEST_TIMEOUT_MS + 1_000);
    expect(err!.problems).toEqual([`${B}: the request failed (no answer within 60 s).`]);
    expect(err!.notTried).toEqual([]);
    expect(err!.stoppedBecause).toBeNull();
    expect(server.seen.filter((s) => s.method === "PUT").map((s) => s.url)).toEqual([
      `${BASE}${SERVER_FN_BASE}/${devId(A, "listA")}`,
      `${BASE}${SERVER_FN_BASE}/${devId(C, "c1")}`,
    ]);
  });

  it("counts only failures in a row: an answered module resets the count", async () => {
    const server = fakeServer(manyModules());
    const failing = new Set(many.filter((_, i) => i % 3 !== 2)); // fail, fail, answer, ...
    const fetch: WarmupFetch = (url, init) =>
      [...failing].some((m) => url === `${BASE}/${m}`)
        ? Promise.reject(new Error("socket hang up"))
        : server.fetch(url, init);
    const { err } = await runOnFakeTime({ baseUrl: BASE, modules: many, fetch });
    expect(err!.notTried).toEqual([]);
    expect(err!.problems).toHaveLength(failing.size);
  });

  it("does not stop early for wrong answers: the server is up, so every module is tried", async () => {
    const server = fakeServer(
      manyModules(),
      () => new Response("<html>Something went wrong</html>", { status: 500 }),
    );
    const { err } = await runOnFakeTime({ baseUrl: BASE, modules: many, fetch: server.fetch });
    expect(err!.problems).toHaveLength(76);
    expect(err!.notTried).toEqual([]);
    expect(err!.stoppedBecause).toBeNull();
  });
});

describe("reading ids", () => {
  it("finds every createClientRpc id once, in order, in either quote style", () => {
    const code = `${clientTransform(A, ["one", "two"])}\nconst again = createClientRpc('${devId(A, "three")}');\nconst dup = createClientRpc("${devId(A, "one")}");`;
    expect(serverFnIdsIn(code)).toEqual([devId(A, "one"), devId(A, "two"), devId(A, "three")]);
    expect(serverFnIdsIn("createServerFn().handler(async () => 1)")).toEqual([]);
  });

  it("decodes a dev id to the module and export it names, and nothing else", () => {
    expect(devServerFnTarget(devId(A, "listA"))).toEqual({
      file: `/${A}?tss-serverfn-split`,
      export: "listA_createServerFn_handler",
    });
    expect(devServerFnTarget("not-base64-json")).toBeNull();
    expect(devServerFnTarget(Buffer.from('{"file":1}').toString("base64url"))).toBeNull();
  });
});

describe("which modules it loads", () => {
  it("finds every *.functions.ts under src, at any depth, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "warmup-"));
    for (const [rel, text] of Object.entries({
      "src/a.functions.ts": "",
      "src/lib/deep/b.functions.ts": "",
      "src/lib/c.functions.test.ts": "",
      "src/lib/d.ts": "",
      "src/lib/e.functions.tsx": "",
      "e2e/f.functions.ts": "",
    })) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    expect(listServerFnModules(root)).toEqual([
      "src/a.functions.ts",
      "src/lib/deep/b.functions.ts",
    ]);
  });

  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? sources(join(dir, e.name))
        : /\.tsx?$/.test(e.name)
          ? [join(dir, e.name).split("\\").join("/")]
          : [],
    );
  const callsCreateServerFn = (file: string) =>
    /\bcreateServerFn\s*(<[^>]*>)?\s*\(/.test(readFileSync(file, "utf8"));

  it("covers every server function in the app, so a new module is never missed", () => {
    const warmed = new Set(listServerFnModules("."));
    expect(warmed.size).toBeGreaterThan(0);
    const missed = sources("src")
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter(callsCreateServerFn)
      .filter((f) => !warmed.has(f));
    // A server function outside a *.functions.ts module would not be warmed, and specs
    // could race its first load again. Move it into one (the app's convention).
    expect(missed).toEqual([]);
  });

  it("every module it loads defines a server function (otherwise setup would stop)", () => {
    const empty = listServerFnModules(".").filter((f) => !callsCreateServerFn(f));
    expect(empty).toEqual([]);
    for (const f of listServerFnModules(".")) expect(f).toMatch(SERVER_FN_MODULE);
  });

  it("is used only by E2E setup, never by app code, so the build cannot include it", () => {
    const importers = sources("src")
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter((f) => readFileSync(f, "utf8").includes("server-fn-warmup"));
    expect(importers).toEqual([]);
  });

  /*
   * What the warm-up does not cover, kept honest: modules that server code loads with
   * `await import()` are not loaded by the warm-up. They matter only when they are in the dev
   * server's import cycle (they import @tanstack/react-start/server, or a *.functions.ts module,
   * both of which lead back to the server-function resolver) and no warmed module imports them
   * statically. This is a static reading of the imports, and it errs towards listing a module.
   */
  const CYCLE_ENTRY = "@tanstack/react-start/server";
  const resolveImport = (spec: string, from: string): string | null => {
    const base = spec.startsWith("@/")
      ? join("src", spec.slice(2))
      : spec.startsWith(".")
        ? relative(".", resolve(dirname(from), spec))
        : null;
    if (base === null) return null;
    for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      const f = base + ext;
      if (existsSync(f) && statSync(f).isFile()) return f.split("\\").join("/");
    }
    return null;
  };
  /** Value imports (not `import type`), as written: package names or local paths. */
  const staticImports = (file: string): string[] => {
    const code = readFileSync(file, "utf8");
    const out: string[] = [];
    for (const m of code.matchAll(
      /^\s*(?:import|export)\s+(type\s+)?([^;=]*?)\s*from\s*["']([^"']+)["']/gm,
    )) {
      const named = m[2].trim().match(/^\{([\s\S]*)\}$/);
      const typeOnly =
        m[1] !== undefined ||
        (named !== null &&
          named[1]
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
            .every((x) => x.startsWith("type ")));
      if (!typeOnly) out.push(m[3]);
    }
    for (const m of code.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push(m[1]);
    return out;
  };
  /** Every local file and package a file reaches through static imports, itself included. */
  const closure = (file: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(file)) return seen;
    seen.add(file);
    for (const spec of staticImports(file)) {
      const local = resolveImport(spec, file);
      if (local) closure(local, seen);
      else if (!spec.startsWith(".") && !spec.startsWith("@/")) seen.add(spec);
    }
    return seen;
  };

  it("names every dynamically imported module in the import cycle that the warm-up leaves cold", () => {
    const serverCode = sources("src")
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter(
        (f) =>
          /\.(functions|server)\.ts$/.test(f) ||
          // Server routes (API endpoints such as /sitemap.xml) run their handlers in the dev
          // server's module runner too; .tsx routes are pages, whose dynamic imports run in the
          // browser.
          (/^src\/routes\//.test(f) && /\.ts$/.test(f)) ||
          f.endsWith("src/start.ts") ||
          f.endsWith("src/lib/error-report-middleware.ts"),
      );
    const warm = new Set<string>();
    for (const f of listServerFnModules(".")) for (const dep of closure(f)) warm.add(dep);
    const loadedLater = new Set<string>();
    for (const f of serverCode)
      for (const m of readFileSync(f, "utf8").matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
        const local = resolveImport(m[1], f);
        if (local) loadedLater.add(local);
      }
    const inCycle = (f: string) =>
      [...closure(f)].some((dep) => dep === CYCLE_ENTRY || SERVER_FN_MODULE.test(dep));
    const cold = [...loadedLater].filter((f) => !warm.has(f) && inCycle(f)).sort();
    // A new entry here can be handed to two concurrent first calls half-loaded, and the warm-up
    // does not help. Name it in e2e/local-stack/README.md ("Server-function warm-up") and in the
    // helper's header, or load it statically from a warmed module instead.
    expect(cold).toEqual([
      "src/lib/city-sitemap.server.ts",
      "src/lib/reel-visibility.server.ts",
      "src/lib/server-fn-report.server.ts",
    ]);
    const readme = readFileSync("e2e/local-stack/README.md", "utf8");
    const helper = readFileSync("e2e/helpers/server-fn-warmup.ts", "utf8");
    for (const f of cold) {
      expect(readme, f).toContain(f);
      expect(helper, f).toContain(f);
    }
    // The cycle entry itself is warm: warmed modules import it statically.
    expect(warm.has(CYCLE_ENTRY)).toBe(true);
    // Sanity: the reading finds the dynamic imports the README calls the common case.
    expect(loadedLater.has("src/integrations/supabase/client.server.ts")).toBe(true);
    expect(inCycle("src/integrations/supabase/client.server.ts")).toBe(false);
  });
});

describe("global setup runs it in the right place", () => {
  const gs = readFileSync("e2e/global-setup.ts", "utf8");
  const at = (s: string) => {
    const i = gs.indexOf(s);
    expect(i, s).toBeGreaterThan(-1);
    return i;
  };

  it("imports the helper only at the call site, after the key is read and removed", () => {
    // A static import would run the helper's module body before the target guard does.
    expect(gs).not.toMatch(/^import[^;]*server-fn-warmup/m);
    expect(gs.match(/server-fn-warmup"/g)).toHaveLength(1);
    const load = at('await import("./helpers/server-fn-warmup")');
    expect(load).toBeGreaterThan(at("assertSafeE2eTarget("));
    expect(load).toBeGreaterThan(at("await verifyServedAppTarget("));
    expect(load).toBeGreaterThan(at("delete process.env.SUPABASE_SERVICE_ROLE_KEY;"));
    expect(load).toBeLessThan(at("await warmServerFns("));
  });

  it("after the target and launched-server checks, before the pass-through and any seeding", () => {
    const warm = at("await warmServerFns(");
    expect(warm).toBeGreaterThan(at("assertLaunchedDevServer(config?.webServer)"));
    expect(warm).toBeGreaterThan(at("await verifyServedAppTarget("));
    expect(warm).toBeLessThan(at("process.env.LOVABLE_BROWSER_SUPABASE_SESSION_JSON &&"));
    expect(warm).toBeLessThan(at("createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY"));
    expect(gs.match(/warmServerFns\(/g)).toHaveLength(1);
  });

  it("against the same base URL the served-app check verified", () => {
    const base = 'process.env.E2E_BASE_URL ?? "http://localhost:8080"';
    const verify = gs.slice(at("await verifyServedAppTarget("));
    const warm = gs.slice(at("await warmServerFns("));
    expect(verify.slice(0, 200)).toContain(base);
    expect(warm.slice(0, 200)).toContain(`baseUrl: ${base}`);
  });
});

describe("global setup loads the helper only once the guard has passed and the key is gone", () => {
  afterEach(() => {
    vi.doUnmock("../../e2e/safety/target-guard");
    vi.doUnmock("../../e2e/safety/dev-server");
    vi.doUnmock("../../e2e/helpers/server-fn-warmup");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** Global setup with its checks and the helper replaced by recorders, in a fresh module graph. */
  async function instrumentedSetup(opts: { guardRefuses?: boolean } = {}) {
    const events: string[] = [];
    vi.resetModules();
    vi.doMock("../../e2e/safety/target-guard", () => ({
      documentedProductionRefs: () => [],
      assertSafeE2eTarget: () => {
        events.push("target guard");
        if (opts.guardRefuses)
          throw Object.assign(new Error("refused by the test"), { name: "E2eTargetError" });
        return { kind: "local" };
      },
      verifyServedAppTarget: async () => {
        events.push("served-app check");
      },
    }));
    vi.doMock("../../e2e/safety/dev-server", () => ({
      assertLaunchedDevServer: () => {
        events.push("launched-server check");
      },
    }));
    // This factory runs when global setup loads the helper module, so it records exactly when
    // the helper's module body would run, and whether the key was still in the environment.
    vi.doMock("../../e2e/helpers/server-fn-warmup", () => {
      const key = "SUPABASE_SERVICE_ROLE_KEY" in process.env ? "present" : "removed";
      events.push(`helper loaded (service key ${key})`);
      return {
        listServerFnModules: () => [A],
        warmServerFns: async () => {
          events.push("warm-up");
          return { modules: 1, ms: 1, slowest: { module: A, ms: 1 } };
        },
      };
    });
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-placeholder-not-a-key");
    // The sandbox pass-through, so setup returns right after the warm-up.
    vi.stubEnv("LOVABLE_BROWSER_SUPABASE_SESSION_JSON", "{}");
    vi.stubEnv("LOVABLE_BROWSER_SUPABASE_STORAGE_KEY", "sb-placeholder-auth-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("no network in this test"))),
    );
    const { default: globalSetup } = await import("../../e2e/global-setup");
    expect(events).toEqual([]); // importing global setup loads nothing of the helper
    return { events, run: () => globalSetup({ webServer: {} as never }) };
  }

  it("guard, launched-server check, served-app check, key removed, then the helper loads and runs", async () => {
    const { events, run } = await instrumentedSetup();
    await run();
    expect(events).toEqual([
      "target guard",
      "launched-server check",
      "served-app check",
      "helper loaded (service key removed)",
      "warm-up",
    ]);
  });

  it("never loads the helper when the guard refuses", async () => {
    const { events, run } = await instrumentedSetup({ guardRefuses: true });
    await expect(run()).rejects.toMatchObject({ name: "E2eTargetError" });
    expect(events).toEqual(["target guard"]);
  });
});
