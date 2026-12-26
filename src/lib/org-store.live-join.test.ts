// @vitest-environment jsdom
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a live change does to the team list depends on who the public:teams channel joined as: a visitor's join gets
 * only the columns `anon` may read, and the store resets the others to defaults. These tests run the real supabase-js
 * client against a stand-in server that sends each join the columns its token may read. As in a browser, the
 * connection opens before the stored session has been read, and the server answers a join only after that.
 */

const SESSION_READ_MS = 20;
const JOIN_ANSWER_MS = 80;
const VISITOR_COLUMNS = ["id", "kind", "name", "handle", "tagline"];
const TRAINER = {
  id: "c-1",
  owner_id: "u-1",
  kind: "coach",
  name: "Coach",
  handle: "coach",
  tagline: "First line",
  rate_per_hour: 90,
  cancel_cutoff_min: 1440,
  refund_rule: "before_start",
  late_refund_pct: 50,
};

const state = vi.hoisted(() => ({
  /** The app's client, made when it is first used, as in the app. */
  client: undefined as undefined | ReturnType<typeof openClient>,
  storedUser: null as string | null,
  listTeams: vi.fn(async (_opts?: unknown) => [] as unknown[]),
  /** The token each join of the channel carried. */
  joinedWith: [] as Array<string | undefined>,
  /** Sends a changed row to the channel, once a join has been answered. */
  change: undefined as undefined | ((row: Record<string, unknown>) => void),
}));

vi.mock("./teams.functions", () => ({
  createTeam: vi.fn(),
  updateTeam: vi.fn(),
  deleteTeam: vi.fn(),
  listTeams: state.listTeams,
}));
vi.mock("@/integrations/supabase/client", () => ({
  get supabase() {
    return (state.client ??= openClient());
  },
}));

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, "");
const tokenOf = (user: string) =>
  [part({ alg: "HS256" }), part({ sub: user, role: "authenticated", exp: 4e9 }), "c2ln"].join(".");
const sessionOf = (user: string) => ({
  access_token: tokenOf(user),
  refresh_token: "r",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: 4e9,
  user: { id: user, aud: "authenticated" },
});

class StandInSocket {
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    void wait(0).then(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  close() {}
  async send(message: string) {
    const [joinRef, ref, topic, event, payload] = JSON.parse(message);
    if (topic !== "realtime:public:teams" || event !== "phx_join") return;
    const token: string | undefined = payload.access_token;
    state.joinedWith.push(token);
    await wait(JOIN_ANSWER_MS);
    const answer = (name: string, body: unknown, to: string | null = null) =>
      this.onmessage?.({ data: JSON.stringify([joinRef, to, topic, name, body]) });
    const postgres_changes = [{ id: 1, ...payload.config.postgres_changes[0] }];
    answer("phx_reply", { status: "ok", response: { postgres_changes } }, ref);
    const isMember = token?.split(".").length === 3;
    state.change = (row) => {
      const read = Object.entries(row).filter(([c]) => isMember || VISITOR_COLUMNS.includes(c));
      const data = { type: "UPDATE", schema: "public", table: "teams", columns: [], errors: null };
      const record = Object.fromEntries(read);
      answer("postgres_changes", { ids: [1], data: { ...data, record, old_record: {} } });
    };
  }
}

function openClient() {
  const stored = new Map<string, string>();
  if (state.storedUser) stored.set("session", JSON.stringify(sessionOf(state.storedUser)));
  return createClient("http://supabase.test", "sb_publishable_test", {
    auth: {
      storageKey: "session",
      autoRefreshToken: false,
      storage: {
        getItem: async (key) => {
          await wait(SESSION_READ_MS);
          return stored.get(key) ?? null;
        },
        setItem: (key, value) => void stored.set(key, value),
        removeItem: (key) => void stored.delete(key),
      },
    },
    global: {
      // setSession asks the auth server whose token it was given.
      fetch: async (_url, init) => {
        const token = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json({ id: JSON.parse(atob(token.split(".")[1])).sub });
      },
    },
    realtime: { transport: StandInSocket as never },
  });
}

beforeEach(() => {
  state.client = undefined;
  state.storedUser = null;
  state.listTeams.mockReset();
  state.listTeams.mockResolvedValue([TRAINER]);
  state.joinedWith = [];
  state.change = undefined;
  vi.resetModules();
});

afterEach(() => state.client?.realtime.disconnect());

const joined = () => vi.waitFor(() => expect(state.change).toBeDefined());

describe("a live change of a trainer's row", () => {
  it("arrives whole for a signed-in user", async () => {
    state.storedUser = "u-2";
    const { hydrateOrgs, getOrgById } = await import("./org-store");
    await hydrateOrgs();
    await joined();

    state.change?.({ ...TRAINER, tagline: "Second line", cancel_cutoff_min: 720 });
    expect(getOrgById("c-1")).toMatchObject({
      tagline: "Second line",
      ratePerHour: 90,
      cancelCutoffMin: 720,
      refundRule: "before_start",
      lateRefundPct: 50,
    });
    expect(state.joinedWith).toEqual([tokenOf("u-2")]);
  });

  it("arrives whole after signing in while the page is open", async () => {
    const { hydrateOrgs, getOrgById } = await import("./org-store");
    await hydrateOrgs();
    await state.client?.auth.setSession(sessionOf("u-3"));
    await joined();

    state.change?.({ ...TRAINER, tagline: "Second line", cancel_cutoff_min: 720 });
    expect(getOrgById("c-1")).toMatchObject({
      tagline: "Second line",
      ratePerHour: 90,
      cancelCutoffMin: 720,
    });
    expect(state.joinedWith).toEqual([tokenOf("u-3")]);
  });

  it("is ignored after signing out", async () => {
    state.storedUser = "u-2";
    const { hydrateOrgs, getOrgById } = await import("./org-store");
    await hydrateOrgs();
    await joined();
    await state.client?.auth.signOut({ scope: "local" });
    await wait(SESSION_READ_MS * 3);

    state.change?.(TRAINER);
    expect(getOrgById("c-1")).toBeUndefined();
  });
});
