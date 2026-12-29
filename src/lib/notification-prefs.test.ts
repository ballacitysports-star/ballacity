// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The saved notification settings (notification_preferences.prefs) are what the server reads to
 * decide pushes (game-reminders.server.ts). A change is saved and awaited: it resolves only once
 * the server has it, and a failed save puts the switch back. Nothing is changed or saved before
 * the saved settings have been read, so a failed read never writes this device's copy or the
 * defaults over them. The table is faked; each test starts from an answered read.
 */
type Row = { user_id: string; prefs: Record<string, Record<string, boolean>> };
const db = vi.hoisted(() => ({
  read: { data: null, error: null } as { data: unknown; error: unknown },
  /** When set, a read waits for the test to answer it. */
  readHold: null as null | Promise<void>,
  /** What the next saves answer, in order; then { error: null }. `wait` holds one until the test answers. */
  writes: [] as { error: unknown; wait?: Promise<void> }[],
  reads: 0,
  upserts: [] as Row[],
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(() => {
      const q: Record<string, unknown> = {
        upsert: vi.fn(async (row: Row) => {
          db.upserts.push(row);
          const next = db.writes.shift() ?? { error: null };
          if (next.wait) await next.wait;
          return { error: next.error };
        }),
        select: vi.fn(() => q),
        eq: vi.fn(() => q),
        abortSignal: vi.fn(() => q),
        maybeSingle: vi.fn(async () => {
          db.reads += 1;
          if (db.readHold) await db.readHold;
          return db.read;
        }),
      };
      return q;
    }),
  },
}));

import {
  CATEGORY_META,
  DEFAULT_NOTIF_PREFS,
  NOTIF_CATEGORIES,
  categoryFor,
  getNotifPrefs,
  hydrateNotifPrefsFromBackend,
  isAllowed,
  isLockedChannel,
  readNotifPrefsForAlerts,
  resetNotifPrefsHydration,
  setNotifPref,
  setNotifPrefs,
  useHydrateNotifPrefs,
  type NotifCategory,
} from "./notification-prefs";
import { forgetLoadedData } from "./per-user-state";
import { READ_RETRY_FIRST_MS } from "./read-retry";

const ALL_CATEGORIES = NOTIF_CATEGORIES;
const USER = "user-1";
/** The database's text: a failed save rejects with it, and the screens show their own words. */
const RAW = { message: "permission denied for table notification_preferences" };

/** A save the test answers: `answer()` lets it through with `error`. */
function heldWrite(error: unknown = null) {
  let answer!: () => void;
  db.writes.push({ error, wait: new Promise<void>((r) => (answer = r)) });
  return () => answer();
}

/** A fresh read for USER that answers `read`. */
async function readAs(read: { data: unknown; error: unknown }) {
  resetNotifPrefsHydration();
  db.read = read;
  await hydrateNotifPrefsFromBackend(USER);
}

beforeEach(async () => {
  window.localStorage.clear();
  db.writes = [];
  db.readHold = null;
  await readAs({ data: null, error: null });
  await setNotifPrefs(() => DEFAULT_NOTIF_PREFS);
  db.reads = 0;
  db.upserts = [];
});

describe("categoryFor", () => {
  it.each([
    ["message", "messages"],
    ["game_reminder", "gameReminders"],
    ["join_request", "gameUpdates"],
    ["join_approved", "gameUpdates"],
    ["join_resubmitted", "gameUpdates"],
    ["participant_joined", "gameUpdates"],
    ["participant_left", "gameUpdates"],
    ["participant_left_late", "gameUpdates"],
    ["participant_removed", "gameUpdates"],
    ["waitlist_approved", "gameUpdates"],
    ["waitlist_declined", "gameUpdates"],
    ["waitlist_join", "gameUpdates"],
    ["waitlist_spot_open", "gameUpdates"],
    ["game_cancelled", "gameUpdates"],
    ["team_announcement", "gameUpdates"],
    ["nearby_game", "nearbyGames"],
    ["game_invite", "invitations"],
    ["game_invite_accepted", "gameUpdates"],
    ["game_attendance_prompt", "gameReminders"],
    ["org_membership", "invitations"],
    ["payment_received", "payments"],
    ["moderation", "safety"],
    ["follow", "social"],
    ["follow_request", "social"],
    ["reel_ready", "social"],
    ["announcement", "marketing"],
    ["totally_unknown", "general"],
  ] as const)("maps %s -> %s", (type, expected) => {
    expect(categoryFor(type)).toBe(expected);
  });
});

