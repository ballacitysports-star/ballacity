import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM without types
import { envExports, localApiKeys } from "../../e2e/local-stack/lib.mjs";

/**
 * Black-box tests of .github/e2e-preflight.mjs, run the way the workflows run it
 * (`node .github/e2e-preflight.mjs`) with dummy, non-secret values, and of the two
 * workflows that call it: e2e.yml (every pull request, its own database) and
 * e2e-sandbox.yml (daily, the hosted sandbox). No network, no Supabase project, no
 * real credential.
 */

const SANDBOX = "abcdefghijklmnopqrst";
const OTHER = "zyxwvutsrqponmlkjihg";
const PROD = /^\s*project_id\s*=\s*"([a-z0-9]{20})"/im.exec(
  readFileSync("supabase/config.toml", "utf8"),
)![1];

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: Record<string, unknown>) =>
  `${b64({ alg: "HS256" })}.${b64(claims)}.dummy-signature`;
const url = (ref: string) => `https://${ref}.supabase.co`;

const PUBLISHABLE = jwt({ role: "anon", ref: SANDBOX });
const SERVICE = jwt({ role: "service_role", ref: SANDBOX });

/** What e2e/local-stack hands a run: a loopback address and keys that name no project. */
const LOCAL_URL = "http://127.0.0.1:24321";
const LOCAL_ANON = jwt({ role: "anon", iss: "ballacity-e2e-local" });
const LOCAL_SERVICE = jwt({ role: "service_role", iss: "ballacity-e2e-local" });

const good = (
  over: Record<string, string | undefined> = {},
): Record<string, string | undefined> => ({
  E2E_SUPABASE_URL: url(SANDBOX),
  E2E_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
  E2E_SUPABASE_PROJECT_ID: SANDBOX,
  E2E_SUPABASE_SERVICE_ROLE_KEY: SERVICE,
  E2E_SANDBOX_PROJECT_REF: SANDBOX,
  E2E_BASE_URL: "http://localhost:8080",
  ...over,
});

/**
 * A throwaway checkout whose path CONTAINS SPACES, holding the real CLI and lib plus
 * whatever repository files the test wants the preflight to read. The preflight reads
 * repo files relative to itself, so this is also how the "repo files name production"
 * tests work.
 */
function spacedCheckout(files: Record<string, string> = {}) {
  const root = join(mkdtempSync(join(tmpdir(), "pre flight ")), "my repo");
  mkdirSync(join(root, ".github"), { recursive: true });
  for (const f of ["e2e-preflight.mjs", "e2e-preflight-lib.mjs"])
    copyFileSync(resolve(".github", f), join(root, ".github", f));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const DEFAULT_ROOT = spacedCheckout();

function run(
  env: Record<string, string | undefined>,
  root: string = DEFAULT_ROOT,
  args: string[] = [],
) {
  const clean: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  const r = spawnSync(process.execPath, [join(root, ".github", "e2e-preflight.mjs"), ...args], {
    cwd: root,
    env: clean,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

/** A failing run must stop the job and must not echo any configured value. */
function expectRefused(
  env: Record<string, string | undefined>,
  mention?: string,
  args: string[] = [],
) {
  const r = run(env, DEFAULT_ROOT, args);
  expect(r.code).toBe(1);
  expect(r.out).toContain("E2E preflight FAILED");
  if (mention) expect(r.out).toContain(mention);
  for (const v of Object.values(env)) {
    if (v && v.length >= 8) expect(r.out).not.toContain(v);
  }
  for (const ref of [SANDBOX, OTHER, PROD]) expect(r.out).not.toContain(ref);
  return r;
}

describe("a consistent, designated, non-production target passes", () => {
  it("exits 0 and says it does not prove isolation", () => {
    const r = run(good());
    expect(r.code).toBe(0);
    expect(r.out).toContain("(gate) passed");
    expect(r.out).toContain("does not prove the project is isolated");
  });

  it("ignores casing, whitespace and a trailing slash", () => {
    const env = good({
      E2E_SUPABASE_URL: ` ${url(SANDBOX).toUpperCase().replace("HTTPS", "https")}/ `,
      E2E_SUPABASE_PROJECT_ID: ` ${SANDBOX.toUpperCase()} `,
      E2E_SANDBOX_PROJECT_REF: SANDBOX.toUpperCase(),
    });
    expect(run(env).code).toBe(0);
  });

  it("accepts keys that are not readable JWTs, because the URL decides where requests go", () => {
    expect(
      run(
        good({
          E2E_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
          E2E_SUPABASE_SERVICE_ROLE_KEY: "sb_secret_dummy_value",
        }),
      ).code,
    ).toBe(0);
  });
});

describe("missing or empty configuration stops the job", () => {
  it.each([
    "E2E_SUPABASE_URL",
    "E2E_SUPABASE_PUBLISHABLE_KEY",
    "E2E_SUPABASE_PROJECT_ID",
    "E2E_SUPABASE_SERVICE_ROLE_KEY",
    "E2E_SANDBOX_PROJECT_REF",
  ])("when %s is unset", (name) => {
    expectRefused(good({ [name]: undefined }), `${name} is missing or empty`);
  });

  it.each(["", "   ", "\n"])(
    "when a secret is blank (%j), which is what an unconfigured secret expands to",
    (blank) => {
      expectRefused(
        good({ E2E_SUPABASE_URL: blank, E2E_SUPABASE_PROJECT_ID: blank }),
        "is missing or empty",
      );
    },
  );

  it("when nothing is configured at all", () => {
    const r = expectRefused({});
    for (const name of [
      "E2E_SUPABASE_URL",
      "E2E_SUPABASE_PUBLISHABLE_KEY",
      "E2E_SUPABASE_PROJECT_ID",
      "E2E_SUPABASE_SERVICE_ROLE_KEY",
      "E2E_SANDBOX_PROJECT_REF",
    ]) {
      expect(r.out).toContain(name);
    }
  });
});

describe("an unknown or inconsistent target stops the job", () => {
  it.each([
    ["plain http", `http://${SANDBOX}.supabase.co`],
    ["a path", `${url(SANDBOX)}/rest/v1`],
    ["a port", `${url(SANDBOX)}:8443`],
    ["credentials in the URL", `https://user:pw@${SANDBOX}.supabase.co`],
    ["a custom domain", "https://api.example.com"],
    ["a look-alike host", `${url(SANDBOX)}.evil.test`],
    ["a local host", "http://127.0.0.1:54321"],
    ["no scheme", `${SANDBOX}.supabase.co`],
    ["a query string", `${url(SANDBOX)}?x=1`],
  ])("a URL with %s", (_label, bad) => {
    expectRefused(
      good({ E2E_SUPABASE_URL: bad }),
      "not a plain https://<project-ref>.supabase.co URL",
    );
  });

  it("when the project id names another project", () => {
    expectRefused(good({ E2E_SUPABASE_PROJECT_ID: OTHER }), "does not match");
  });

  it("when the owner's designation names another project", () => {
    expectRefused(
      good({ E2E_SANDBOX_PROJECT_REF: OTHER }),
      "E2E_SANDBOX_PROJECT_REF does not match",
    );
  });

  it("when a key carries another project's ref claim", () => {
    expectRefused(
      good({ E2E_SUPABASE_PUBLISHABLE_KEY: jwt({ role: "anon", ref: OTHER }) }),
      "belongs to a different project",
    );
    expectRefused(
      good({ E2E_SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "service_role", ref: OTHER }) }),
      "belongs to a different project",
    );
  });

  it("when both keys are the same value", () => {
    expectRefused(good({ E2E_SUPABASE_SERVICE_ROLE_KEY: PUBLISHABLE }), "same value");
  });

  it("when the base URL is not local", () => {
    expectRefused(good({ E2E_BASE_URL: "https://ballacity.lovable.app" }), "not a local address");
  });
});

describe("a production project is refused however it is supplied", () => {
  const prodAll = (ref: string) => ({
    E2E_SUPABASE_URL: url(ref),
    E2E_SUPABASE_PROJECT_ID: ref,
    E2E_SANDBOX_PROJECT_REF: ref,
    E2E_SUPABASE_PUBLISHABLE_KEY: jwt({ role: "anon", ref }),
    E2E_SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "service_role", ref }),
  });

  it("when everything consistently names it, including the owner's designation", () => {
    expectRefused(good(prodAll(PROD)), "PRODUCTION");
  });

  it("with mixed-case references", () => {
    const mixed = PROD.slice(0, 7).toUpperCase() + PROD.slice(7);
    expectRefused(
      good({ ...prodAll(mixed), E2E_SUPABASE_URL: `https://${mixed}.supabase.co` }),
      "PRODUCTION",
    );
  });

  it("when only a key claims it", () => {
    expectRefused(
      good({ E2E_SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "service_role", ref: PROD }) }),
      "PRODUCTION",
    );
  });

  it("when only the URL, id and designation name it (keys that cannot be read)", () => {
    const opaque = {
      E2E_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
      E2E_SUPABASE_SERVICE_ROLE_KEY: "sb_secret_dummy_value",
    };
    expectRefused(
      good({ ...prodAll(PROD), ...opaque }),
      "the configured target is a PRODUCTION project",
    );
  });

  it("uses the reference written in the repository's own files, not only a built-in one", () => {
    const opaque = {
      E2E_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
      E2E_SUPABASE_SERVICE_ROLE_KEY: "sb_secret_dummy_value",
    };
    const asOther = { ...prodAll(OTHER), ...opaque };
    const withToml = spacedCheckout({ "supabase/config.toml": `project_id = "${OTHER}"\n` });
    expect(run(good(asOther), withToml).code).toBe(1);
    expect(run(good(asOther), withToml).out).toContain("PRODUCTION");
    // The same values pass when no file names it, which shows the file is what blocked it.
    expect(run(good(asOther), spacedCheckout()).code).toBe(0);
    const withEnv = spacedCheckout({ ".env.production": `SUPABASE_PROJECT_ID="${OTHER}"\n` });
    expect(run(good(asOther), withEnv).code).toBe(1);
  });
});

