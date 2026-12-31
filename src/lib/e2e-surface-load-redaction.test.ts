import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CTA_TEXTS,
  DIALOG_TEXTS,
  FEED_MINE_FILTERS,
  FEED_MONEY_FILTERS,
  FEED_SPORTS,
  PAGE_TEXT_MAX,
  REDACTED,
  TOKEN_ROUTES,
  cleanText,
  describeRequest,
  feedFilterFacts,
  formatGamePage,
  formatSurfaceState,
  readsLikeName,
  readyErrorMeansNotReady,
  requestLabel,
  safePath,
  safeSegment,
  type GamePageState,
} from "../../e2e/helpers/surface-load-core";

/**
 * Tests of what the first-load helper of the cross-device realtime specs
 * (e2e/helpers/surface-load-core.ts) may print: request labels and paths that never carry a query,
 * fragment, token, UUID, user info or the backend's host; the rule that tells a token from a name;
 * the saved feed filters and the game page's texts, printed only from fixed lists; and which
 * failures of a ready check only mean "not ready yet". e2e-surface-load.test.ts tests the rest. No
 * browser, no network, no Supabase project.
 */

const APP = "http://localhost:8080";
const REF = "abcdefghijklmnopqrst";
const BACKEND = `https://${REF}.supabase.co`;
const ORIGINS = { app: APP, backend: BACKEND };
const UUID = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzZjJiOGMxZSIsInJvbGUiOiJhdXRoZW50aWNhdGVkIn0.c2lnbmF0dXJl";
/** A family invite token as src/lib/family-invites.functions.ts makes them (24 bytes, base64url). */
const INVITE = "MqUZtEudlcbUQ9FFXPnmpsVV-16sz_zq";
/** A family share token as src/lib/family-share.ts makes them (32 bytes, base64url). */
const SHARE = "Zk3_q9XwPLm0vRt-7YbNc2HsJd8aGfUeKo1iWl5xTzA";
/** A handover or consent token as src/lib/managed-handover.server.ts makes them (32 bytes, hex). */
const HEX64 = "a1".repeat(32);

/** Deterministic random bytes (mulberry32), so the token checks below are the same on every run. */
function seededBytes(seed: number): (n: number) => Buffer {
  let a = seed >>> 0;
  return (n) => {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      out[i] = (t ^ (t >>> 14)) & 0xff;
    }
    return out;
  };
}

/** A `vite dev` server-function id: base64url JSON naming the module and export. */
const devId = (name: string) =>
  Buffer.from(
    JSON.stringify({
      file: "/src/lib/age.functions.ts?tss-serverfn-split",
      export: `${name}_createServerFn_handler`,
    }),
  ).toString("base64url");