describe("CATEGORY_META", () => {
  it("has user-facing copy for every category", () => {
    for (const c of ALL_CATEGORIES) {
      expect(CATEGORY_META[c].label.length).toBeGreaterThan(0);
      expect(CATEGORY_META[c].description.length).toBeGreaterThan(0);
    }
  });
});

describe("defaults", () => {
  it("keeps marketing off until the member opts in", () => {
    expect(DEFAULT_NOTIF_PREFS.marketing).toEqual({ inApp: false, push: false });
  });

  it("keeps safety, messages and game alerts on by default", () => {
    for (const c of ["safety", "messages", "gameReminders", "gameUpdates"] as NotifCategory[]) {
      expect(DEFAULT_NOTIF_PREFS[c].inApp).toBe(true);
    }
  });
});

describe("safety lock", () => {
  it("in-app safety alerts cannot be switched off", () => {
    setNotifPref("safety", "inApp", false);
    expect(getNotifPrefs().safety.inApp).toBe(true);
    expect(isAllowed("moderation", "inApp")).toBe(true);
    expect(isLockedChannel("safety", "inApp")).toBe(true);
  });

  it("safety push stays user-controlled", () => {
    expect(isLockedChannel("safety", "push")).toBe(false);
    setNotifPref("safety", "push", false);
    expect(isAllowed("moderation", "push")).toBe(false);
  });
});

const TOGGLEABLE = ALL_CATEGORIES.filter((c) => c !== "safety");

describe("toggle + isAllowed gating", () => {
  it.each(TOGGLEABLE)("turning %s in-app OFF blocks inApp but leaves push intact", (cat) => {
    setNotifPref(cat, "inApp", false);
    const sampleType = sampleTypeFor(cat);
    expect(isAllowed(sampleType, "inApp")).toBe(false);
    expect(isAllowed(sampleType, "push")).toBe(DEFAULT_NOTIF_PREFS[cat].push);
  });

  it.each(TOGGLEABLE)("turning %s push OFF blocks push but leaves inApp intact", (cat) => {
    setNotifPref(cat, "push", false);
    const sampleType = sampleTypeFor(cat);
    expect(isAllowed(sampleType, "push")).toBe(false);
    expect(isAllowed(sampleType, "inApp")).toBe(DEFAULT_NOTIF_PREFS[cat].inApp);
  });

  it.each(TOGGLEABLE)("muting %s fully blocks both channels", (cat) => {
    setNotifPref(cat, "inApp", false);
    setNotifPref(cat, "push", false);
    const sampleType = sampleTypeFor(cat);
    expect(isAllowed(sampleType, "inApp")).toBe(false);
    expect(isAllowed(sampleType, "push")).toBe(false);
  });

  it("toggling one category does not leak into others", () => {
    setNotifPref("messages", "push", false);
    expect(isAllowed("message", "push")).toBe(false);
    expect(isAllowed("join_request", "push")).toBe(DEFAULT_NOTIF_PREFS.gameUpdates.push);
    expect(isAllowed("payment_received", "push")).toBe(DEFAULT_NOTIF_PREFS.payments.push);
  });

  it("marketing stays independent from product alerts", () => {
    setNotifPref("marketing", "inApp", true);
    expect(isAllowed("announcement", "inApp")).toBe(true);
    setNotifPref("messages", "inApp", false);
    expect(isAllowed("announcement", "inApp")).toBe(true);
  });

  it("re-enabling after mute restores delivery", () => {
    setNotifPref("gameUpdates", "inApp", false);
    expect(isAllowed("join_approved", "inApp")).toBe(false);
    setNotifPref("gameUpdates", "inApp", true);
    expect(isAllowed("join_approved", "inApp")).toBe(true);
  });
});

