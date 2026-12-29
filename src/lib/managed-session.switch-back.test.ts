import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Back from a managed child to the guardian, with the real supabase-js and a pretend auth server.
 *
 * supabase-js removes the stored session whenever a check of who is signed in is answered "session
 * not found", without looking whose session that was. Switching back ends the child's session, so a
 * check of the child that was still on its way got that answer, and when it arrived just after the
 * guardian had been put back, it signed the guardian out (the daily sandbox run of 2026-12-27).
 */

const h = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    get auth() {
      return (h.client as SupabaseClient).auth;
    },
  },
}));

const URL_BASE = "https://auth.test";
const STORAGE_KEY = "sb-test-auth-token";
const PARKED = "openrun:guardian-session";

const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** An access token the library can read: whose it is, and when it runs out. */
const token = (sub: string, secondsLeft = 3600, n = 0) =>
  `${part({ alg: "HS256" })}.${part({ sub, n, exp: Math.floor(Date.now() / 1000) + secondsLeft })}.${part("s")}`;
const whose = (jwt: string): string =>
  JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;

/** The device: what is stored outlives a page. */
let device: Map<string, string>;
let opened: string[];
/** The auth server: who has a live session, and the child's checks it is still holding. */
let live: Set<string>;
let held: (() => void)[];
let holdChecksOf: string | null;
let requests: string[];

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-supabase-api-version": "2024-01-01" },
  });