describe("requestLabel", () => {
  const label = (url: string, type = "fetch") => requestLabel(url, type, ORIGINS);

  it("names a dev module by its path, without the query", () => {
    expect(label(`${APP}/src/routes/_tabs.feed.tsx?tsr-split=component&t=1`, "script")).toBe(
      "module /src/routes/_tabs.feed.tsx",
    );
    expect(label(`${APP}/src/routes/games.$gameId.index.tsx?t=2`, "script")).toBe(
      "module /src/routes/games.$gameId.index.tsx",
    );
  });

  it("names a pre-bundled dependency by its file", () => {
    expect(label(`${APP}/node_modules/.vite/deps/react-dom_client.js?v=ab`, "script")).toBe(
      "dep react-dom_client.js",
    );
  });

  it("keeps no home-directory prefix of an /@fs/ path", () => {
    const l = label(
      `${APP}/@fs/home/runner/work/ballacity/ballacity/node_modules/seroval/dist/esm/index.mjs?v=1`,
      "script",
    );
    expect(l).toBe("fs index.mjs");
    expect(l).not.toMatch(/home|runner|work/);
  });

  it("names a document by its path only", () => {
    expect(label(`${APP}/feed?q=Friday`, "document")).toBe("document /feed");
    expect(label(`${APP}/auth/callback#access_token=${JWT}`, "document")).toBe(
      "document /auth/callback",
    );
  });

  it("names a server function by the export its dev id decodes to", () => {
    expect(label(`${APP}/_serverFn/${devId("getMyAgeStatus")}?payload=%7B%22a%22%3A1%7D`)).toBe(
      "server fn getMyAgeStatus",
    );
    expect(label(`${APP}/_serverFn/${encodeURIComponent(devId("getOnboardingStatus"))}`)).toBe(
      "server fn getOnboardingStatus",
    );
  });

  it("names a server function it cannot decode as unknown", () => {
    expect(label(`${APP}/_serverFn/not-a-dev-id?payload=1`)).toBe("server fn (unknown)");
    expect(label(`${APP}/_serverFn/%E0%A4%A`)).toBe("server fn (unknown)");
  });

  it("names backend reads by table, function, auth step, bucket and edge function", () => {
    expect(label(`${BACKEND}/rest/v1/hosted_games?select=*&hidden_at=is.null`)).toBe(
      "rest hosted_games",
    );
    expect(label(`${BACKEND}/rest/v1/rpc/x`)).toBe("rpc x");
    expect(label(`${BACKEND}/auth/v1/token?grant_type=refresh_token`)).toBe("auth token");
    expect(label(`${BACKEND}/auth/v1/user`)).toBe("auth user");
    expect(label(`${BACKEND}/storage/v1/object/sign/avatars/${UUID}/a.png?token=${JWT}`)).toBe(
      "storage avatars",
    );
    expect(label(`${BACKEND}/storage/v1/object/public/reels/x.mp4`)).toBe("storage reels");
    expect(label(`${BACKEND}/functions/v1/send-push`)).toBe("function send-push");
    expect(label(`${BACKEND}/realtime/v1/websocket?apikey=k&vsn=1.0.0`, "websocket")).toBe(
      "realtime socket",
    );
  });

  it("recognises a local backend by its host, and any Supabase project by its domain", () => {
    const local = { app: APP, backend: "http://127.0.0.1:54321" };
    expect(requestLabel("http://127.0.0.1:54321/rest/v1/profiles?id=eq.1", "fetch", local)).toBe(
      "rest profiles",
    );
    expect(requestLabel(`${BACKEND}/rest/v1/profiles`, "fetch", { app: APP })).toBe(
      "rest profiles",
    );
    expect(label("https://otherproject12345.supabase.co/rest/v1/x")).toBe("rest x");
  });

  it("names a third party by its host's last two labels", () => {
    expect(label("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js?v=1", "script")).toBe(
      "onesignal.com",
    );
    expect(label("https://user:pass@api.example.com/x?apikey=1")).toBe("example.com");
    expect(label("https://fonts.gstatic.com/s/sora/v12/x.woff2", "font")).toBe("gstatic.com");
    expect(label("https://fonts.googleapis.com/css2?family=Sora", "stylesheet")).toBe(
      "googleapis.com",
    );
    expect(label("https://maps.googleapis.com/maps/api/js?key=k", "script")).toBe("googleapis.com");
    expect(label("https://js.stripe.com/v3", "script")).toBe("stripe.com");
    expect(label("https://example.com./x")).toBe("example.com");
    expect(label("http://localhost:3000/x")).toBe("localhost");
    // A subdomain is never printed, so neither is a token as one.
    expect(label(`https://${REF}.example.com/x`)).toBe("example.com");
    expect(label(`https://${UUID}.cdn.example.net/x`)).toBe("example.net");
  });

  it("puts (…) in place of a third-party host whose last two labels are not safe", () => {
    // A host name is lowercased, so a label of 16 or more characters is not printed, even one
    // that reads like a name (cloudflareinsights has 18).
    expect(label("https://static.cloudflareinsights.com/beacon.min.js", "script")).toBe(REDACTED);
    expect(label(`https://cdn.${REF.slice(0, 16)}.net/x`)).toBe(REDACTED);
    expect(label(`https://cdn.${REF.slice(0, 15)}.net/x`)).toBe(`${REF.slice(0, 15)}.net`);
    expect(label(`https://${REF}.com/x`)).toBe(REDACTED);
    expect(label("https://cdn.example.abcdefghijklmnop/x")).toBe(REDACTED);
    // Each of the two must pass safeSegment.
    expect(label("https://cdn.apikey.dev/x")).toBe(REDACTED);
    // An IP address, or a host name with a character no label has.
    expect(label("http://10.1.2.3:9000/x")).toBe(REDACTED);
    expect(label("http://[::1]:9000/x")).toBe(REDACTED);
    expect(label("https://a_b.example.com/x")).toBe(REDACTED);
  });

  it("checks that the last label starts with a letter, not the one before it", () => {
    // The rule that keeps an IP address out: only the last label must start with a letter.
    expect(label("https://lhr25s34-in-f14.1e100.net/x")).toBe("1e100.net");
    expect(label("https://cdn.example.1com/x")).toBe(REDACTED);
    // 1password passes the letter rule but holds the word "password", so safeSegment refuses it.
    expect(label("https://cdn.1password.com/x")).toBe(REDACTED);
  });

  it("never prints a random token in a third-party host, as a subdomain or as either label", () => {
    const bytes = seededBytes(20261218);
    const tokens = () => [
      bytes(12).toString("base64url"),
      bytes(18).toString("base64url"),
      bytes(24).toString("base64url"),
      bytes(32).toString("base64url"),
      bytes(8).toString("hex"),
      bytes(16).toString("hex"),
    ];
    for (let i = 0; i < 500; i++) {
      for (const raw of tokens()) {
        // `-` in place of `_`, which the label check would refuse anyway.
        const token = raw.replace(/_/g, "-").toLowerCase();
        expect(label(`https://${token}.cdn.example.net/a`), token).toBe("example.net");
        expect(label(`https://cdn.${token}.net/a`), token).toBe(REDACTED);
        expect(label(`https://${token}.com/a`), token).toBe(REDACTED);
      }
    }
  });

  it("names the dev server's own socket without its token", () => {
    expect(label("ws://localhost:8080/?token=abc123", "websocket")).toBe("dev server socket");
  });

  it("puts (…) in place of a segment shaped like a token", () => {
    expect(label(`${APP}/src/${JWT.slice(0, 40)}.js`, "script")).toBe(`module /src/${REDACTED}`);
    expect(label(`${BACKEND}/rest/v1/${UUID}`)).toBe(`rest ${REDACTED}`);
    expect(label(`${BACKEND}/functions/v1/apikey-rotate`)).toBe(`function ${REDACTED}`);
    expect(label(`${APP}/games/${UUID}?invite=1`, "document")).toBe(`document /games/${REDACTED}`);
    expect(label(`${APP}/_serverFn/${devId("readApikeyFor")}`)).toBe(`server fn ${REDACTED}`);
    expect(label("not a url")).toBe(REDACTED);
  });

  it("marks the boot's modules and where each request went", () => {
    expect(describeRequest(`${APP}/src/x.tsx`, "script", ORIGINS)).toEqual({
      label: "module /src/x.tsx",
      where: "dev-server",
      module: true,
    });
    expect(describeRequest(`${APP}/_serverFn/${devId("a")}`, "fetch", ORIGINS)).toMatchObject({
      where: "dev-server",
      module: false,
    });
    expect(describeRequest(`${BACKEND}/rest/v1/x`, "fetch", ORIGINS).where).toBe("backend");
    expect(describeRequest("https://cdn.example.com/a.js", "script", ORIGINS).where).toBe(
      "third-party",
    );
  });

  /** URLs as the specs' pages send them, holding every kind of secret a label must not carry. */
  const SECRET_CORPUS: [string, string][] = [
    [`${BACKEND}/rest/v1/game_participants?select=id&game_id=eq.g1&user_id=eq.${UUID}`, "fetch"],
    [`${BACKEND}/rest/v1/guardian_links?select=*&parent_user_id=eq.${UUID}`, "fetch"],
    [`${BACKEND}/auth/v1/token?grant_type=refresh_token`, "fetch"],
    [`${BACKEND}/auth/v1/user?access_token=${JWT}`, "fetch"],
    [`${BACKEND}/storage/v1/object/sign/avatars/${UUID}/a.png?token=${JWT}`, "image"],
    [`${BACKEND}/realtime/v1/websocket?apikey=sb_publishable_abc123&vsn=1.0.0`, "websocket"],
    [`${BACKEND}/rest/v1/${UUID}?apikey=x`, "fetch"],
    [`${BACKEND}/functions/v1/${JWT}`, "fetch"],
    [`https://someone@${REF}.supabase.co/rest/v1/profiles`, "fetch"],
    [
      `${APP}/_serverFn/${devId("getMyAgeStatus")}?payload=%7B%22token%22%3A%22${JWT}%22%7D`,
      "fetch",
    ],
    [`${APP}/src/x.tsx?import&t=123#frag`, "script"],
    [`${APP}/auth/callback#access_token=${JWT}&refresh_token=r`, "document"],
    [`${APP}/games/${UUID}?invite=abc&exp=1`, "document"],
    [`${APP}/@fs/home/runner/work/x/node_modules/.pnpm/@scope+pkg@1.0.0/index.js`, "script"],
    [`${APP}/node_modules/.vite/deps/chunk-ABC.js?v=${JWT}`, "script"],
    [`${APP}/${JWT}`, "fetch"],
    [`${APP}/apikey/${UUID}`, "fetch"],
    ["ws://localhost:8080/?token=abc", "websocket"],
    [`https://user:pass@evil.example.com/p?apikey=1&access_token=${JWT}`, "fetch"],
    [`https://${UUID}.example.com/x`, "fetch"],
    ["data:text/plain;base64,ZXlKaGJHY2lPaUpJVXpJMU5pSjk=", "fetch"],
    ["not a url ?apikey=1", "fetch"],
    [`${APP}/handover/${HEX64}`, "document"],
    [`${APP}/parent/consent/${HEX64}`, "document"],
    [`${APP}/family/join/${INVITE}`, "document"],
    [`${APP}/family-share/${SHARE}`, "document"],
    [`${APP}/x/${INVITE}`, "document"],
    [`${APP}/src/${INVITE}.js`, "script"],
    [`${BACKEND}/storage/v1/object/public/${INVITE}/a.png`, "image"],
    [`${APP}/x/eyJhbGciOiJIUzI1NiJ9`, "document"],
    [`${APP}/x/eyJhbGciOiJ`, "document"],
    [`${APP}/feed/%7Btoken%7D`, "document"],
  ];

  it("never carries a query, fragment, token, UUID, user info or the backend's host", () => {
    for (const [url, type] of SECRET_CORPUS) {
      const l = requestLabel(url, type, ORIGINS);
      expect(l, url).not.toMatch(/[=?@#%]/);
      expect(l, url).not.toContain("eyJ");
      expect(l, url).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(l, url).not.toMatch(/apikey|access_token|refresh_token/i);
      for (const token of [INVITE, SHARE, HEX64]) expect(l, url).not.toContain(token);
      expect(l, url).not.toContain(REF);
      expect(l, url).not.toContain("supabase");
      expect(l, url).not.toMatch(/home|runner/);
      expect(l.length, url).toBeLessThanOrEqual(160);
    }
  });

  it("puts (…) in place of a link token, a short JWT piece and a percent-encoded segment", () => {
    expect(label(`${APP}/handover/${HEX64}`, "document")).toBe(`document /handover/${REDACTED}`);
    expect(label(`${APP}/family/join/${INVITE}`, "document")).toBe(
      `document /family/join/${REDACTED}`,
    );
    expect(label(`${APP}/x/${INVITE}`, "document")).toBe(`document /x/${REDACTED}`);
    expect(label(`${APP}/src/${INVITE}.js`, "script")).toBe(`module /src/${REDACTED}`);
    expect(label(`${BACKEND}/storage/v1/object/public/${INVITE}/a.png`, "image")).toBe(
      `storage ${REDACTED}`,
    );
    expect(label(`${APP}/x/eyJhbGciOiJIUzI1NiJ9`, "document")).toBe(`document /x/${REDACTED}`);
    expect(label(`${APP}/x/eyJhbGciOiJ`, "document")).toBe(`document /x/${REDACTED}`);
    expect(label(`${APP}/feed/%7Btoken%7D`, "document")).toBe(`document /feed/${REDACTED}`);
  });
});

describe("token shapes", () => {
  it("a run of 16 or more that reads like a name is kept", () => {
    for (const name of [
      "game_participants",
      "guardian_links",
      "getOnboardingStatus",
      "getMyAgeStatus",
      "use-feed-prefs-sync",
      "react-dom_client",
      "e2e-surface-load",
      "hosted-games-v2",
      "Responsibilities",
    ])
      expect(readsLikeName(name), name).toBe(true);
    expect(safeSegment("react-dom_client.js")).toBe("react-dom_client.js");
    expect(safeSegment("games.$gameId.index.tsx")).toBe("games.$gameId.index.tsx");
    expect(safePath("/games/g1")).toBe("/games/g1");
  });

  it("a run with more than two digits, one capital in four, or a word that is not a word is not", () => {
    expect(readsLikeName("games_v1_v2_v3_v4")).toBe(false);
    expect(readsLikeName("abc1def_ghijklmn12")).toBe(false);
    expect(readsLikeName("AbCdEfGhIjKlMnOp")).toBe(false);
    expect(readsLikeName("abCdeFghIjkLmnOp")).toBe(false);
    expect(readsLikeName("abcdefgHIJklmnopqrstuvw")).toBe(false);
    expect(readsLikeName(INVITE)).toBe(false);
    expect(readsLikeName(SHARE)).toBe(false);
    expect(readsLikeName(HEX64)).toBe(false);
    expect(safeSegment("a1b2c3d4e5f6a7b8")).toBe(REDACTED);
    expect(safeSegment("password-reset-flow")).toBe(REDACTED);
  });

  it("20 or more letters in a row without a camelCase hump is a token, however it is cased", () => {
    expect(readsLikeName(REF)).toBe(false);
    expect(readsLikeName("Qwertyuiopasdfghjklzx")).toBe(false);
    expect(readsLikeName(`x-${REF}`)).toBe(false);
    expect(readsLikeName("getMyOrganizationMembership")).toBe(true);
    expect(safeSegment(REF)).toBe(REDACTED);
    expect(safePath(`/x/${REF}`)).toBe(`/x/${REDACTED}`);
    expect(cleanText(`code ${REF}.`)).toBe(`code ${REDACTED}.`);
  });

  it("a camelCase hump elsewhere in the run does not let 20 letters in a row through", () => {
    // Each word between the humps is checked: `<20 letters>User`, `get<20 letters>`.
    const capitalized = `${REF[0]!.toUpperCase()}${REF.slice(1)}`;
    for (const run of [`${REF}User`, `get${capitalized}`, `user${capitalized}Id`]) {
      expect(readsLikeName(run), run).toBe(false);
      expect(safeSegment(run), run).toBe(REDACTED);
      expect(safePath(`/x/${run}`), run).toBe(`/x/${REDACTED}`);
      expect(cleanText(`code ${run}.`), run).toBe(`code ${REDACTED}.`);
    }
    // A word of 19 letters between humps still reads like a name.
    expect(readsLikeName(`${REF.slice(1)}User`)).toBe(true);
    expect(readsLikeName(`get${REF[1]!.toUpperCase()}${REF.slice(2)}`)).toBe(true);
  });

  it("redacts a seeded sample of tokens of 18 bytes or more, broken up by - and _ or not", () => {
    // A fixed sample: random tokens of these sizes still print at the rates readsLikeName gives.
    const bytes = seededBytes(20261217);
    for (let i = 0; i < 2_000; i++) {
      for (const token of [
        bytes(18).toString("base64url"),
        bytes(24).toString("base64url"),
        bytes(32).toString("base64url"),
        bytes(32).toString("hex"),
      ]) {
        expect(safeSegment(token), token).toBe(REDACTED);
        expect(safePath(`/x/${token}/y`), token).toBe(`/x/${REDACTED}/y`);
        expect(cleanText(`code ${token}.`, 400), token).toBe(`code ${REDACTED}.`);
      }
    }
  });

  it("redacts a UUID even when its groups read like words", () => {
    // A v4 UUID always has a group that starts with a digit, so the run check catches it too;
    // this one is caught by the UUID check alone.
    const wordy = "abcdefab-cdef-abcd-efab-cdefabcdefab";
    expect(safeSegment(wordy)).toBe(REDACTED);
    expect(cleanText(`user ${wordy}`)).toBe(`user ${REDACTED}`);
  });

  it("a long path shows its last five segments, each made safe", () => {
    expect(safePath(`/a/b/c/d/e/f/${INVITE}`)).toBe(`/…/c/d/e/f/${REDACTED}`);
    expect(safePath("/family/join/plainword/a/b/c/d")).toBe(`/…/${REDACTED}/a/b/c/d`);
  });

  it("never prints the token of one of the app's token routes, whatever its shape", () => {
    expect(safePath("/family/join/plainword")).toBe(`/family/join/${REDACTED}`);
    expect(safePath("/family-share/plainword")).toBe(`/family-share/${REDACTED}`);
    expect(safePath("/handover/plainword?x=1")).toBe(`/handover/${REDACTED}`);
    expect(safePath("/parent/consent/plainword")).toBe(`/parent/consent/${REDACTED}`);
    expect(safePath("/parent/consent")).toBe("/parent/consent");
    expect(safePath("/parent/plainword")).toBe("/parent/plainword");
  });

  it("TOKEN_ROUTES covers every $token route in src/routes", () => {
    const files = readdirSync("src/routes").filter((f) => /\$\w*(token|secret)/i.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const words = file.replace(/\.tsx?$/, "").split(".");
      const at = words.findIndex((w) => /^\$\w*(token|secret)/i.test(w));
      const route = words
        .slice(0, at)
        .filter((w) => !w.startsWith("_"))
        .join("/");
      expect(TOKEN_ROUTES, file).toContain(route);
      expect(safePath(`/${route}/plainword`), file).toBe(`/${route}/${REDACTED}`);
    }
  });

  it("keeps every server function's name, so its label still names it", () => {
    const names = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name))
          for (const m of readFileSync(path, "utf8").matchAll(
            /export const (\w+) = createServerFn/g,
          ))
            names.add(m[1]!);
      }
    };
    walk("src");
    expect(names.size).toBeGreaterThan(100);
    const hidden = [...names].filter(
      (n) => safeSegment(n) !== n && !/secret|password|apikey|jwt|bearer/i.test(n),
    );
    expect(hidden).toEqual([]);
  });

  it("takes enough of a page's text that a token is whole when it is cleaned", () => {
    // A link and a share-token shape: cut in the page at PAGE_TEXT_MAX, cleaned and cut after that.
    const read = `https://openrun.app/${"a".repeat(44)} ${SHARE}`.slice(0, PAGE_TEXT_MAX);
    expect(cleanText(read)).toBe(`${REDACTED} ${REDACTED}`);
    // A fact prints only from its fixed list, so the same text as a fact is only "other".
    const fact = formatSurfaceState({ facts: { "mine filter": read } });
    expect(fact).toBe("showing no loader; headings []; facts: mine filter other");
    // readSurface, feedFacts and describeGamePageState take their texts with PAGE_TEXT_MAX, not a
    // cap of their own.
    const adapter = readFileSync("e2e/helpers/surface-load.ts", "utf8");
    expect(adapter.match(/\.slice\(0, max\)/g)).toHaveLength(5);
    expect(adapter.match(/max: PAGE_TEXT_MAX/g)).toHaveLength(3);
  });

  it("cleanText replaces a token, and keeps long words", () => {
    expect(cleanText(`Your link: openrun.app/family/join/${INVITE}`, 400)).toBe(
      `Your link: openrun.app/family/join/${REDACTED}`,
    );
    expect(cleanText(`code ${SHARE} or ${HEX64}`, 400)).toBe(`code ${REDACTED} or ${REDACTED}`);
    expect(cleanText("Responsibilities of a host_organization")).toBe(
      "Responsibilities of a host_organization",
    );
  });
});