describe("persistence", () => {
  it("writes to localStorage under the versioned key", () => {
    setNotifPref("gameUpdates", "push", false);
    const raw = window.localStorage.getItem("openrun.notifPrefs.v3");
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.gameUpdates.push).toBe(false);
  });

  it("getNotifPrefs reflects the latest set value", () => {
    setNotifPref("general", "push", true);
    expect(getNotifPrefs().general.push).toBe(true);
    setNotifPref("general", "push", false);
    expect(getNotifPrefs().general.push).toBe(false);
  });
});

describe("saving a change", () => {
  it("resolves only once the server has it, and saves the whole settings with the change", async () => {
    const answer = heldWrite();
    let settled = false;
    const save = setNotifPref("gameReminders", "push", false).then(() => (settled = true));
    // The switch moves at once while the save is out.
    expect(getNotifPrefs().gameReminders.push).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    answer();
    await save;
    expect(settled).toBe(true);
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].user_id).toBe(USER);
    expect(db.upserts[0].prefs.gameReminders).toEqual({ inApp: true, push: false });
    expect(db.upserts[0].prefs.messages).toEqual(DEFAULT_NOTIF_PREFS.messages);
    expect(isAllowed("game_reminder", "push")).toBe(false);
  });

  it("a failed save rejects and puts the switch back on the saved value", async () => {
    db.writes.push({ error: RAW });
    await expect(setNotifPref("gameReminders", "push", false)).rejects.toBe(RAW);
    expect(getNotifPrefs().gameReminders.push).toBe(true);
    expect(isAllowed("game_reminder", "push")).toBe(true);
    const local = JSON.parse(window.localStorage.getItem("openrun.notifPrefs.v3")!);
    expect(local.gameReminders.push).toBe(true);
  });

  it("a later save is built on what the server has, without an earlier change that failed", async () => {
    const answer = heldWrite(RAW);
    const first = setNotifPref("gameReminders", "push", false);
    const firstResult = first.then(
      () => "saved",
      () => "failed",
    );
    const second = setNotifPref("messages", "push", false);
    // Both show while they are out.
    expect(getNotifPrefs().gameReminders.push).toBe(false);
    expect(getNotifPrefs().messages.push).toBe(false);
    answer();
    expect(await firstResult).toBe("failed");
    await second;
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1].prefs.gameReminders.push).toBe(true);
    expect(db.upserts[1].prefs.messages.push).toBe(false);
    expect(getNotifPrefs().gameReminders.push).toBe(true);
    expect(getNotifPrefs().messages.push).toBe(false);
  });

  it("saves one change at a time, each on what the server has after the one before", async () => {
    const answer = heldWrite();
    const first = setNotifPref("gameReminders", "push", false);
    const second = setNotifPref("messages", "push", false);
    await new Promise((r) => setTimeout(r, 0));
    // The second waits for the first.
    expect(db.upserts).toHaveLength(1);
    answer();
    await first;
    await second;
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1].prefs.gameReminders.push).toBe(false);
    expect(db.upserts[1].prefs.messages.push).toBe(false);
    expect(getNotifPrefs().gameReminders.push).toBe(false);
    expect(getNotifPrefs().messages.push).toBe(false);
  });

  it("a queued change that fails is in no save that went through, and its switch goes back", async () => {
    const answer = heldWrite();
    db.writes.push({ error: null });
    db.writes.push({ error: RAW });
    const a = setNotifPref("gameReminders", "push", false);
    const b = setNotifPref("messages", "push", false);
    const c = setNotifPref("payments", "push", false);
    const cResult = c.then(
      () => "saved",
      () => "failed",
    );
    answer();
    await a;
    await b;
    expect(await cResult).toBe("failed");
    expect(db.upserts).toHaveLength(3);
    // The first two saves carry their own changes, never the one still waiting behind them.
    expect(db.upserts[0].prefs.payments.push).toBe(true);
    expect(db.upserts[1].prefs.gameReminders.push).toBe(false);
    expect(db.upserts[1].prefs.messages.push).toBe(false);
    expect(db.upserts[1].prefs.payments.push).toBe(true);
    expect(getNotifPrefs().gameReminders.push).toBe(false);
    expect(getNotifPrefs().messages.push).toBe(false);
    expect(getNotifPrefs().payments.push).toBe(true);
  });

  it("a save queued before another account's settings are read is refused, never written with them", async () => {
    const answer = heldWrite();
    const first = setNotifPref("gameReminders", "push", false);
    const queued = setNotifPref("messages", "push", false);
    const queuedResult = queued.then(
      () => "saved",
      (e: Error) => e.message,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(db.upserts).toHaveLength(1);
    // Another account signs in on this device, and its settings answer while the first save is out.
    db.read = { data: { prefs: { nearbyGames: { inApp: true, push: true } } }, error: null };
    await hydrateNotifPrefsFromBackend("user-2");
    answer();
    await first;
    expect(await queuedResult).toBe("Couldn't load your notification settings. Please try again.");
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].user_id).toBe(USER);
    expect(getNotifPrefs().nearbyGames.push).toBe(true);
    expect(getNotifPrefs().messages.push).toBe(true);
  });

  it("changes every switch at once in one save", async () => {
    await setNotifPrefs((prefs) => {
      const next = { ...prefs };
      for (const c of ALL_CATEGORIES) next[c] = { inApp: false, push: false };
      return next;
    });
    expect(db.upserts).toHaveLength(1);
    // In-app safety alerts stay on.
    expect(db.upserts[0].prefs.safety).toEqual({ inApp: true, push: false });
    expect(db.upserts[0].prefs.gameReminders).toEqual({ inApp: false, push: false });
  });
});

