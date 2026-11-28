import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SERVER_FN_BASE,
  SERVER_FN_MODULE,
  ServerFnWarmupError,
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

  it("gives every request a deadline, so a hung server cannot stall setup forever", async () => {
    const server = fakeServer(threeModules());
    await warmServerFns({ baseUrl: BASE, modules: [A], fetch: server.fetch, timeoutMs: 1234 });
    for (const s of server.seen) expect(s.init.signal).toBeInstanceOf(AbortSignal);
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
});

describe("global setup runs it in the right place", () => {
  const gs = readFileSync("e2e/global-setup.ts", "utf8");
  const at = (s: string) => {
    const i = gs.indexOf(s);
    expect(i, s).toBeGreaterThan(-1);
    return i;
  };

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