describe("backend hosts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("any Supabase project's host is replaced, bare or in a path segment", () => {
    expect(cleanText(`could not reach ${REF}.supabase.co`)).toBe(`could not reach ${REDACTED}`);
    expect(cleanText(`from ${REF}.supabase.in/rest/v1/x, then`)).toBe(`from ${REDACTED} then`);
    expect(safeSegment(`${REF}.supabase.co`)).toBe(REDACTED);
    expect(safeSegment("project.supabase.co")).toBe(REDACTED);
    expect(safePath(`/x/project.supabase.in`)).toBe(`/x/${REDACTED}`);
  });

  it("the configured backend's host is replaced too", () => {
    vi.stubEnv("VITE_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_URL", "https://api.backend-host.example:8443");
    expect(cleanText("down: api.backend-host.example:8443/rest")).toBe(`down: ${REDACTED}`);
    expect(safeSegment("api.backend-host.example")).toBe(REDACTED);
    // Host names are matched whatever their case.
    expect(cleanText("down: API.BACKEND-HOST.EXAMPLE:8443/rest")).toBe(`down: ${REDACTED}`);
    expect(cleanText("down: Api.Backend-Host.Example")).toBe(`down: ${REDACTED}`);
    expect(safeSegment("API.backend-host.example")).toBe(REDACTED);
    expect(safeSegment("api.BACKEND-HOST.example")).toBe(REDACTED);
    vi.stubEnv("SUPABASE_URL", "https://API.Backend-Host.example:8443");
    expect(cleanText("down: api.backend-host.example:8443/rest")).toBe(`down: ${REDACTED}`);
    expect(safeSegment("api.backend-host.example")).toBe(REDACTED);
    // A request to its host on another port, with no port, in upper case or over ws on another
    // port is still a backend request, whose label never names the host.
    const custom = { app: APP, backend: "https://API.Backend-Host.example:8443" };
    const elsewhere: [string, string][] = [
      ["https://api.backend-host.example:9000/x", "fetch"],
      ["https://api.backend-host.example/x", "fetch"],
      ["https://API.BACKEND-HOST.EXAMPLE:9000/x", "fetch"],
      ["wss://api.backend-host.example:9443/socket", "websocket"],
    ];
    for (const [url, type] of elsewhere) {
      expect(describeRequest(url, type, custom), url).toEqual({
        label: `backend ${REDACTED}`,
        where: "backend",
        module: false,
      });
    }
    expect(requestLabel("https://api.backend-host.example/rest/v1/games", "fetch", custom)).toBe(
      "rest games",
    );
    // A third-party host that holds the backend's host, or whose last two labels are a domain
    // above it, is not printed.
    expect(requestLabel("https://api.backend-host.example.evil.net/x", "fetch", custom)).toBe(
      REDACTED,
    );
    expect(requestLabel("https://cdn.backend-host.example/x", "fetch", custom)).toBe(REDACTED);
    expect(requestLabel("https://cdn.other-host.example/x", "fetch", custom)).toBe(
      "other-host.example",
    );
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
    expect(cleanText("could not reach 127.0.0.1:54321")).toBe(`could not reach ${REDACTED}`);
    expect(safeSegment("127.0.0.1")).toBe(REDACTED);
    const local = { app: APP, backend: "http://127.0.0.1:54321" };
    expect(requestLabel("http://127.0.0.1:54322/rest/v1/games", "fetch", local)).toBe("rest games");
    expect(requestLabel("ws://127.0.0.1:54323/socket", "websocket", local)).toBe(
      `backend ${REDACTED}`,
    );
    expect(requestLabel("http://127.0.0.1/x", "fetch", local)).toBe(`backend ${REDACTED}`);
  });

  it("a backend configured with a trailing dot is matched without it", () => {
    vi.stubEnv("VITE_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_URL", "https://api.backend-host.example.:8443");
    // Its host, with or without the dot and in any case, in text, in a segment or in a path.
    for (const host of [
      "api.backend-host.example",
      "api.backend-host.example.",
      "API.Backend-Host.Example.",
    ]) {
      expect(cleanText(`down: ${host}:8443/rest`), host).toBe(`down: ${REDACTED}`);
      expect(cleanText(`could not reach ${host}`), host).toBe(`could not reach ${REDACTED}`);
      expect(safeSegment(host), host).toBe(REDACTED);
      expect(safePath(`/x/${host}/y`), host).toBe(`/x/${REDACTED}/y`);
    }
    // A request to its host, with or without the dot, on any port: a backend request when the
    // origins name the backend, and (…) when only the environment does. A third-party host whose
    // last two labels are a domain above it is not printed either.
    const urls: [string, string][] = [
      ["https://api.backend-host.example:8443/rest/v1/games", "fetch"],
      ["https://api.backend-host.example.:8443/x", "fetch"],
      ["https://api.backend-host.example/x", "fetch"],
      ["https://API.BACKEND-HOST.EXAMPLE.:9000/x", "fetch"],
      ["http://api.backend-host.example:80/x", "fetch"],
      ["wss://api.backend-host.example.:9443/socket", "websocket"],
    ];
    const above = [
      "https://cdn.backend-host.example/x",
      "https://www.backend-host.example.:8443/x",
    ];
    for (const backend of [
      "https://api.backend-host.example.:8443",
      "https://api.backend-host.example:8443",
      null,
    ]) {
      const origins = { app: APP, backend };
      for (const [url, type] of urls) {
        const info = describeRequest(url, type, origins);
        expect(info.label, `${url} ${backend}`).not.toMatch(/backend-host|api\.|example/i);
        if (backend === null) expect(info.label, url).toBe(REDACTED);
        else expect(info.where, `${url} ${backend}`).toBe("backend");
      }
      for (const url of above) expect(requestLabel(url, "fetch", origins), url).toBe(REDACTED);
    }
    expect(
      requestLabel("https://api.backend-host.example.:9000/rest/v1/games", "fetch", {
        app: APP,
        backend: "https://api.backend-host.example.:8443",
      }),
    ).toBe("rest games");
  });

  it("with no backend configured, a plain text is kept", () => {
    vi.stubEnv("VITE_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_URL", "");
    expect(cleanText("could not reach the server")).toBe("could not reach the server");
    expect(safeSegment("api.example.com")).toBe("api.example.com");
  });
});

