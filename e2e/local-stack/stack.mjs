#!/usr/bin/env node
// Local Supabase backend for the Playwright E2E suite, in Docker on this machine.
//
//   node e2e/local-stack/stack.mjs up      start fresh: db, auth, (realtime), migrations, rest, gateway
//   node e2e/local-stack/stack.mjs down    stop everything and delete the database
//   node e2e/local-stack/stack.mjs env     print the `export` lines for the running stack
//   node e2e/local-stack/stack.mjs gateway restart only the gateway (keeps the database), e.g.
//                                          to change E2E_LOCAL_AUTH_LATENCY_MS
//   node e2e/local-stack/stack.mjs pull    download every image `up` uses; fails if one is missing
//   node e2e/local-stack/stack.mjs logs    print the last lines each service wrote
//
// `up` always starts from an empty database: it removes any previous stack, generates a new
// JWT secret and database password, mints anon and service_role keys from that secret, and
// writes them to e2e/local-stack/.state/ (git-ignored, mode 600). Nothing is reused between
// runs and nothing it generates is a credential for anything but this throwaway stack.
//
// The schema is built the way the CI replay builds it (scripts/db-test.mjs): every migration in
// supabase/migrations and drizzle/migrations, in scripts/migration-order.mjs order, with known
// twins skipped (scripts/migration-twins.mjs). Unlike db-test it does not load the platform stub
// (supabase/tests/support/supabase-stub.sql): the supabase/postgres image and GoTrue provide the
// real auth and storage schemas and roles.
//
// See README.md in this folder.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrationOrder } from "../../scripts/migration-order.mjs";
import { dedupeMigrations } from "../../scripts/migration-twins.mjs";
import {
  composeImages,
  envExports,
  generateSecrets,
  localApiKeys,
  parseAuthLatency,
  retry,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const stateDir = join(here, ".state");
const composeFile = join(here, "docker-compose.yml");
const composeEnv = join(stateDir, "compose.env");

// Below 32768 on purpose. Linux gives outgoing connections a port from there up and keeps it taken
// for a minute after they close. The migrations alone make over 400 connections, so a service on
// such a port would now and then not start: "address already in use".
const PORTS = { api: 24321, db: 24322, auth: 24331, rest: 24332, realtime: 24333, storage: 24334 };
const API_URL = `http://127.0.0.1:${PORTS.api}`;
const SITE_URL = "http://localhost:8080";
const IMAGES = {
  realtime: "supabase/realtime:v2.51.11",
  storage: "supabase/storage-api:v1.28.0",
};
const REALTIME_RUNTIME = "/app/releases/2.51.11/runtime.exs";

const log = (msg) => console.log(`[local-stack] ${msg}`);
function die(msg, detail) {
  console.error(`[local-stack] ${msg}`);
  if (detail) console.error(String(detail).trim().split("\n").slice(-15).join("\n"));
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}

function compose(args, { profiles = [] } = {}) {
  const envFile = existsSync(composeEnv) ? ["--env-file", composeEnv] : [];
  const profileArgs = profiles.flatMap((p) => ["--profile", p]);
  return run("docker", ["compose", "-f", composeFile, ...envFile, ...profileArgs, ...args]);
}

function imagePresent(image) {
  return run("docker", ["image", "inspect", image]).status === 0;
}

/** psql against the stack's database, as `postgres`, with nothing inherited but PATH/HOME. */
function psql(password, args, input) {
  return run("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", ...args], {
    input,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      PGHOST: "127.0.0.1",
      PGPORT: String(PORTS.db),
      PGUSER: "postgres",
      PGDATABASE: "postgres",
      PGPASSWORD: password,
      PGCONNECT_TIMEOUT: "5",
    },
  });
}

async function waitFor(what, check, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < until) {
    try {
      const r = await check();
      if (r === true) return;
      last = r || last;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await sleep(1000);
  }
  die(`Timed out waiting for ${what}.`, last);
}

async function httpOk(url, init) {
  const res = await fetch(url, init);
  return res.ok ? true : `${url} -> ${res.status}`;
}

function requireDocker() {
  if (run("docker", ["info"]).status !== 0)
    die("Docker is not reachable. Start dockerd and retry.");
}

/** A download that stalls is stopped after this long, so it gets its next try. */
const PULL_LIMIT_MIN = 5;