describe("the CLI always validates, wherever it lives (B1)", () => {
  it("lives at a path with spaces in this suite", () => {
    expect(DEFAULT_ROOT).toContain(" ");
  });

  it("refuses an empty environment from a spaced path (was: exit 0, no output)", () => {
    const r = run({});
    expect(r.code).toBe(1);
    expect(r.out).toContain("E2E preflight FAILED");
  });

  it("refuses a production target from a spaced path", () => {
    expect(
      run(
        good({
          E2E_SUPABASE_URL: url(PROD),
          E2E_SUPABASE_PROJECT_ID: PROD,
          E2E_SANDBOX_PROJECT_REF: PROD,
        }),
      ).code,
    ).toBe(1);
  });

  it("passes a valid dummy target from a spaced path", () => {
    expect(run(good()).code).toBe(0);
  });

  it("refuses an unknown argument rather than ignoring it", () => {
    expectRefused(good(), "unknown argument", ["--skip"]);
    expectRefused(good(), "unknown argument", ["--runtime", "--service"]);
  });

  it("fails closed on an unexpected error", () => {
    // A directory where the lib expects nothing special still must not exit 0 if the
    // script cannot do its job: run the CLI with its lib removed.
    const root = spacedCheckout();
    writeFileSync(join(root, ".github", "e2e-preflight-lib.mjs"), "throw new Error('boom');");
    const r = run(good(), root);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain(SANDBOX);
  });
});