describe("feedFilterFacts", () => {
  const title = "Jordan's Friday Night Run";

  it("prints the saved feed filters the app writes", () => {
    expect(
      feedFilterFacts({
        preferredSports: ["Soccer", "Tennis"],
        mineFilter: "hosting",
        moneyFilter: "free",
        maxDistanceMi: 10,
      }),
    ).toEqual({
      sports: ["Soccer", "Tennis"],
      "mine filter": "hosting",
      "money filter": "free",
      "max distance": 10,
    });
    expect(feedFilterFacts({})).toEqual({
      sports: "any",
      "mine filter": "all",
      "money filter": "all",
      "max distance": null,
    });
  });

  it("prints any other saved value only as other, and only counts other sports", () => {
    const facts = feedFilterFacts({
      preferredSports: ["Soccer", title, 3, "Soccer"],
      mineFilter: title,
      moneyFilter: "hosting",
      maxDistanceMi: title,
    });
    expect(facts).toEqual({
      sports: ["Soccer", "2 other"],
      "mine filter": "other",
      "money filter": "other",
      "max distance": null,
    });
    const text = formatSurfaceState({ facts });
    expect(text).toBe(
      "showing no loader; headings []; facts: sports Soccer+2 other, mine filter other, " +
        "money filter other, max distance none",
    );
    expect(text).not.toMatch(/Jordan|Friday/);
  });

  it("a text fact prints only from the fixed list, whatever gives it", () => {
    const text = formatSurfaceState({
      facts: {
        "mine filter": title,
        sports: ["Soccer", title, "jordan%40example.com"],
        "saved games": 2,
      },
    });
    expect(text).toBe(
      "showing no loader; headings []; facts: mine filter other, sports Soccer+2 other, saved games 2",
    );
    // A count of other entries prints only as feedFilterFacts writes it, with up to six digits.
    const counted = formatSurfaceState({
      facts: {
        "mine filter": `${title} other`,
        "money filter": "1234567 other",
        sports: ["Soccer", `${title} other`, "123456 other"],
      },
    });
    expect(counted).toBe(
      "showing no loader; headings []; facts: mine filter other, money filter other, " +
        "sports Soccer+123456 other+1 other",
    );
    expect(counted).not.toMatch(/Jordan|Friday|1234567/);
    // Nothing may follow the count either.
    const followed = formatSurfaceState({
      facts: { "mine filter": `12 other ${title}`, sports: ["Soccer", `12 other ${title}`] },
    });
    expect(followed).toBe(
      "showing no loader; headings []; facts: mine filter other, sports Soccer+1 other",
    );
    expect(followed).not.toMatch(/Jordan|Friday|12 other/);
  });

  it("its lists are the app's own", () => {
    const values = (file: string, type: string) => {
      const m = new RegExp(`export type ${type} =([^;]+);`).exec(readFileSync(file, "utf8"));
      expect(m, `${file} ${type}`).not.toBeNull();
      return [...m![1]!.matchAll(/"([^"]+)"/g)].map(([, v]) => v!).sort();
    };
    expect([...FEED_MINE_FILTERS].sort()).toEqual(
      values("src/lib/user-prefs-store.ts", "FeedMineFilter"),
    );
    expect([...FEED_MONEY_FILTERS].sort()).toEqual(
      values("src/lib/user-prefs-store.ts", "FeedMoneyFilter"),
    );
    expect([...FEED_SPORTS].sort()).toEqual(values("src/lib/sample-data.ts", "Sport"));
  });

  it("feedFacts prints the saved filters only through it", () => {
    const adapter = readFileSync("e2e/helpers/surface-load.ts", "utf8");
    const start = adapter.indexOf("export async function feedFacts(");
    const body = adapter.slice(start, adapter.indexOf("\n}\n", start));
    expect(body).toContain("...feedFilterFacts(shown.filters),");
    expect(body).not.toMatch(/"(mine filter|money filter|sports)"/);
  });
});

