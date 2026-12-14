// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The game page's Leave decides from one confirmed roster delete: leaveGame's. The page used to send a second delete
 * of its own after leaveGame's, and when the first went through and only the second failed, it told the player
 * "Couldn't leave this game." and seated them again with joinGame although their row was gone.
 *
 * The page is too large to render here, so this runs the page's own leaveThisGame (its source, types stripped) with
 * the real games store and a counted database: what the player is told, what the host is told, how many deletes go
 * and whether anything seats the player again.
 */

const db = {
  userId: "u1" as string | null,
  // The answer of each roster delete, in the order they are sent; the last one repeats.
  deleteAnswers: [] as Array<{ error: { message: string; code?: string } | null }>,
  deletes: 0,
  inserts: 0,
};

vi.mock("@/integrations/supabase/client", () => {
  const participants = () => ({
    delete: () => ({
      eq: () => ({
        eq: async () => {
          const answer = db.deleteAnswers[Math.min(db.deletes, db.deleteAnswers.length - 1)];
          db.deletes += 1;
          return answer ?? { error: null };
        },
      }),
    }),
    insert: () => ({
      select: () => ({
        single: async () => {
          db.inserts += 1;
          return { data: { id: "row-new" }, error: null };
        },
      }),
    }),
    select: () => ({ eq: async () => ({ data: [], error: null }) }),
  });
  return {
    supabase: {
      auth: {
        getSession: async () => ({
          data: { session: db.userId ? { user: { id: db.userId } } : null },
          error: null,
        }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
      from: () => participants(),
      channel: () => ({ on() {}, subscribe() {} }),
      removeChannel: () => {},
    },
  };
});
// One toast for the page and the store, as in the app (both import sonner's), so a test can count every message shown.
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const page = readFileSync("src/routes/games.$gameId.index.tsx", "utf8");

/** leaveThisGame as the page has it, as plain JavaScript. */
function leaveSource(): string {
  const start = page.indexOf("const leaveThisGame = async () => {");
  const end = page.indexOf("const executeJoinAction = async", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return ts.transpileModule(page.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

/** Everything leaveThisGame reads from the page and its imports. A new one shows up here as a ReferenceError. */
const NAMES = [
  "settings",
  "game",
  "myReq",
  "mySubs",
  "joined",
  "leavingRef",
  "myReqGuard",
  "mySubsGuard",
  "setMyReq",
  "setMySubs",
  "withdrawMyApprovedJoinRequest",
  "leaveGame",
  "user",
  "removeRosterLocal",
  "deleteMyPendingSubmission",
  "cancelMyJoinRequest",
  "supabase",
  "trackEvent",
  "toast",
  "isLateCancel",
  "myProfile",
  "emailLocalPart",
  "createNotification",
  "joinGame",
  "viewerPolicy",
  "errorCode",
  "userErrorMessage",
  "refreshStatus",
  "refreshMyFlowStatus",
  "refetchRoster",
] as const;

const STORAGE_KEY = "openrun.joinedGameIds.v1";

/** What a test changes about the player's state before the leave: their payment claims and how clearing one goes. */
interface SetupOptions {
  mySubs?: Array<{ id: string; status: string }>;
  deleteMyPendingSubmission?: (id: string) => Promise<void>;
}

async function setup(opts: SetupOptions = {}) {
  vi.resetModules();
  // The player is on the roster of a free game, and this device knows it.
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(["g1"]));
  const store = await import("@/lib/games-store");
  const { supabase } = await import("@/integrations/supabase/client");
  const { errorCode, userErrorMessage } = await import("@/lib/user-error");
  const verified = [{ id: "s1", status: "verified" }];
  const deps = {
    settings: { host_id: "host-1" },
    game: {
      id: "g1",
      title: "Sunday Run",
      date: "2099-01-01T18:00:00Z",
      cancelCutoffMin: 0,
      hostUserId: "host-1",
    },
    myReq: null,
    mySubs: opts.mySubs ?? verified,
    joined: true,
    leavingRef: { current: false },
    myReqGuard: { beginWrite: () => () => {} },
    mySubsGuard: { beginWrite: () => () => {} },
    setMyReq: vi.fn(),
    setMySubs: vi.fn(),
    withdrawMyApprovedJoinRequest: vi.fn(async () => {}),
    leaveGame: store.leaveGame,
    user: { id: "u1", email: "pat@example.com" },
    removeRosterLocal: vi.fn(),
    deleteMyPendingSubmission: vi.fn(opts.deleteMyPendingSubmission ?? (async () => {})),
    cancelMyJoinRequest: vi.fn(async () => {}),
    supabase,
    trackEvent: vi.fn(),
    toast,
    isLateCancel: () => false,
    myProfile: { name: "Pat" },
    emailLocalPart: () => "pat",
    createNotification: vi.fn(async () => {}),
    joinGame: vi.fn(store.joinGame),
    viewerPolicy: {},
    errorCode,
    userErrorMessage,
    refreshStatus: vi.fn(async () => {}),
    refreshMyFlowStatus: vi.fn(),
    refetchRoster: vi.fn(async () => {}),
  };
  const leaveThisGame = new Function(...NAMES, `${leaveSource()}\nreturn leaveThisGame;`)(
    ...NAMES.map((n) => deps[n]),
  ) as () => Promise<void>;
  const run = async () => {
    await leaveThisGame();
    // Let anything the leave started without waiting (a joinGame, a notice) run to its end.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  return { store, deps, verified, run };
}

beforeEach(() => {
  window.localStorage.clear();
  toast.mockReset();
  toast.error.mockReset();
  toast.success.mockReset();
  db.userId = "u1";
  db.deleteAnswers = [];
  db.deletes = 0;
  db.inserts = 0;
});

describe("game page Leave, decided by leaveGame's one roster delete", () => {
  it("a refused delete: says so, tells the host nothing, puts the page and the store back", async () => {
    db.deleteAnswers = [{ error: { message: "timeout", code: "57014" } }];
    const { store, deps, verified, run } = await setup();
    await run();
    expect(db.deletes).toBe(1);
    expect(deps.toast.error).toHaveBeenCalledWith("Couldn't leave this game. Please try again.");
    expect(deps.toast).not.toHaveBeenCalledWith("You left the game.");
    expect(deps.createNotification).not.toHaveBeenCalled();
    expect(deps.trackEvent).not.toHaveBeenCalled();
    // Rollback: the page's own state and the store's place.
    expect(deps.setMySubs).toHaveBeenLastCalledWith(verified);
    expect(store.isJoined("g1")).toBe(true);
    // The row is still there, so nothing is written to put it back.
    expect(db.inserts).toBe(0);
  });

  it("a confirmed delete: one delete, 'You left the game.', one host notice, nothing seats the player again", async () => {
    const { store, deps, run } = await setup();
    await run();
    expect(db.deletes).toBe(1);
    expect(deps.toast).toHaveBeenCalledWith("You left the game.");
    expect(deps.toast.error).not.toHaveBeenCalled();
    expect(deps.createNotification).toHaveBeenCalledTimes(1);
    expect(deps.createNotification).toHaveBeenCalledWith({
      user_id: "host-1",
      type: "participant_left",
      title: "Pat left Sunday Run",
      body: "Their spot is open again.",
      link: "/games/g1",
    });
    expect(store.isJoined("g1")).toBe(false);
    expect(db.inserts).toBe(0);
  });

  it("cannot re-seat a player whose row is gone when a later delete would fail (the old second delete)", async () => {
    // The first delete goes through; any delete after it is refused.
    db.deleteAnswers = [{ error: null }, { error: { message: "timeout", code: "57014" } }];
    const { store, deps, run } = await setup();
    await run();
    expect(db.deletes).toBe(1);
    expect(db.inserts).toBe(0);
    expect(store.isJoined("g1")).toBe(false);
    expect(deps.toast.error).not.toHaveBeenCalled();
    expect(deps.toast).toHaveBeenCalledWith("You left the game.");
    expect(deps.createNotification).toHaveBeenCalledTimes(1);
  });

  it("never seats the player again once the delete is confirmed, even if a step after it throws", async () => {
    const { store, deps, run } = await setup();
    deps.trackEvent.mockImplementation(() => {
      throw new Error("analytics");
    });
    await run();
    expect(db.deletes).toBe(1);
    expect(db.inserts).toBe(0);
    expect(store.isJoined("g1")).toBe(false);
  });

  it("a refusal that answers while a payment claim is still being cleared is handled, never left unhandled", async () => {
    db.deleteAnswers = [{ error: { message: "timeout", code: "57014" } }];
    let releaseClear!: () => void;
    const clearing = new Promise<void>((r) => (releaseClear = r));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { deps, run } = await setup({
        mySubs: [{ id: "s2", status: "pending" }],
        deleteMyPendingSubmission: () => clearing,
      });
      const left = run();
      // The roster delete is refused while the page is still waiting for the claim to clear.
      await vi.waitFor(() => expect(db.deletes).toBe(1));
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      releaseClear();
      await left;
      expect(unhandled).not.toHaveBeenCalled();
      expect(deps.toast.error).toHaveBeenCalledWith("Couldn't leave this game. Please try again.");
      expect(deps.toast).not.toHaveBeenCalledWith("You left the game.");
      expect(deps.createNotification).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a signed-out session: no delete goes, the host is told nothing", async () => {
    db.userId = null;
    const { deps, run } = await setup();
    await run();
    expect(db.deletes).toBe(0);
    expect(deps.toast.error).toHaveBeenCalledWith("Sign in to continue.");
    expect(deps.toast).not.toHaveBeenCalledWith("You left the game.");
    expect(deps.createNotification).not.toHaveBeenCalled();
    expect(db.inserts).toBe(0);
  });

  it("a signed-out session: exactly one message, no delete and no join", async () => {
    // leaveGame refuses with AUTH_REQUIRED before any delete, so nothing left the roster and nothing needs putting
    // back. The page used to send joinGame anyway, which said "Sign in to join games." under "Sign in to continue."
    db.userId = null;
    const { deps, run } = await setup();
    await run();
    expect(toast.error.mock.calls).toEqual([["Sign in to continue."]]);
    expect(toast).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(db.deletes).toBe(0);
    expect(deps.joinGame).not.toHaveBeenCalled();
    expect(db.inserts).toBe(0);
  });
});