describe("the configuration the steps actually use is validated (B2)", () => {
  const runtimeEnv = (over: Record<string, string | undefined> = {}) => {
    const g = good();
    delete g.E2E_SUPABASE_SERVICE_ROLE_KEY;
    return {
      ...g,
      SUPABASE_URL: g.E2E_SUPABASE_URL,
      VITE_SUPABASE_URL: g.E2E_SUPABASE_URL,
      SUPABASE_PROJECT_ID: SANDBOX,
      VITE_SUPABASE_PROJECT_ID: SANDBOX,
      SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
      VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
      ...over,
    };
  };
  const serviceEnv = (over: Record<string, string | undefined> = {}) =>
    runtimeEnv({
      E2E_SUPABASE_SERVICE_ROLE_KEY: SERVICE,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE,
      ...over,
    });

  it("runtime mode passes when every value equals the validated one", () => {
    expect(run(runtimeEnv(), DEFAULT_ROOT, ["--runtime"]).code).toBe(0);
  });

  it("service mode passes when every value equals the validated one", () => {
    expect(run(serviceEnv(), DEFAULT_ROOT, ["--service"]).code).toBe(0);
  });

  it.each([
    "SUPABASE_URL",
    "VITE_SUPABASE_URL",
    "SUPABASE_PROJECT_ID",
    "VITE_SUPABASE_PROJECT_ID",
    "SUPABASE_PUBLISHABLE_KEY",
    "VITE_SUPABASE_PUBLISHABLE_KEY",
  ])("runtime mode refuses when %s is unset or blank", (name) => {
    expectRefused(runtimeEnv({ [name]: undefined }), `${name} is missing`, ["--runtime"]);
    expectRefused(runtimeEnv({ [name]: "  " }), `${name} is missing`, ["--runtime"]);
  });

  it.each([
    ["SUPABASE_URL", url(OTHER)],
    ["VITE_SUPABASE_URL", url(OTHER)],
    ["SUPABASE_URL", url(PROD)],
    ["VITE_SUPABASE_URL", url(PROD)],
    ["SUPABASE_PROJECT_ID", OTHER],
    ["VITE_SUPABASE_PROJECT_ID", PROD],
    ["SUPABASE_PUBLISHABLE_KEY", jwt({ role: "anon", ref: PROD })],
    ["VITE_SUPABASE_PUBLISHABLE_KEY", jwt({ role: "anon", ref: OTHER })],
  ])("runtime mode refuses a contradictory %s", (name, value) => {
    const r = expectRefused(runtimeEnv({ [name]: value }), "does not match", ["--runtime"]);
    expect(r.out).toContain(name);
  });

  it("refuses a contradictory value even when the E2E_* values themselves are fine (gate would pass)", () => {
    expect(run(good()).code).toBe(0);
    expect(
      run(runtimeEnv({ VITE_SUPABASE_URL: url(PROD) }), DEFAULT_ROOT, ["--runtime"]).code,
    ).toBe(1);
  });

  it("runtime mode refuses the service role key under any name", () => {
    for (const name of [
      "SUPABASE_SERVICE_ROLE_KEY",
      "E2E_SUPABASE_SERVICE_ROLE_KEY",
      "VITE_SUPABASE_SERVICE_ROLE_KEY",
    ]) {
      expectRefused(runtimeEnv({ [name]: SERVICE }), "must not be set in this step", ["--runtime"]);
    }
  });

  it("service mode refuses a service key that differs from the validated one", () => {
    expectRefused(
      serviceEnv({ SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "service_role", ref: OTHER }) }),
      "SUPABASE_SERVICE_ROLE_KEY does not match",
      ["--service"],
    );
    expectRefused(serviceEnv({ SUPABASE_SERVICE_ROLE_KEY: undefined }), "is missing", [
      "--service",
    ]);
  });

  it("refuses the service role key in any VITE_* (browser bundle) variable", () => {
    expectRefused(serviceEnv({ VITE_LEAK: SERVICE }), "carries the service role key", [
      "--service",
    ]);
  });

  it("checks roles where a key is a readable JWT", () => {
    expectRefused(
      good({ E2E_SUPABASE_PUBLISHABLE_KEY: jwt({ role: "service_role", ref: SANDBOX }) }),
      "not an anon-role key",
    );
    expectRefused(
      good({ E2E_SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "anon", ref: SANDBOX }) }),
      "not a service_role key",
    );
  });

  it("never prints a value for any of it", () => {
    const r = run(runtimeEnv({ VITE_SUPABASE_URL: url(PROD) }), DEFAULT_ROOT, ["--runtime"]);
    for (const v of [PROD, OTHER, SANDBOX, PUBLISHABLE, SERVICE]) expect(r.out).not.toContain(v);
  });
});