describe("formatGamePage", () => {
  const title = "Jordan's Friday Night Run";

  it("prints the CTA, dialogs, headings and statuses only from the app's fixed texts", () => {
    const text = formatGamePage({
      path: "/games/g1",
      booted: true,
      loaders: ["Loading game…"],
      statuses: ["7 spots left", `${title} starts soon`],
      headings: [title, "Roster (3/10)"],
      ctas: [
        { label: "Join Game · 7spots left", hidden: false },
        { label: "Join Game · 1 spot left", hidden: true },
        { label: `Ask ${title}`, hidden: false },
        { label: "Pay Host · $12.00", hidden: false },
      ],
      dialogs: ["Join this game?", `Cancel ${title}?`, "Before you join"],
    });
    expect(text).toBe(
      'path /games/g1; booted yes; showing "Loading game…"; status ["7 spots left","+1 other"]; ' +
        'headings ["Roster (3/10)","+1 other"]; ' +
        'CTA ["Join Game · 7 spots left","Join Game · 1 spot left (aria-hidden)","Pay Host","+1 other"]; ' +
        'dialogs ["Join this game?","Before you join","+1 other"]',
    );
    expect(text).not.toMatch(/Jordan|Friday|12\.00/);
  });

  it("keeps a count of up to six digits and prints a longer one as N", () => {
    const text = formatGamePage({
      statuses: ["1234567 spots left", "123456 spots"],
      headings: ["Roster (1234567/10)", "Roster (123456/10)"],
      ctas: [{ label: "Join Game · 1234567 spots left", hidden: false }],
    });
    expect(text).toBe(
      'showing no loader; status ["N spots left","123456 spots"]; ' +
        'headings ["Roster (N/10)","Roster (123456/10)"]; CTA ["Join Game · N spots left"]; ' +
        "dialogs []",
    );
    expect(text).not.toContain("1234567");
  });

  it("drops fields it does not know, such as the page's text", () => {
    const state = {
      path: "/games/g1",
      heading: title,
      body: `${title} at the park, hosted by Jordan`,
    } as unknown as GamePageState;
    expect(formatGamePage(state)).toBe(
      "path /games/g1; showing no loader; headings []; CTA []; dialogs []",
    );
  });

  it("says a page that is closed or could not be read so, and nothing else", () => {
    const ctas = [{ label: `Ask ${title}`, hidden: false }];
    expect(formatGamePage({ closed: true, ctas })).toBe("the page is closed");
    expect(formatGamePage({ unreadable: `boom ${title}`, ctas, dialogs: [title] })).toBe(
      "could not read the page (the read failed)",
    );
  });

  it("its texts are the app's own", () => {
    const read = (...files: string[]) => files.map((f) => readFileSync(f, "utf8")).join("\n");
    const ctaSource = read(
      "src/routes/games.$gameId.index.tsx",
      "src/lib/game-summary.ts",
      "src/lib/guarded-open-join.ts",
      "src/lib/host-removal.ts",
    );
    for (const [, label] of CTA_TEXTS)
      expect(ctaSource, label).toContain(label.replace(/ · (1 spot|\$1 spots) left$/, ""));
    const dialogSource = read(
      "src/lib/join-dialog.ts",
      "src/lib/safety.ts",
      "src/routes/games.$gameId.index.tsx",
      "src/components/LeaveFlowButton.tsx",
      "src/components/ShareSheet.tsx",
    );
    for (const [, label] of DIALOG_TEXTS) expect(dialogSource, label).toContain(label);
  });

  it("describeGamePage prints only through it and reads no text of its own", () => {
    const source = readFileSync("e2e/helpers/realtime-join.ts", "utf8");
    const start = source.indexOf("export async function describeGamePage(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(body).toContain(
      "return formatGamePage(await describeGamePageState(page, CTA_LABEL.source));",
    );
    expect(body).not.toMatch(/evaluate|innerText|textContent|message/);
  });
});