const person = (id: string) => ({
  id,
  aud: "authenticated",
  app_metadata: {},
  user_metadata: {},
  created_at: "2026-01-01T00:00:00Z",
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  later(100);
  const url = new URL(String(input));
  const jwt = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
  if (url.pathname.endsWith("/token")) {
    const { refresh_token } = JSON.parse(String(init?.body)) as { refresh_token: string };
    const id = refresh_token.replace("refresh-", "");
    requests.push(`refresh ${id}`);
    if (!live.has(id)) return json(400, { code: "refresh_token_not_found", message: "gone" });
    return json(200, {
      access_token: token(id, 3600, 1),
      refresh_token: `refresh-${id}-2`,
      token_type: "bearer",
      expires_in: 3600,
      user: person(id),
    });
  }
  const id = whose(jwt);
  if (url.pathname.endsWith("/logout")) {
    requests.push(`logout ${id}`);
    live.delete(id);
    return json(204, null);
  }
  requests.push(`check ${id}`);
  // A slow check is answered with how things stand when it gets its turn.
  if (id === holdChecksOf) await new Promise<void>((resolve) => held.push(resolve));
  return live.has(id)
    ? json(200, person(id))
    : json(403, { code: "session_not_found", message: "Session does not exist" });
}

/** A page load: the app's modules and the client start anew, on the same device. */
async function openPage() {
  later(300);
  vi.resetModules();
  h.client = createClient(URL_BASE, "publishable", {
    auth: {
      storageKey: STORAGE_KEY,
      storage: {
        getItem: (k) => device.get(k) ?? null,
        setItem: (k, v) => void device.set(k, v),
        removeItem: (k) => void device.delete(k),
      },
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { fetch: server },
  });
  return import("@/lib/managed-session");
}

const auth = () => (h.client as SupabaseClient).auth;
const signedIn = () => {
  const raw = device.get(STORAGE_KEY);
  return raw ? (JSON.parse(raw).user.id as string) : null;
};
const parked = () => {
  const raw = device.get(PARKED);
  return raw ? (JSON.parse(raw) as Record<string, string>) : null;
};

/** The guardian is acting as the child, with their own session parked. */
async function actingAsTheChild(guardianSecondsLeft = 3600) {
  device.set(
    PARKED,
    JSON.stringify({
      accessToken: token("guardian", guardianSecondsLeft),
      refreshToken: "refresh-guardian",
      guardianUserId: "guardian",
      guardianName: "Gale Tester",
      childUserId: "child",
      childName: "Kit",
      parkedAt: new Date().toISOString(),
    }),
  );
  const page = await openPage();
  await auth().setSession({ access_token: token("child"), refresh_token: "refresh-child" });
  requests = [];
  return page;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T16:30:00Z") });
  device = new Map();
  opened = [];
  live = new Set(["guardian", "child"]);
  held = [];
  holdChecksOf = null;
  requests = [];
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => device.get(k) ?? null,
      setItem: (k: string, v: string) => void device.set(k, v),
      removeItem: (k: string) => void device.delete(k),
    },
    location: { assign: (to: string) => void opened.push(to) },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("switching back to the guardian", () => {
  it("ends the child's session, puts the guardian back and keeps a copy for the next page", async () => {
    const page = await actingAsTheChild();
    await page.switchBackToGuardian();

    expect(requests).toEqual(["logout child", "check guardian"]);
    expect(signedIn()).toBe("guardian");
    expect(opened).toEqual(["/parent"]);
    expect(parked()).toMatchObject({
      refreshToken: "refresh-guardian",
      guardianUserId: "guardian",
      childUserId: "child",
      restoredAt: expect.any(String),
    });
  });

  it("does not leave the guardian signed out when a check of the child is answered late", async () => {
    const page = await actingAsTheChild();
    holdChecksOf = "child";
    const lateCheck = auth().getUser();
    await vi.waitFor(() => expect(held).toHaveLength(1));

    await page.switchBackToGuardian();
    expect(signedIn()).toBe("guardian");
    held[0]();
    expect((await lateCheck).data.user).toBeNull();
    // This is what supabase-js does with that answer. If this line fails after an update, it no
    // longer does, and the copy for the next page may not be needed any more.
    expect(signedIn()).toBeNull();

    // /parent opens signed out: what useManagedSessionWatcher does then.
    const next = await openPage();
    expect((await auth().getSession()).data.session).toBeNull();
    expect(next.readParkedGuardianSession()).not.toBeNull();
    await next.switchBackToGuardian();
    expect(signedIn()).toBe("guardian");
    expect(opened).toEqual(["/parent", "/parent"]);
  });

  it("puts the guardian back a second time only once", async () => {
    const page = await actingAsTheChild();
    await page.switchBackToGuardian();
    device.delete(STORAGE_KEY);

    const next = await openPage();
    await next.switchBackToGuardian();
    expect(signedIn()).toBe("guardian");
    expect(parked()).toBeNull();
  });

  it("parks the refreshed tokens when the guardian's had run out", async () => {
    const page = await actingAsTheChild(-60);
    await page.switchBackToGuardian();

    expect(requests).toEqual(["logout child", "refresh guardian"]);
    expect(signedIn()).toBe("guardian");
    expect(parked()?.refreshToken).toBe("refresh-guardian-2");
    expect(parked()?.accessToken).toBe(JSON.parse(device.get(STORAGE_KEY)!).access_token);
  });

  it("goes to sign-in, and parks nothing, when the guardian's session has ended", async () => {
    const page = await actingAsTheChild();
    live.delete("guardian");
    await page.switchBackToGuardian();

    expect(opened).toEqual(["/auth?next=%2Fparent"]);
    expect(parked()).toBeNull();
  });

  it("still opens the Parent Center when the copy cannot be stored", async () => {
    const page = await actingAsTheChild();
    window.localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    await page.switchBackToGuardian();

    expect(signedIn()).toBe("guardian");
    expect(opened).toEqual(["/parent"]);
  });
});

describe("dropping the copy once the guardian is back", () => {
  it("is done by the page that opens next, for that guardian and for nobody else", async () => {
    const page = await actingAsTheChild();
    await page.switchBackToGuardian();

    const next = await openPage();
    next.dropRestoredGuardianSession("someone-else");
    expect(parked()).not.toBeNull();
    next.dropRestoredGuardianSession("guardian");
    expect(parked()).toBeNull();
  });

  it("is not done by a page that was open before: the one that switched, or another tab", async () => {
    // Both hear of the guardian while the late answer can still sign them out again.
    const otherTab = await openPage();
    const page = await actingAsTheChild();
    await page.switchBackToGuardian();

    page.dropRestoredGuardianSession("guardian");
    otherTab.dropRestoredGuardianSession("guardian");
    expect(parked()).not.toBeNull();
  });

  it("leaves a session parked for a switch into a child alone", async () => {
    // Another tab of the guardian's can load while this one is on its way into the child.
    await actingAsTheChild();
    const otherTab = await openPage();
    otherTab.dropRestoredGuardianSession("guardian");
    expect(parked()).toMatchObject({ guardianUserId: "guardian" });
  });
});