describe("production-seeded variables cannot enter the build (F1)", () => {
  const LIVE = "pk_live_dummyvalue1234567890";
  const envFile = (extra = "") =>
    `VITE_PAYMENTS_CLIENT_TOKEN=${LIVE}\nVITE_SUPABASE_URL=${url(PROD)}\n${extra}`;
  const root = () => spacedCheckout({ ".env.production": envFile() });
  const base = () => {
    const g = good();
    delete g.E2E_SUPABASE_SERVICE_ROLE_KEY;
    return {
      ...g,
      SUPABASE_URL: g.E2E_SUPABASE_URL,
      VITE_SUPABASE_URL: g.E2E_SUPABASE_URL,
      SUPABASE_PROJECT_ID: SANDBOX,
      VITE_SUPABASE_PROJECT_ID: SANDBOX,
      SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
      VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
    };
  };

  it("refuses when the variable is unset (it would be seeded from .env.production)", () => {
    const r = run(base(), root(), ["--runtime"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("VITE_PAYMENTS_CLIENT_TOKEN is not set");
    expect(r.out).not.toContain(LIVE);
  });

  it("refuses when the variable is empty, which vite.config.ts also seeds over", () => {
    const r = run({ ...base(), VITE_PAYMENTS_CLIENT_TOKEN: "" }, root(), ["--runtime"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("would be seeded");
  });

  it("refuses when the variable equals the production value", () => {
    const r = run({ ...base(), VITE_PAYMENTS_CLIENT_TOKEN: LIVE }, root(), ["--runtime"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("equals the production value");
    expect(r.out).not.toContain(LIVE);
  });

  it("refuses a live payments key under any name", () => {
    const r = run(
      {
        ...base(),
        VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled",
        OTHER_VAR: "sk_live_abc123",
      },
      root(),
      ["--runtime"],
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("OTHER_VAR holds a live payments key");
  });

  it.each([
    ["uppercase", "PK_LIVE_ABCDEF123456"],
    ["padded", "   pk_live_abcdef123456   "],
    ["embedded in text", 'config={"key":"pk_live_abcdef123456"}'],
    ["after a separator", "token:sk_live_abcdef123456"],
    ["a restricted key", "rk_live_abcdef123456"],
  ])("refuses a live payments key that is %s, without printing it", (_label, value) => {
    const r = run({ ...base(), VITE_PAYMENTS_CLIENT_TOKEN: value }, root(), ["--runtime"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("VITE_PAYMENTS_CLIENT_TOKEN holds a live payments key");
    expect(r.out).not.toContain("abcdef123456");
  });

  it("does not mistake a longer word for a live key", () => {
    const r = run({ ...base(), VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled" }, root(), [
      "--runtime",
    ]);
    expect(r.code).toBe(0);
  });

  it("passes with an explicit placeholder", () => {
    const r = run({ ...base(), VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled" }, root(), [
      "--runtime",
    ]);
    expect(r.code).toBe(0);
  });

  it.each(["e2e.yml", "e2e-sandbox.yml"])(
    "%s sets the placeholder in the build and in the Playwright step (which starts the server)",
    (file) => {
      const wf = readFileSync(`.github/workflows/${file}`, "utf8");
      expect(wf.match(/VITE_PAYMENTS_CLIENT_TOKEN: e2e-payments-disabled/g)?.length).toBe(2);
    },
  );

  it("both workflows cover every variable the real .env.production would seed", () => {
    const names = [...readFileSync(".env.production", "utf8").matchAll(/^\s*([A-Z_]+)\s*=/gm)].map(
      (m) => m[1],
    );
    expect(names.length).toBeGreaterThan(0);
    const sandbox = readFileSync(".github/workflows/e2e-sandbox.yml", "utf8");
    for (const n of names) expect(sandbox).toContain(`${n}:`);
    // e2e.yml takes the Supabase ones from the file the database's start writes.
    const own = readFileSync(".github/workflows/e2e.yml", "utf8");
    const written: string = envExports({ apiUrl: LOCAL_URL, keys: localApiKeys("k") });
    for (const n of names)
      expect(own.includes(`${n}: `) || written.includes(`export ${n}=`), n).toBe(true);
  });
});

describe("the run's own database: --local and --local-service", () => {
  const localEnv = (over: Record<string, string | undefined> = {}) => ({
    SUPABASE_URL: LOCAL_URL,
    VITE_SUPABASE_URL: LOCAL_URL,
    SUPABASE_PROJECT_ID: "127",
    VITE_SUPABASE_PROJECT_ID: "127",
    SUPABASE_PUBLISHABLE_KEY: LOCAL_ANON,
    VITE_SUPABASE_PUBLISHABLE_KEY: LOCAL_ANON,
    E2E_BASE_URL: "http://localhost:8080",
    VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled",
    ...over,
  });
  const localServiceEnv = (over: Record<string, string | undefined> = {}) =>
    localEnv({ SUPABASE_SERVICE_ROLE_KEY: LOCAL_SERVICE, ...over });
  const refusedInBoth = (over: Record<string, string | undefined>, mention: string) => {
    expectRefused(localEnv(over), mention, ["--local"]);
    expectRefused(localServiceEnv(over), mention, ["--local-service"]);
  };

  it("pass for a Supabase on this machine, and claim no more than that", () => {
    for (const [env, mode] of [
      [localEnv(), "--local"],
      [localServiceEnv(), "--local-service"],
    ] as const) {
      const r = run(env, DEFAULT_ROOT, [mode]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("uses a Supabase on this machine and names no hosted project");
      expect(r.out).not.toContain(LOCAL_URL);
    }
  });

  it.each(Object.keys(localEnv()).filter((n) => n.includes("SUPABASE")))(
    "refuse when %s is unset or blank",
    (name) => {
      refusedInBoth({ [name]: undefined }, `${name} is missing`);
      refusedInBoth({ [name]: " " }, `${name} is missing`);
    },
  );

  it.each([
    ["the sandbox", url(SANDBOX)],
    ["production", url(PROD)],
    ["another machine on the network", "http://10.1.2.3:54321"],
    ["a name that only starts like loopback", "http://127.0.0.1.example.com:54321"],
    ["a user name in the address", "http://user:secret-word@127.0.0.1:54321"],
    ["a path", "http://127.0.0.1:54321/elsewhere"],
    ["a query", "http://127.0.0.1:54321/?to=elsewhere"],
    ["no URL at all", "127.0.0.1:54321"],
  ])("refuse a backend that is %s", (_label, value) => {
    refusedInBoth(
      { SUPABASE_URL: value, VITE_SUPABASE_URL: value },
      "SUPABASE_URL is not a Supabase on this machine",
    );
  });

  it.each([
    ["VITE_SUPABASE_URL", "http://127.0.0.1:54399"],
    ["VITE_SUPABASE_PROJECT_ID", "another-label"],
    ["VITE_SUPABASE_PUBLISHABLE_KEY", jwt({ role: "anon", iss: "another-stack" })],
  ])("refuse a browser value that differs from the server's: %s", (name, value) => {
    refusedInBoth({ [name]: value }, `${name} does not match`);
  });

  it("refuse a hosted project's reference as the label", () => {
    refusedInBoth(
      { SUPABASE_PROJECT_ID: SANDBOX, VITE_SUPABASE_PROJECT_ID: SANDBOX },
      "SUPABASE_PROJECT_ID looks like a hosted project's reference",
    );
  });

  it("refuse a key that names a project, or that cannot be read", () => {
    const named = jwt({ role: "anon", ref: SANDBOX });
    refusedInBoth(
      { SUPABASE_PUBLISHABLE_KEY: named, VITE_SUPABASE_PUBLISHABLE_KEY: named },
      "SUPABASE_PUBLISHABLE_KEY names a hosted Supabase project",
    );
    const opaque = "sb_publishable_dummy_value";
    refusedInBoth(
      { SUPABASE_PUBLISHABLE_KEY: opaque, VITE_SUPABASE_PUBLISHABLE_KEY: opaque },
      "SUPABASE_PUBLISHABLE_KEY is not the local stack's anon key",
    );
  });

  it("refuse the service role key where the browser's key belongs", () => {
    refusedInBoth(
      {
        SUPABASE_PUBLISHABLE_KEY: LOCAL_SERVICE,
        VITE_SUPABASE_PUBLISHABLE_KEY: LOCAL_SERVICE,
      },
      "SUPABASE_PUBLISHABLE_KEY is not the local stack's anon key",
    );
    expectRefused(
      localServiceEnv({ VITE_LEAK: LOCAL_SERVICE }),
      "VITE_LEAK carries the service role key",
      ["--local-service"],
    );
  });

  it("--local refuses the service role key under any name", () => {
    for (const name of [
      "SUPABASE_SERVICE_ROLE_KEY",
      "VITE_SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SECRET_KEY",
    ])
      expectRefused(localEnv({ [name]: LOCAL_SERVICE }), `${name} must not be set in this step`, [
        "--local",
      ]);
  });

  it("--local-service needs the stack's own service role key", () => {
    expectRefused(localEnv(), "SUPABASE_SERVICE_ROLE_KEY is missing", ["--local-service"]);
    for (const wrong of [LOCAL_ANON, "sb_secret_dummy_value"])
      expectRefused(
        localEnv({ SUPABASE_SERVICE_ROLE_KEY: wrong }),
        "SUPABASE_SERVICE_ROLE_KEY is not the local stack's service_role key",
        ["--local-service"],
      );
    expectRefused(
      localEnv({ SUPABASE_SERVICE_ROLE_KEY: jwt({ role: "service_role", ref: PROD }) }),
      "SUPABASE_SERVICE_ROLE_KEY names a hosted Supabase project",
      ["--local-service"],
    );
  });

  it.each([
    ["the hosted run's inputs", "E2E_SUPABASE_URL", url(SANDBOX)],
    ["the hosted run's designation", "E2E_SANDBOX_PROJECT_REF", SANDBOX],
    ["a hosted URL", "VITE_SUPABASE_FUNCTIONS_URL", `${url(SANDBOX)}/functions/v1`],
    ["a hosted function", "VITE_FUNCTIONS_URL", `https://${SANDBOX}.functions.supabase.co`],
    [
      "a hosted database",
      "SUPABASE_DB_URL",
      `postgres://postgres.${SANDBOX}@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
    ],
    ["a bare reference", "SUPABASE_PROJECT_REF", SANDBOX],
    ["a new-style key", "VITE_SUPABASE_ANON_KEY", "sb_publishable_dummy_value"],
    ["production's reference", "E2E_BACKUP_TARGET", `db-of-${PROD}`],
    ["a hosted project's key", "OLD_SUPABASE_KEY", jwt({ role: "anon", ref: OTHER })],
  ])("refuse %s in any variable a target could come from", (_label, name, value) => {
    refusedInBoth({ [name]: value }, name);
  });

  it("refuse an app that is not served from this machine", () => {
    refusedInBoth(
      { E2E_BASE_URL: "https://staging.example.com" },
      "E2E_BASE_URL is not a local address",
    );
  });

  it("refuse whatever .env.production would fill in, and a live payments key anywhere", () => {
    const LIVE = "pk_live_dummyvalue1234567890";
    const root = spacedCheckout({ ".env.production": `VITE_PAYMENTS_CLIENT_TOKEN=${LIVE}\n` });
    for (const [env, mode] of [
      [localEnv, "--local"],
      [localServiceEnv, "--local-service"],
    ] as const) {
      for (const [value, why] of [
        [undefined, "is not set"],
        ["", "is not set"],
        [LIVE, "equals the production value"],
      ] as const) {
        const r = run(env({ VITE_PAYMENTS_CLIENT_TOKEN: value }), root, [mode]);
        expect(r.code).toBe(1);
        expect(r.out).toContain(`VITE_PAYMENTS_CLIENT_TOKEN ${why}`);
        expect(r.out).not.toContain(LIVE);
      }
      const other = run(env({ OTHER_VAR: "sk_live_abc123" }), root, [mode]);
      expect(other.code).toBe(1);
      expect(other.out).toContain("OTHER_VAR holds a live payments key");
    }
  });
});

describe("the E2E placeholder keeps payments disabled in the app itself", () => {
  it("is not recognized as a Stripe key, so billing stays in the sandbox partition", async () => {
    const { paymentsConfiguredFor, billingEnvironmentFor } = await import("./stripe");
    const placeholder = "e2e-payments-disabled";
    expect(paymentsConfiguredFor(placeholder)).toBe(false);
    expect(billingEnvironmentFor(placeholder)).toBe("sandbox");
    // The app recognizes only an exact lowercase prefix; the preflight is stricter on purpose.
    expect(billingEnvironmentFor("PK_LIVE_abc")).toBe("sandbox");
    expect(billingEnvironmentFor(" pk_live_abc")).toBe("sandbox");
    expect(billingEnvironmentFor("pk_live_abc")).toBe("live");
  });
});

/** One of the two E2E workflows, with its steps as text and as the script the runner gets. */
function workflow(file: "e2e.yml" | "e2e-sandbox.yml") {
  const wf = readFileSync(`.github/workflows/${file}`, "utf8");
  const stepBlock = (name: string) => {
    const start = wf.indexOf(`- name: ${name}`);
    expect(start).toBeGreaterThan(-1);
    // A step ends at the next step or at the comment block that introduces it.
    const rest = wf.slice(start + 5);
    const m = /\n\n? {6}(?:- |#)/.exec(rest);
    return wf.slice(start, m ? start + 5 + m.index : undefined);
  };
  /** The lines under a step's `run: |`, up to the next key of the step. */
  const stepScript = (name: string) => {
    const lines = stepBlock(name).split("\n");
    const from = lines.findIndex((l) => l.trim() === "run: |") + 1;
    expect(from).toBeGreaterThan(0);
    const end = lines.findIndex((l, i) => i >= from && l.trim() !== "" && !/^ {10}/.test(l));
    return lines
      .slice(from, end === -1 ? undefined : end)
      .map((l) => l.replace(/^ {10}/, ""))
      .join("\n")
      .trim();
  };
  /** Without comments: what the runner acts on. */
  const code = wf
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
  return { wf, code, stepBlock, stepScript };
}

describe.each(["e2e.yml", "e2e-sandbox.yml"] as const)("%s: every step", (file) => {
  const { wf, stepBlock } = workflow(file);
  const jobEnv = wf.slice(wf.indexOf("    env:\n"), wf.indexOf("    steps:"));

  it("holds no Supabase value at job level", () => {
    expect(jobEnv).not.toMatch(/SUPABASE|secrets\./);
  });

  it("keeps the service role key out of install, browsers, summary and upload", () => {
    for (const n of [
      "Install dependencies",
      "Install Playwright browsers",
      "Summarise results",
      "Upload Playwright report",
    ]) {
      expect(stepBlock(n)).not.toMatch(/SERVICE_ROLE/);
    }
    expect(wf).not.toMatch(/VITE_[A-Z_]*SERVICE/);
  });

  it("runs Playwright without traces (F2)", () => {
    expect(stepBlock("Run Playwright tests")).toContain("playwright test --trace=off");
  });

  it("sanitizes into a separate file and gates the upload on that success (B5)", () => {
    const iRedact = wf.indexOf("- name: Redact report");
    expect(iRedact).toBeGreaterThan(wf.indexOf("- name: Run Playwright tests"));
    expect(iRedact).toBeLessThan(wf.indexOf("- name: Summarise results"));
    expect(iRedact).toBeLessThan(wf.indexOf("- name: Upload Playwright report"));
    const redact = stepBlock("Redact report");
    expect(redact).toContain("id: redact");
    expect(redact).toContain("--in playwright-report/results.json --out ci-sanitized/results.json");
    expect(redact).not.toContain("--in-place");
    // The success flag is written only on the line after the redactor, never before or elsewhere.
    const lines = redact.split("\n").map((l) => l.trim());
    const node = lines.findIndex((l) => l.startsWith("node .github/ci-redact.mjs"));
    const flag = lines.findIndex((l) => l.includes("sanitized=true"));
    expect(node).toBeGreaterThan(-1);
    expect(flag).toBe(node + 1);
    expect(wf.match(/sanitized=true/g)?.length).toBe(1);
    // The shell must stop on a redactor failure: no `|| true`, no custom shell.
    expect(redact).not.toMatch(/\|\|\s*(true|:)|continue-on-error|shell:/);

    const upload = stepBlock("Upload Playwright report");
    expect(upload).toMatch(/if: always\(\) && steps\.redact\.outputs\.sanitized == 'true'/);
    expect(upload.split("\n").filter((l) => /^\s*path:/.test(l))).toEqual([
      "          path: ci-sanitized/results.json",
    ]);
    expect(upload).toContain("if-no-files-found: error");
    expect(upload).not.toContain("continue-on-error");
  });

  it("hands the report-redaction step no secrets at all (B3)", () => {
    const redact = stepBlock("Redact report");
    expect(redact).not.toMatch(/\benv:|secrets\.|SERVICE_ROLE|E2E_|SUPABASE/);
  });

  it("nothing after the redactor reads or uploads the raw report", () => {
    const after = wf
      .slice(wf.indexOf("- name: Summarise results"))
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(after).not.toMatch(/playwright-report\/results\.json/);
    expect(after).not.toMatch(/test-results/);
  });

  it("has no separate dev-server steps: Playwright owns the server lifecycle", () => {
    expect(wf).not.toMatch(/- name: (Start|Stop) dev server/);
    expect(wf).not.toMatch(/bun run dev|dev-server\.(log|pid)/);
  });

  it("streams Playwright's output through the redactor with pipefail and nothing swallowed", () => {
    const step = stepBlock("Run Playwright tests");
    expect(step).toContain("shell: bash");
    expect(step).toContain(
      "playwright test --trace=off 2>&1 | node .github/ci-redact.mjs --stream",
    );
    expect(step).not.toMatch(/\|\|\s*(true|:)|continue-on-error|set \+e|tee /);
  });

  it("preflights the same step that receives credentials", () => {
    const local = file === "e2e.yml";
    expect(stepBlock("Build (dev mode)")).toContain(
      `node .github/e2e-preflight.mjs ${local ? "--local" : "--runtime"}\n`,
    );
    expect(stepBlock("Run Playwright tests")).toContain(
      `node .github/e2e-preflight.mjs ${local ? "--local-service" : "--service"}\n`,
    );
  });
});

describe("the service role key inside the Playwright process", () => {
  it("global-setup reads the key only after the guard and removes it (ordering, not import-time)", () => {
    const gs = readFileSync("e2e/global-setup.ts", "utf8");
    const guard = gs.indexOf("assertLaunchedDevServer(config?.webServer)");
    const read = gs.indexOf(
      "const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;",
    );
    const del = gs.indexOf("delete process.env.SUPABASE_SERVICE_ROLE_KEY;");
    const fn = gs.indexOf("export default async function globalSetup");
    expect(fn).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(fn);
    expect(read).toBeGreaterThan(guard);
    expect(del).toBeGreaterThan(read);
    // No import-time read or delete.
    expect(gs.match(/process\.env\.SUPABASE_SERVICE_ROLE_KEY/g)?.length).toBe(2);
  });

  it("the live-key pattern matches the launcher's", () => {
    const lib = readFileSync(".github/e2e-preflight-lib.mjs", "utf8");
    const launcher = readFileSync("e2e/safety/start-dev-server.mjs", "utf8");
    const re = "(?:^|[^a-z0-9])(?:pk|sk|rk)_live_";
    expect(lib).toContain(`/${re}/i`);
    expect(launcher).toContain(`/${re}/i`);
  });
});

describe("e2e-sandbox.yml: the one workflow that may reach a hosted project", () => {
  const { code, stepBlock } = workflow("e2e-sandbox.yml");
  const steps = [...code.matchAll(/^ {6}- (?:name|uses): (.+)$/gm)].map((m) => m[1]);

  it("no other workflow reads a secret, a repository variable or an Environment", () => {
    const others = readdirSync(".github/workflows").filter((f) => f !== "e2e-sandbox.yml");
    expect(others).toContain("e2e.yml");
    for (const f of others) {
      const other = readFileSync(join(".github/workflows", f), "utf8")
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"))
        .join("\n");
      expect(other, f).not.toMatch(/\bsecrets\b|\bvars\.|^\s*environment:/m);
    }
  });

  it("runs main's code only: once a day or by hand, never for a pull request", () => {
    const on = code.slice(code.indexOf("\non:\n"), code.indexOf("\npermissions:"));
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
    expect(code).toContain("\n    if: github.ref == 'refs/heads/main'\n");
  });

  it("keeps the protected Environment and one run at a time", () => {
    expect(code).toContain("\n    environment: e2e-sandbox\n");
    expect(code).toMatch(
      /\n {4}concurrency:\n {6}group: e2e-shared-supabase-fixtures\n {6}cancel-in-progress: false\n/,
    );
  });

  it("verifies the target before it installs or runs anything", () => {
    expect(steps.slice(0, 2)).toEqual(["actions/checkout@v4", "Verify E2E target (fail closed)"]);
    expect(stepBlock("Verify E2E target (fail closed)")).toMatch(
      /run: node \.github\/e2e-preflight\.mjs$/,
    );
  });

  it("keeps the service role key out of the build", () => {
    expect(stepBlock("Build (dev mode)")).not.toMatch(/SERVICE_ROLE/);
  });
});

describe("e2e.yml: a database of its own, and nothing else", () => {
  const { wf, code, stepBlock, stepScript } = workflow("e2e.yml");

  it("names no hosted project and waits for no other run", () => {
    expect(wf).not.toMatch(/supabase\.(co|in)\b|e2e-shared-supabase-fixtures/);
    // One group, per branch: a new push replaces that branch's older run and touches no other.
    expect(code.match(/\bconcurrency:/g)).toHaveLength(1);
    expect(code).toMatch(
      /\nconcurrency:\n {2}group: e2e-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: true\n/,
    );
  });

  it("runs for every pull request, forks and Dependabot included, and for main", () => {
    expect(code).toContain("\non:\n  pull_request:\n  push:\n    branches: [main]\n");
    const job = code.slice(code.indexOf("\n  playwright:\n"), code.indexOf("\n    steps:\n"));
    expect(job).not.toMatch(/^ {4}if:/m);
  });

  it("no browser test looks for database requests at a hosted address, where these runs send none", () => {
    const specs = readdirSync("e2e", { recursive: true, encoding: "utf8" }).filter((f) =>
      f.endsWith(".spec.ts"),
    );
    expect(specs.length).toBeGreaterThan(50);
    for (const f of specs)
      expect(readFileSync(join("e2e", f), "utf8"), f).not.toMatch(/supabase\\?\.(?:co|in)\b/);
  });

  it("downloads every image, then starts the database, before the build and the tests", () => {
    expect(stepScript("Start the database").split("\n")).toEqual([
      "node e2e/local-stack/stack.mjs pull",
      "node e2e/local-stack/stack.mjs up",
    ]);
    const at = (name: string) => wf.indexOf(`- name: ${name}`);
    expect(at("Install dependencies")).toBeLessThan(at("Start the database"));
    expect(at("Start the database")).toBeLessThan(at("Build (dev mode)"));
    expect(at("Build (dev mode)")).toBeLessThan(at("Run Playwright tests"));
  });

  it("shows the services' last lines after a failure, and after the time limit, which counts as cancelled", () => {
    const step = stepBlock("Show the services' last log lines");
    expect(step).toContain("\n        if: failure() || cancelled()\n");
    expect(step).toContain("stack.mjs logs 2>&1 | node .github/ci-redact.mjs --stream");
  });
});

describe("e2e.yml's real build and Playwright scripts", () => {
  const { stepScript } = workflow("e2e.yml");
  const keys = localApiKeys("s".repeat(64)) as { anon: string; serviceRole: string };
  const LIVE = "pk_live_dummyvalue1234567890";
  const envFile = (apiUrl: string) => `${envExports({ apiUrl, keys })}\n`;

  /** A checkout with the scripts the steps call and the file the database's start writes. */
  const checkout = (envSh: string | null) => {
    const root = spacedCheckout({
      ".env.production": `SUPABASE_URL=${url(PROD)}\nVITE_PAYMENTS_CLIENT_TOKEN=${LIVE}\n`,
      ...(envSh === null ? {} : { "e2e/local-stack/.state/env.sh": envSh }),
    });
    for (const f of ["ci-redact.mjs", "ci-redact-lib.mjs"])
      copyFileSync(resolve(".github", f), join(root, ".github", f));
    // Stands in for `bun` and `bunx`: records what the build or Playwright would have received.
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const name of ["bun", "bunx"])
      writeFileSync(
        join(bin, name),
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const privileged = Object.keys(process.env).filter((n) => /SERVICE|SECRET/.test(n));
writeFileSync("probe.json", JSON.stringify({
  args: process.argv.slice(2),
  url: process.env.SUPABASE_URL,
  browserUrl: process.env.VITE_SUPABASE_URL,
  privileged,
}));
console.log("server said: " + process.env.SUPABASE_SERVICE_ROLE_KEY);
process.exitCode = Number(process.env.PROBE_EXIT ?? 0);
`,
        { mode: 0o755 },
      );
    return root;
  };
  const execute = (
    step: "Build (dev mode)" | "Run Playwright tests",
    root: string,
    { script = stepScript(step), env = {} }: { script?: string; env?: Record<string, string> } = {},
  ) => {
    rmSync(join(root, "probe.json"), { force: true });
    // GitHub runs a step as `bash -e`, and one with `shell: bash` with pipefail as well.
    const flags =
      step === "Build (dev mode)" ? ["-e"] : ["--noprofile", "--norc", "-eo", "pipefail"];
    const r = spawnSync("bash", [...flags, "-c", script], {
      cwd: root,
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        E2E_BASE_URL: "http://localhost:8080",
        VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled",
        ...env,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    const probe = join(root, "probe.json");
    return {
      code: r.status,
      out: `${r.stdout}\n${r.stderr}`,
      started: existsSync(probe) ? JSON.parse(readFileSync(probe, "utf8")) : null,
    };
  };

  it("the build gets the run's own database and no privileged key", () => {
    const r = execute("Build (dev mode)", checkout(envFile(LOCAL_URL)));
    expect(r.code, r.out).toBe(0);
    expect(r.started).toEqual({
      args: ["run", "build:dev"],
      url: LOCAL_URL,
      browserUrl: LOCAL_URL,
      privileged: [],
    });
  });

  it("the build does not start while the service role key is still there", () => {
    const script = stepScript("Build (dev mode)");
    const without = script
      .split("\n")
      .filter((l) => l !== "unset SUPABASE_SERVICE_ROLE_KEY")
      .join("\n");
    expect(without).not.toBe(script);
    const r = execute("Build (dev mode)", checkout(envFile(LOCAL_URL)), { script: without });
    expect(r.code).toBe(1);
    expect(r.out).toContain("SUPABASE_SERVICE_ROLE_KEY must not be set in this step");
    expect(r.started).toBeNull();
  });

  it("Playwright gets the same database with its service role key, which never reaches the log", () => {
    const r = execute("Run Playwright tests", checkout(envFile(LOCAL_URL)));
    expect(r.code, r.out).toBe(0);
    expect(r.started).toEqual({
      args: ["playwright", "test", "--trace=off"],
      url: LOCAL_URL,
      browserUrl: LOCAL_URL,
      privileged: ["SUPABASE_SERVICE_ROLE_KEY"],
    });
    expect(r.out).not.toContain(keys.serviceRole);
    expect(r.out).toContain("server said: [REDACTED");
  });

  it("a failed Playwright run fails the step, through the redactor", () => {
    const r = execute("Run Playwright tests", checkout(envFile(LOCAL_URL)), {
      env: { PROBE_EXIT: "3" },
    });
    expect(r.code).toBe(3);
  });

  describe.each(["Build (dev mode)", "Run Playwright tests"] as const)(
    "%s does not start",
    (step) => {
      it("when the database's start left no environment file", () => {
        const r = execute(step, checkout(null));
        expect(r.code).not.toBe(0);
        expect(r.started).toBeNull();
      });

      it("when the file names a hosted project", () => {
        for (const ref of [SANDBOX, PROD]) {
          const r = execute(step, checkout(envFile(url(ref))));
          expect(r.code).toBe(1);
          expect(r.out).toContain("SUPABASE_URL is not a Supabase on this machine");
          expect(r.out).not.toContain(ref);
          expect(r.started).toBeNull();
        }
      });

      it("when a value is missing, so that .env.production would fill it in", () => {
        const cut = envFile(LOCAL_URL).replace(/^export SUPABASE_URL=.*\n/m, "");
        const r = execute(step, checkout(cut));
        expect(r.code).toBe(1);
        expect(r.out).toContain("SUPABASE_URL is missing");
        expect(r.started).toBeNull();
      });

      it("with a live payments token", () => {
        const r = execute(step, checkout(envFile(LOCAL_URL)), {
          env: { VITE_PAYMENTS_CLIENT_TOKEN: LIVE },
        });
        expect(r.code).toBe(1);
        expect(r.out).not.toContain(LIVE);
        expect(r.started).toBeNull();
      });
    },
  );
});

describe("the sandbox run's real Playwright script: the service-key alias (E)", () => {
  const script = workflow("e2e-sandbox.yml").stepScript("Run Playwright tests");

  const KEY = "SYNTH-OPAQUE-SERVICE-VALUE-0123456789";
  const dir = mkdtempSync(join(tmpdir(), "alias probe "));
  const probe = join(dir, "probe.txt");
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin", "bunx"),
    `#!/bin/sh
{ [ -n "\${SUPABASE_SERVICE_ROLE_KEY+x}" ] && echo svc=1 || echo svc=0
  [ -n "\${E2E_SUPABASE_SERVICE_ROLE_KEY+x}" ] && echo alias=1 || echo alias=0
  sh -c '[ -n "\${E2E_SUPABASE_SERVICE_ROLE_KEY+x}" ] && echo child_alias=1 || echo child_alias=0'
} > "$PROBE_OUT"
echo "server said: $SUPABASE_SERVICE_ROLE_KEY"
exit "\${PROBE_EXIT:-0}"
`,
    { mode: 0o755 },
  );

  const env = (over: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
    HOME: process.env.HOME ?? "",
    PROBE_OUT: probe,
    E2E_SUPABASE_URL: url(SANDBOX),
    E2E_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
    E2E_SUPABASE_PROJECT_ID: SANDBOX,
    E2E_SUPABASE_SERVICE_ROLE_KEY: KEY,
    E2E_SANDBOX_PROJECT_REF: SANDBOX,
    VITE_SUPABASE_URL: url(SANDBOX),
    VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
    VITE_SUPABASE_PROJECT_ID: SANDBOX,
    VITE_PAYMENTS_CLIENT_TOKEN: "e2e-payments-disabled",
    SUPABASE_URL: url(SANDBOX),
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_dummy_value",
    SUPABASE_PROJECT_ID: SANDBOX,
    SUPABASE_SERVICE_ROLE_KEY: KEY,
    ...over,
  });
  const runScript = (text: string, over: Record<string, string> = {}) => {
    rmSync(probe, { force: true });
    // GitHub runs `shell: bash` as: bash --noprofile --norc -eo pipefail {0}
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", text], {
      cwd: process.cwd(),
      env: env(over),
      encoding: "utf8",
      timeout: 60_000,
    });
  };
  const seen = () => readFileSync(probe, "utf8").trim().split("\n");

  it("passes the real preflight, then Playwright has the key under one name only", () => {
    expect(script).toContain("node .github/e2e-preflight.mjs --service");
    const r = runScript(script);
    expect(r.status, r.stderr).toBe(0);
    // Names only, never values: Playwright needs SUPABASE_SERVICE_ROLE_KEY; the alias is gone,
    // for the process and for its children.
    expect(seen()).toEqual(["svc=1", "alias=0", "child_alias=0"]);
  });

  it("negative control: with the unset removed the same probe detects the alias", () => {
    const without = script
      .split("\n")
      .filter((l) => !l.startsWith("unset E2E_SUPABASE_SERVICE_ROLE_KEY"))
      .join("\n");
    expect(without).not.toBe(script);
    const r = runScript(without);
    expect(r.status, r.stderr).toBe(0);
    expect(seen()).toEqual(["svc=1", "alias=1", "child_alias=1"]);
  });

  it("the unset comes after the preflight and before Playwright", () => {
    const lines = script.split("\n");
    const pre = lines.findIndex((l) => l.includes("e2e-preflight.mjs --service"));
    const unset = lines.findIndex((l) => l.startsWith("unset E2E_SUPABASE_SERVICE_ROLE_KEY"));
    const pw = lines.findIndex((l) => l.includes("playwright test"));
    expect(pre).toBeGreaterThan(-1);
    expect(unset).toBeGreaterThan(pre);
    expect(pw).toBeGreaterThan(unset);
  });

  it("a failing preflight stops the step before Playwright runs", () => {
    const r = runScript(script, { VITE_SUPABASE_URL: url(OTHER) });
    expect(r.status).not.toBe(0);
    expect(existsSync(probe)).toBe(false);
  });

  it("a live payments token stops the step before Playwright runs", () => {
    const r = runScript(script, { VITE_PAYMENTS_CLIENT_TOKEN: "pk_live_dummy1234567" });
    expect(r.status).not.toBe(0);
    expect(existsSync(probe)).toBe(false);
  });

  it("preserves Playwright's exit status through the redactor", () => {
    expect(runScript(script, { PROBE_EXIT: "3" }).status).toBe(3);
  });

  it("redacts the key from the streamed output, by exact value, without printing it", () => {
    const r = runScript(script);
    expect(`${r.stdout}${r.stderr}`).not.toContain(KEY);
    expect(r.stdout).toContain("[REDACTED:SUPABASE_SERVICE_ROLE_KEY]");
  });
});

describe("repository hardening: checkout credentials, ownership, pinning", () => {
  const workflows = readdirSync(".github/workflows").filter((f) => f.endsWith(".yml"));

  it("every checkout step drops the token after checkout", () => {
    let checkouts = 0;
    for (const f of workflows) {
      const text = readFileSync(join(".github/workflows", f), "utf8");
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!/uses:\s*actions\/checkout@/.test(line)) return;
        checkouts++;
        const next = lines.slice(i + 1, i + 8).join("\n");
        expect(next, `${f}:${i + 1}`).toMatch(/persist-credentials:\s*false/);
      });
    }
    expect(checkouts).toBeGreaterThanOrEqual(4);
  });

  it("no workflow with a checkout needs an authenticated git operation or the token", () => {
    for (const f of workflows) {
      const text = readFileSync(join(".github/workflows", f), "utf8");
      if (!/actions\/checkout@/.test(text)) continue;
      const code = text
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"))
        .join("\n");
      expect(code, f).not.toMatch(/git (push|fetch|pull|remote)|GITHUB_TOKEN|\bgh /);
    }
  });

  it("code ownership covers the files that decide what runs and what credentials it gets", () => {
    const owners = readFileSync(".github/CODEOWNERS", "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.trim().startsWith("#"))
      .map((l) => l.trim().split(/\s+/));
    const paths = owners.map(([p]) => p);
    for (const required of [
      "/.github/workflows/",
      "/.github/e2e-preflight.mjs",
      "/.github/e2e-preflight-lib.mjs",
      "/.github/ci-redact.mjs",
      "/.github/ci-redact-lib.mjs",
      "/playwright.config.ts",
      "/e2e/global-setup.ts",
      "/e2e/helpers/server-fn-warmup.ts",
      "/e2e/helpers/superadmin-fixture.ts",
      "/e2e/local-stack/",
      "/e2e/safety/",
      "/vite.config.ts",
      "/.env.production",
      "/package.json",
      "/bun.lock",
      "/.github/CODEOWNERS",
    ]) {
      expect(paths, required).toContain(required);
    }
    // One owner, the one the file itself documents, never a placeholder.
    for (const [, ...who] of owners) expect(who).toEqual(["@ballacitysports-star"]);
  });

  it("every action is pinned to a tag, and none is referenced by branch", () => {
    for (const f of workflows) {
      const text = readFileSync(join(".github/workflows", f), "utf8");
      for (const m of text.matchAll(/uses:\s*([^\s@]+)@(\S+)/g)) {
        expect(m[2], `${f}: ${m[1]}`).toMatch(/^v?\d/);
      }
    }
  });
});

describe("the script itself", () => {
  const files = [".github/e2e-preflight.mjs", ".github/e2e-preflight-lib.mjs"].map((f) =>
    readFileSync(f, "utf8"),
  );
  const source = files.join("\n");

  it("imports nothing that can reach a network or run code", () => {
    const imports = [...source.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./e2e-preflight-lib.mjs", "node:fs", "node:url"]);
    expect(source).not.toMatch(
      /\bfetch\(|XMLHttpRequest|child_process|node:(net|http|https|dns|tls)/,
    );
  });

  it("has no entrypoint detection to get wrong", () => {
    expect(source).not.toMatch(/import\.meta\.url\s*===|process\.argv\[1\]/);
  });

  it("never logs a variable's value", () => {
    const logs = [...source.matchAll(/(?:console\.(?:log|error)|io\.(?:out|err))\(([^;]*)\)/g)].map(
      (m) => m[1],
    );
    for (const l of logs) expect(l).not.toMatch(/env[.[]/);
  });
});