describe("readyErrorMeansNotReady", () => {
  const error = (message: string, name = "Error") => Object.assign(new Error(message), { name });

  it("a check that failed while the page navigated, or that ran out of time, is only not ready", () => {
    expect(
      readyErrorMeansNotReady(
        error(
          "locator.isVisible: Execution context was destroyed, most likely because of a navigation",
        ),
      ),
    ).toBe(true);
    expect(readyErrorMeansNotReady(error("locator.count: Frame was detached"))).toBe(true);
    expect(
      readyErrorMeansNotReady(
        error("locator.getAttribute: Timeout 5000ms exceeded.", "TimeoutError"),
      ),
    ).toBe(true);
  });

  it("anything else is thrown: a closed target, a strict-mode violation, a TypeError", () => {
    expect(
      readyErrorMeansNotReady(
        error("locator.isVisible: Target page, context or browser has been closed"),
      ),
    ).toBe(false);
    expect(readyErrorMeansNotReady(error("Navigation failed because page was closed!"))).toBe(
      false,
    );
    expect(
      readyErrorMeansNotReady(
        error(
          "locator.isVisible: Error: strict mode violation: getByRole('heading', { name: 'Pickup' }) " +
            "resolved to 2 elements: 1) <h2>Pickup</h2> aka getByRole('navigation').getByRole('heading')",
        ),
      ),
    ).toBe(false);
    expect(readyErrorMeansNotReady(new TypeError("Cannot read properties of null"))).toBe(false);
    expect(readyErrorMeansNotReady("navigating")).toBe(false);
  });

  it("a fault in the check is thrown even when its message mentions a navigation", () => {
    expect(
      readyErrorMeansNotReady(
        new TypeError("Cannot read properties of undefined (reading 'navigate')"),
      ),
    ).toBe(false);
    expect(readyErrorMeansNotReady(new ReferenceError("navigation is not defined"))).toBe(false);
    expect(readyErrorMeansNotReady(error("Frame was detached", "SurfaceNotReadyError"))).toBe(
      false,
    );
    expect(readyErrorMeansNotReady(error("Timeout 5000ms exceeded.", "RangeError"))).toBe(false);
  });
});