describe("reading the saved settings", () => {
  it("shows the saved row and builds a change on it, not on this device's copy or the defaults", async () => {
    await setNotifPref("nearbyGames", "push", true);
    expect(getNotifPrefs().nearbyGames.push).toBe(true);
    await readAs({
      data: { prefs: { gameReminders: { inApp: true, push: false } } },
      error: null,
    });
    expect(getNotifPrefs().gameReminders.push).toBe(false);
    expect(getNotifPrefs().nearbyGames.push).toBe(false);
    db.upserts = [];
    await setNotifPref("messages", "push", false);
    expect(db.upserts[0].prefs.gameReminders.push).toBe(false);
    expect(db.upserts[0].prefs.nearbyGames.push).toBe(false);
    expect(db.upserts[0].prefs.messages.push).toBe(false);
  });

  it("no row yet is an answer: this device's settings are saved once, then changes go through", async () => {
    await setNotifPref("nearbyGames", "push", true);
    db.upserts = [];
    await readAs({ data: null, error: null });
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].prefs.nearbyGames.push).toBe(true);
    await setNotifPref("messages", "push", false);
    expect(db.upserts).toHaveLength(2);
  });

  it("a failed read refuses every change and writes nothing", async () => {
    await readAs({ data: null, error: RAW });
    const before = getNotifPrefs();
    await expect(setNotifPref("gameReminders", "push", false)).rejects.toThrow(
      "Couldn't load your notification settings. Please try again.",
    );
    await expect(setNotifPrefs(() => DEFAULT_NOTIF_PREFS)).rejects.toThrow();
    expect(db.upserts).toEqual([]);
    expect(getNotifPrefs()).toEqual(before);
  });

  it("a failed first save of a member with no row is a failed read, not an answer", async () => {
    db.writes.push({ error: RAW });
    await readAs({ data: null, error: null });
    db.upserts = [];
    await expect(setNotifPref("gameReminders", "push", false)).rejects.toThrow();
    expect(db.upserts).toEqual([]);
  });

  it("nothing is changed before the read answers", async () => {
    resetNotifPrefsHydration();
    await expect(setNotifPref("gameReminders", "push", false)).rejects.toThrow();
    expect(db.upserts).toEqual([]);
  });
});

