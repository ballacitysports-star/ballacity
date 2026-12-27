// @vitest-environment jsdom
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a live change does to the team list depends on who the public:teams channel joined as: a visitor's join gets
 * only the columns `anon` may read, and the store resets the others to defaults. These tests run the real supabase-js
 * client against a stand-in server that sends each join the columns its token may read. As in a browser, the
 * connection opens before the stored session has been read, and the server answers a join only after that. Like
 * Supabase, it leaves the longer values out of a change that is too large. The stored rows can be read from it too.
 */

const SESSION_READ_MS = 20;
const JOIN_ANSWER_MS = 80;
const VISITOR_COLUMNS = ["id", "kind", "name", "handle", "tagline"];
const MOST_BYTES = 1024 * 1024;
const LONG_VALUE_BYTES = 64;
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
  updateTeam: vi.fn(),
  /** What the teams table holds, and the answers to reads of single rows from it. */
  stored: [] as Array<Record<string, unknown>>,
  answers: [] as unknown[],
  /** The token each join of the channel carried. */
  joinedWith: [] as Array<string | undefined>,
  /** Sends a changed row to the channel, once a join has been answered. */
  change: undefined as undefined | ((row: Record<string, unknown>) => void),
}));

vi.mock("./teams.functions", () => ({
  createTeam: vi.fn(),
  updateTeam: state.updateTeam,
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
      const tooLarge = JSON.stringify(row).length > MOST_BYTES;
      const errors = tooLarge ? ["Error 413: Payload Too Large"] : null;
      const read = Object.entries(row).filter(
        ([column, value]) =>
          (isMember || VISITOR_COLUMNS.includes(column)) &&
          !(tooLarge && JSON.stringify(value).length > LONG_VALUE_BYTES),
      );
      const data = { type: "UPDATE", schema: "public", table: "teams", columns: [], errors };
      const record = Object.fromEntries(read);
      answer("postgres_changes", { ids: [1], data: { ...data, record, old_record: {} } });
    };
  }
}

/** The rows that a read's filters fit, as the database's API answers it. */
function readStored(query: URLSearchParams): Response {
  const rows = state.stored.filter((row) =>
    [...query].every(([column, filter]) => {
      if (column === "select") return true;
      const [, is, value] = filter.match(/^(eq|neq)\.(.*)$/)!;
      return (row[column] === value) === (is === "eq");
    }),
  );
  state.answers.push(rows);
  return Response.json(rows);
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
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === "/rest/v1/teams") return readStored(searchParams);
        // setSession asks the auth server whose token it was given.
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
  state.updateTeam.mockReset();
  state.stored = [];
  state.answers = [];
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

describe("a live change that is too large to arrive whole", () => {
  const bio = "Two nights a week in the winter league, and open runs on Sundays all year round.";
  const photo = `data:image/jpeg;base64,${"A".repeat(MOST_BYTES)}`;
  const before = { ...TRAINER, id: "t-1", kind: "team", bio, staff: [], updated_at: "10:00" };
  const after = {
    ...before,
    tagline: "Second line",
    bio: `${bio} New players are welcome.`,
    staff: [{ name: "Dana Lee", role: "Head Coach", avatar: photo }],
    updated_at: "10:01",
  };
  const details = ({ tagline, bio, staff }: typeof after) => ({ tagline, bio, staff });

  const loadStore = async () => {
    state.storedUser = "u-1";
    state.stored = [before];
    state.listTeams.mockImplementation(async () => state.stored);
    const store = await import("./org-store");
    await store.hydrateOrgs();
    await joined();
    // Joining reads the list again: wait for that too.
    await store.hydrateOrgs();
    return store;
  };
  const change = (row: typeof after) => {
    state.stored = [row, ...state.stored.filter((other) => other.id !== row.id)];
    state.change?.(row);
  };

  it("shows what came and keeps the rest, and the editor opens with what is stored", async () => {
    const { getOrgById, ensureOrgForEditing } = await loadStore();

    change(after);
    expect(getOrgById("t-1")).toMatchObject({ tagline: "Second line", bio, staff: [] });
    // The next one too: what is kept is still there.
    change({ ...after, tagline: "Third line", updated_at: "10:02" });
    expect(getOrgById("t-1")).toMatchObject({ tagline: "Third line", bio, staff: [] });

    const opened = await ensureOrgForEditing("t-1");
    expect(opened).toMatchObject({ ...details(after), tagline: "Third line" });
    expect(getOrgById("t-1")).toMatchObject({ ...details(after), tagline: "Third line" });
  });

  it("shows a new team as far as it came, and its editor opens with what is stored", async () => {
    const { getOrgById, ensureOrgForEditing } = await loadStore();

    change({ ...after, id: "t-2", handle: "team2" });
    expect(getOrgById("t-2")).toMatchObject({ name: "Coach", tagline: "Second line", staff: [] });
    expect(await ensureOrgForEditing("t-2")).toMatchObject(details(after));
  });

  it("isn't taken for what is stored when it is an earlier one that comes late", async () => {
    const { updateOrg, ensureOrgForEditing } = await loadStore();
    const last = { ...after, tagline: "Third line", updated_at: "10:02" };
    state.stored = [last];
    state.updateTeam.mockResolvedValue(last);

    await updateOrg("t-1", { tagline: "Third line" });
    await wait(0);
    state.change?.(after);
    expect(await ensureOrgForEditing("t-1")).toMatchObject(details(last));
  });

  it("changes nothing when it was saved here, and the editor doesn't fetch the page again", async () => {
    const { getOrgById, updateOrg, ensureOrgForEditing } = await loadStore();
    let answer = (_row: unknown) => {};
    state.updateTeam.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    // It can come before the save's answer and after it.
    const saving = updateOrg("t-1", details(after));
    change(after);
    expect(getOrgById("t-1")).toMatchObject(details(after));
    answer(after);
    await saving;
    await wait(0);
    change(after);
    expect(getOrgById("t-1")).toMatchObject(details(after));

    expect(await ensureOrgForEditing("t-1")).toMatchObject(details(after));
    expect(state.answers).toEqual([[]]);
  });
});