/** Resolves to null, or to why the image could not be downloaded. */
function pullImage(image) {
  return new Promise((done) => {
    const child = spawn("docker", ["pull", "--quiet", image], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: PULL_LIMIT_MIN * 60_000,
      killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (e) => done(`${image}: ${e.message}`));
    child.on("close", (code, signal) => {
      if (code === 0) return done(null);
      const why = signal ? `not there after ${PULL_LIMIT_MIN} minutes` : stderr.trim();
      done(`${image}: ${why || `docker pull exited ${code}`}`);
    });
  });
}

/**
 * Downloads every image the compose file names, the ones `up` can do without included, and fails
 * unless all of them are there. CI runs it first, so a run never goes on without Realtime. Each
 * image gets three tries: a registry can fail for a moment.
 */
async function pull() {
  requireDocker();
  const images = composeImages(readFileSync(composeFile, "utf8"));
  if (images.length === 0) die("docker-compose.yml names no image.");
  log(`Downloading ${images.length} images.`);
  const started = Date.now();
  const reasons = await Promise.all(
    images.map((image) => retry(() => pullImage(image), { tries: 3, pause: () => sleep(10_000) })),
  );
  const failed = reasons.filter((why) => why !== null);
  if (failed.length > 0) die("Could not download every image.", failed.join("\n"));
  log(`Downloaded ${images.length} images in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
}

/** The last lines each service and the gateway wrote, for a run nobody can look at afterwards. */
function logs() {
  const print = (name, text) => {
    const lines = text.trimEnd().split("\n").slice(-40).join("\n");
    console.log(`=== ${name}\n${lines || "(nothing)"}\n`);
  };
  const profiles = ["realtime", "storage"];
  for (const service of ["db", "auth", "rest", ...profiles]) {
    const r = compose(["logs", "--no-color", "--no-log-prefix", "--tail", "40", service], {
      profiles,
    });
    print(service, `${r.stdout ?? ""}${r.stderr ?? ""}`);
  }
  const gatewayLog = join(stateDir, "gateway.log");
  print("gateway", existsSync(gatewayLog) ? readFileSync(gatewayLog, "utf8") : "");
}

function readState() {
  try {
    return JSON.parse(readFileSync(join(stateDir, "stack.json"), "utf8"));
  } catch {
    return null;
  }
}

function stopGateway() {
  const state = readState();
  if (!state?.gatewayPid) return;
  try {
    process.kill(state.gatewayPid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

function down() {
  stopGateway();
  if (existsSync(composeEnv)) {
    const r = compose(["down", "-v", "--remove-orphans"], { profiles: ["realtime", "storage"] });
    if (r.status !== 0) die("docker compose down failed.", r.stderr);
  } else {
    // No env file means no stack started by this script; remove by project name in case.
    run("docker", ["compose", "-p", "ballacity-e2e-local", "down", "-v", "--remove-orphans"]);
  }
  rmSync(stateDir, { recursive: true, force: true });
  log("Stopped and removed.");
}

function applyMigrations(password) {
  let order;
  try {
    order = dedupeMigrations(migrationOrder(root));
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
  if (order.skipped.length > 0)
    log(`Skipping ${order.skipped.length} known identical twin migrations (applied once).`);
  const started = Date.now();
  for (const m of order.replay) {
    const r = psql(password, ["-1"], readFileSync(m.path, "utf8"));
    if (r.status !== 0) die(`Migration failed to apply: ${m.name}`, r.stderr);
  }
  log(
    `Applied ${order.replay.length} migrations in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );
}

/**
 * Starts gateway.mjs detached, records its pid in stack.json and waits until it answers. The
 * auth latency switch (E2E_LOCAL_AUTH_LATENCY_MS) is passed through from this environment.
 */
async function startGatewayProcess(config, services) {
  const latency = process.env.E2E_LOCAL_AUTH_LATENCY_MS ?? "";
  let parsed;
  try {
    parsed = parseAuthLatency(latency);
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
  const logFd = openSync(join(stateDir, "gateway.log"), "a");
  const gateway = spawn(process.execPath, [join(here, "gateway.mjs")], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      PATH: process.env.PATH ?? "",
      LOCAL_GATEWAY_CONFIG: JSON.stringify(config),
      ...(parsed ? { E2E_LOCAL_AUTH_LATENCY_MS: latency } : {}),
    },
  });
  gateway.unref();
  writeFileSync(
    join(stateDir, "stack.json"),
    JSON.stringify({ gatewayPid: gateway.pid, apiUrl: API_URL, ...services }, null, 2),
    { mode: 0o600 },
  );
  await waitFor("the gateway", () =>
    httpOk(`${API_URL}/auth/v1/health`, { headers: { apikey: config.apiKeys[0] } }),
  );
  log(
    parsed
      ? `Gateway delays GET /auth/v1/user and token refresh by ${parsed.minMs}-${parsed.maxMs} ms.`
      : "Gateway adds no auth latency.",
  );
}