describe("once the member is gone from this tab", () => {
  it("the next one starts from the defaults, not from the settings read for the member before", async () => {
    await readAs({ data: { prefs: { messages: { inApp: false, push: false } } }, error: null });
    window.localStorage.setItem("openrun.notifPrefs.v2", "{}");
    expect(isAllowed("message", "inApp")).toBe(false);

    forgetLoadedData();
    expect(isAllowed("message", "inApp")).toBe(true);
    expect(window.localStorage.getItem("openrun.notifPrefs.v3")).toBeNull();
    expect(window.localStorage.getItem("openrun.notifPrefs.v2")).toBeNull();
    // A member with no saved settings yet: this device's are saved for them.
    db.read = { data: null, error: null };
    db.upserts = [];
    await hydrateNotifPrefsFromBackend("user-2");
    expect(db.upserts).toEqual([{ user_id: "user-2", prefs: DEFAULT_NOTIF_PREFS }]);
  });

  it("settings that answer only then are not kept", async () => {
    resetNotifPrefsHydration();
    let answer!: () => void;
    db.readHold = new Promise<void>((r) => (answer = r));
    db.read = { data: { prefs: { messages: { inApp: false, push: false } } }, error: null };
    const read = hydrateNotifPrefsFromBackend(USER);
    forgetLoadedData();
    answer();
    await read;
    expect(getNotifPrefs()).toEqual(DEFAULT_NOTIF_PREFS);
    expect(window.localStorage.getItem("openrun.notifPrefs.v3")).toBeNull();
  });

  it("no settings are saved for them when the answer is only then that they have none", async () => {
    resetNotifPrefsHydration();
    let answer!: () => void;
    db.readHold = new Promise<void>((r) => (answer = r));
    db.read = { data: null, error: null };
    const read = hydrateNotifPrefsFromBackend(USER);
    forgetLoadedData();
    answer();
    await read;
    expect(db.upserts).toEqual([]);
  });
});

describe("the alerts every page shows", () => {
  const saved = (on: boolean) => ({
    data: { prefs: { messages: { inApp: on, push: on } } },
    error: null,
  });
  const allowed = () => (["inApp", "push"] as const).map((c) => isAllowed("message", c));
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  /** Reads are held until the returned function lets them answer what `db.read` holds then. */
  const holdReads = () => {
    let answer!: () => void;
    db.readHold = new Promise<void>((r) => (answer = r));
    return async () => {
      answer();
      await settle();
    };
  };
  /** A page load: nothing is read yet, and this device keeps the copy it has. */
  const newPage = async (copy: ReturnType<typeof saved>) => {
    await readAs(copy);
    resetNotifPrefsHydration();
    db.reads = 0;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    forgetLoadedData();
    db.read = saved(false);
  });
  afterEach(() => {
    forgetLoadedData();
    vi.useRealTimers();
  });

  it("leave out what the member turned off, once they are back after a sign-out", async () => {
    expect(allowed()).toEqual([true, true]);
    readNotifPrefsForAlerts(USER);
    await settle();
    expect(allowed()).toEqual([false, false]);
    expect(db.upserts).toEqual([]);
  });

  it("go by this device's copy, then by what was changed on another device", async () => {
    await newPage(saved(false));
    db.read = saved(true);
    const answer = holdReads();
    readNotifPrefsForAlerts(USER);
    await settle();
    expect(allowed()).toEqual([false, false]);
    await answer();
    expect(allowed()).toEqual([true, true]);
  });

  it("keep this device's copy, and save nothing, for a member with no saved settings", async () => {
    await newPage(saved(false));
    db.read = { data: null, error: null };
    readNotifPrefsForAlerts(USER);
    await settle();
    expect(allowed()).toEqual([false, false]);
    expect(db.upserts).toEqual([]);
  });

  it("try again until the settings are read, then ask no more", async () => {
    db.read = { data: null, error: RAW };
    readNotifPrefsForAlerts(USER);
    await settle();
    expect(allowed()).toEqual([true, true]);
    db.read = saved(false);
    await settle(READ_RETRY_FIRST_MS);
    expect(allowed()).toEqual([false, false]);
    await settle(60_000);
    expect(db.reads).toBe(2);
  });

  it("leave a switch changed meanwhile as it is", async () => {
    const answer = holdReads();
    const { readHold } = db;
    readNotifPrefsForAlerts(USER);
    db.readHold = null;
    await hydrateNotifPrefsFromBackend(USER);
    await setNotifPref("messages", "inApp", true);
    db.readHold = readHold;
    await answer();
    expect(allowed()).toEqual([true, false]);
  });

  it("still learn the settings when a screen with the switches could not", async () => {
    const answer = holdReads();
    const { readHold } = db;
    readNotifPrefsForAlerts(USER);
    db.readHold = null;
    db.read = { data: null, error: RAW };
    await hydrateNotifPrefsFromBackend(USER);
    db.readHold = readHold;
    db.read = saved(false);
    await answer();
    expect(allowed()).toEqual([false, false]);
  });

  it("keep no answer for a member who is gone, and don't ask again for them", async () => {
    const answer = holdReads();
    readNotifPrefsForAlerts(USER);
    await settle();
    forgetLoadedData();
    await answer();
    expect(allowed()).toEqual([true, true]);
    expect(window.localStorage.getItem("openrun.notifPrefs.v3")).toBeNull();

    db.readHold = null;
    db.read = { data: null, error: RAW };
    readNotifPrefsForAlerts(USER);
    await settle();
    forgetLoadedData();
    const { reads } = db;
    await settle(60_000);
    expect(db.reads).toBe(reads);
  });
});

describe("useHydrateNotifPrefs", () => {
  it("says loading, then failed on a failed read, and answered after Try again", async () => {
    resetNotifPrefsHydration();
    let answer!: () => void;
    db.readHold = new Promise<void>((r) => (answer = r));
    db.read = { data: null, error: RAW };
    const { result } = renderHook(() => useHydrateNotifPrefs(USER));
    expect(result.current.status).toBe("loading");
    await act(async () => {
      answer();
      await db.readHold;
    });
    expect(result.current.status).toBe("failed");
    db.readHold = null;
    db.read = { data: { prefs: { messages: { inApp: true, push: false } } }, error: null };
    await act(async () => {
      result.current.retry();
    });
    expect(result.current.status).toBe("answered");
    expect(getNotifPrefs().messages.push).toBe(false);
  });

  it("is loading, not answered, for another account than the one read, from the first render", async () => {
    // USER's settings are answered (beforeEach); the first render comes before the effect reads someone-else's.
    const seen: string[] = [];
    renderHook(() => {
      const load = useHydrateNotifPrefs("someone-else");
      seen.push(load.status);
      return load;
    });
    expect(seen[0]).toBe("loading");
    await act(async () => {});
  });
});

function sampleTypeFor(cat: NotifCategory): string {
  switch (cat) {
    case "messages":
      return "message";
    case "gameReminders":
      return "game_reminder";
    case "gameUpdates":
      return "join_approved";
    case "nearbyGames":
      return "nearby_game";
    case "invitations":
      return "game_invite";
    case "payments":
      return "payment_received";
    case "safety":
      return "moderation";
    case "social":
      return "follow";
    case "marketing":
      return "announcement";
    case "general":
      return "data_export_ready";
  }
}