/** Restarts only the gateway, with the saved config. The database and services are untouched. */
async function restartGateway() {
  const state = readState();
  let config;
  try {
    config = JSON.parse(readFileSync(join(stateDir, "gateway.json"), "utf8"));
  } catch {
    die("No saved gateway config (.state/gateway.json). Run `up` first.");
  }
  stopGateway();
  // Wait for the old process to release the port.
  await waitFor("the old gateway to stop", async () => {
    try {
      await fetch(`${API_URL}/auth/v1/health`, { signal: AbortSignal.timeout(500) });
      return "still answering";
    } catch {
      return true;
    }
  });
  await startGatewayProcess(config, {
    withRealtime: state?.withRealtime ?? false,
    withStorage: state?.withStorage ?? false,
  });
}

async function up() {
  requireDocker();
  if (run("psql", ["--version"]).status !== 0) die("psql is not on the PATH.");

  if (existsSync(stateDir) || compose(["ps", "-q"]).stdout?.trim()) {
    log("Removing the previous stack.");
    down();
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const secrets = generateSecrets();
  const keys = localApiKeys(secrets.jwtSecret);
  const withRealtime = imagePresent(IMAGES.realtime);
  const withStorage = imagePresent(IMAGES.storage);

  writeFileSync(
    composeEnv,
    [
      `LOCAL_DB_PASSWORD=${secrets.dbPassword}`,
      `LOCAL_JWT_SECRET=${secrets.jwtSecret}`,
      `LOCAL_REALTIME_ENC_KEY=${secrets.realtimeEncKey}`,
      `LOCAL_REALTIME_SECRET_KEY_BASE=${secrets.realtimeSecretKeyBase}`,
      `LOCAL_API_URL=${API_URL}`,
      `LOCAL_SITE_URL=${SITE_URL}`,
      `LOCAL_DB_PORT=${PORTS.db}`,
      `LOCAL_AUTH_PORT=${PORTS.auth}`,
      `LOCAL_REST_PORT=${PORTS.rest}`,
      `LOCAL_REALTIME_PORT=${PORTS.realtime}`,
      `LOCAL_STORAGE_PORT=${PORTS.storage}`,
      `LOCAL_ANON_KEY=${keys.anon}`,
      `LOCAL_SERVICE_ROLE_KEY=${keys.serviceRole}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(composeEnv, 0o600);

  log("Starting Postgres (supabase/postgres).");
  let r = compose(["up", "-d", "--wait", "db"]);
  if (r.status !== 0) die("Postgres did not start.", r.stderr);
  await waitFor("Postgres to accept connections", () => {
    const p = psql(secrets.dbPassword, ["-At", "-c", "select 1"]);
    return p.status === 0 ? true : p.stderr;
  });

  log("Starting Auth (GoTrue); it migrates the auth schema.");
  r = compose(["up", "-d", "auth"]);
  if (r.status !== 0) die("Auth did not start.", r.stderr);
  await waitFor("Auth", () => httpOk(`http://127.0.0.1:${PORTS.auth}/health`));

  if (withRealtime) {
    // Realtime's HTTP listener is hard-coded to IPv6, which fails ("eafnosupport") on a kernel
    // without IPv6. Mount a copy of its runtime config that listens on IPv4 instead.
    const exs = run("docker", [
      "run",
      "--rm",
      "--entrypoint",
      "cat",
      IMAGES.realtime,
      REALTIME_RUNTIME,
    ]);
    if (exs.status !== 0 || !exs.stdout.includes("socket_opts: [:inet6]"))
      die("Could not read Realtime's runtime config to switch it to IPv4.", exs.stderr);
    writeFileSync(
      join(stateDir, "realtime-runtime.exs"),
      exs.stdout.replace("socket_opts: [:inet6]", "socket_opts: [:inet]"),
    );
    log("Starting Realtime; it creates realtime.messages, which the migrations add policies to.");
    r = compose(["up", "-d", "realtime"], { profiles: ["realtime"] });
    if (r.status !== 0) die("Realtime did not start.", r.stderr);
    await waitFor(
      "Realtime to create realtime.messages",
      async () => {
        // A tenant health check makes Realtime connect to the tenant and run its migrations.
        await fetch(`http://127.0.0.1:${PORTS.realtime}/api/tenants/realtime-dev/health`, {
          headers: { authorization: `Bearer ${keys.serviceRole}` },
        }).catch(() => null);
        const p = psql(secrets.dbPassword, [
          "-At",
          "-c",
          "select to_regclass('realtime.messages') is not null",
        ]);
        return p.stdout.trim() === "t" ? true : "realtime.messages not there yet";
      },
      180_000,
    );
  } else {
    log(
      `Realtime image ${IMAGES.realtime} is not available: realtime specs will fail. ` +
        "Creating a stand-in realtime.messages so the migrations' policies apply.",
    );
    r = psql(
      secrets.dbPassword,
      [],
      `CREATE TABLE IF NOT EXISTS realtime.messages (id bigserial PRIMARY KEY, topic text, extension text,
         payload jsonb, event text, private boolean, inserted_at timestamptz DEFAULT now(),
         updated_at timestamptz DEFAULT now());`,
    );
    if (r.status !== 0) die("Could not create realtime.messages.", r.stderr);
  }

  if (withStorage) {
    log("Starting Storage; it migrates the storage schema the migrations create buckets in.");
    r = compose(["up", "-d", "storage"], { profiles: ["storage"] });
    if (r.status !== 0) die("Storage did not start.", r.stderr);
    await waitFor("Storage", () => httpOk(`http://127.0.0.1:${PORTS.storage}/status`));
  } else {
    die(
      `Storage image ${IMAGES.storage} is not available. The migrations create storage buckets ` +
        "with columns only its own migrations add, so the schema cannot be built without it. " +
        `Pull it (docker pull ${IMAGES.storage}) and retry.`,
    );
  }

  log("Applying the repository's migrations (CI replay order).");
  applyMigrations(secrets.dbPassword);

  log("Starting the REST API (PostgREST).");
  r = compose(["up", "-d", "rest"]);
  if (r.status !== 0) die("PostgREST did not start.", r.stderr);
  await waitFor("PostgREST", () =>
    httpOk(`http://127.0.0.1:${PORTS.rest}/`, {
      headers: { authorization: `Bearer ${keys.anon}` },
    }),
  );

  log(`Starting the API gateway on ${API_URL}.`);
  const upstreams = {
    auth: `http://127.0.0.1:${PORTS.auth}`,
    rest: `http://127.0.0.1:${PORTS.rest}`,
    ...(withRealtime ? { realtime: `http://127.0.0.1:${PORTS.realtime}` } : {}),
    ...(withStorage ? { storage: `http://127.0.0.1:${PORTS.storage}` } : {}),
  };
  const gatewayConfig = {
    port: PORTS.api,
    upstreams,
    apiKeys: [keys.anon, keys.serviceRole],
  };
  writeFileSync(join(stateDir, "gateway.json"), JSON.stringify(gatewayConfig), { mode: 0o600 });
  await startGatewayProcess(gatewayConfig, { withRealtime, withStorage });

  const exportsText = envExports({ apiUrl: API_URL, keys, baseUrl: SITE_URL });
  writeFileSync(join(stateDir, "env.sh"), `${exportsText}\n`, { mode: 0o600 });
  log(
    `Ready. Services: postgres, auth, rest${withRealtime ? ", realtime" : ""}${withStorage ? ", storage" : ""}.`,
  );
  log(`Load the environment with:  source ${join("e2e/local-stack/.state/env.sh")}`);
}

const cmd = process.argv[2];
if (cmd === "up") await up();
else if (cmd === "down") down();
else if (cmd === "gateway") await restartGateway();
else if (cmd === "pull") await pull();
else if (cmd === "logs") logs();
else if (cmd === "env") {
  const f = join(stateDir, "env.sh");
  if (!existsSync(f)) die("The stack is not running (no .state/env.sh). Run `up` first.");
  process.stdout.write(readFileSync(f, "utf8"));
} else {
  console.error("usage: node e2e/local-stack/stack.mjs up|down|env|gateway|pull|logs");
  process.exit(2);
}
