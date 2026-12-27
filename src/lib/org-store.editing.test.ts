// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { userErrorMessage } from "./user-error";

/**
 * What the team and trainer editors start from. The form sends nearly every field with each save, so it has to start
 * from what is stored: the copy the app holds can be older.
 */
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  signedIn: true,
  /** What the teams table holds. */
  stored: [] as Record<string, unknown>[],
  listTeams: vi.fn(),
  createTeam: vi.fn(),
  updateTeam: vi.fn(),
  deleteTeam: vi.fn(),
  /** While set, the answer to a read of one page waits for it. */
  hold: null as Promise<void> | null,
  /** While set, a read of one page fails with this. */
  error: null as { message: string } | null,
  /** What the last read of one page can be stopped with. */
  stop: null as AbortSignal | null,
  live: (_payload: unknown): void => {},
}));

vi.mock("./teams.functions", () => ({
  createTeam: h.createTeam,
  updateTeam: h.updateTeam,
  deleteTeam: h.deleteTeam,
  listTeams: h.listTeams,
}));
vi.mock("@/integrations/supabase/client", () => {
  const session = { access_token: "token", user: { id: "u-1" } };
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: h.signedIn ? session : null } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
      channel: () => ({
        on: (_event: string, _filter: unknown, deliver: (payload: unknown) => void) => {
          h.live = deliver;
          return { subscribe: () => ({}) };
        },
      }),
      from: () => {
        const filters: Array<(row: Row) => boolean> = [];
        const read = {
          select: () => read,
          eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), read),
          neq: (column: string, value: unknown) => (filters.push((r) => r[column] !== value), read),
          abortSignal: (signal: AbortSignal) => ((h.stop = signal), read),
          maybeSingle: async () => {
            const row = h.stored.find((r) => filters.every((fits) => fits(r)));
            await h.hold;
            const error = h.signedIn ? h.error : { message: "permission denied for table teams" };
            return error ? { data: null, error } : { data: row ?? null, error: null };
          },
        };
        return read;
      },
    },
  };
});

const page = (over: Row = {}): Row => ({
  id: "t-1",
  owner_id: "u-1",
  kind: "team",
  name: "Night Owls",
  handle: "@owls",
  tagline: "First line",
  staff: [],
  updated_at: "10:00",
  ...over,
});
const newer = page({ tagline: "Second line", updated_at: "10:01" });
const changed = (row: Row, errors: string[] | null = null) =>
  h.live({ eventType: "UPDATE", new: row, errors });

/** The store with the page in it, as in an app that has been open for a while. */
async function loadStore() {
  const store = await import("./org-store");
  await store.hydrateOrgs();
  return store;
}
/** Holds the answers to reads back until the function it returns is called. */
function holdReads() {
  let release = () => {};
  h.hold = new Promise((resolve) => (release = resolve));
  return release;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  vi.useRealTimers();
  h.signedIn = true;
  h.stored = [page()];
  h.listTeams.mockReset().mockImplementation(async () => h.stored);
  h.updateTeam.mockReset();
  h.hold = null;
  h.error = null;
  h.stop = null;
  vi.resetModules();
});

describe("ensureOrgForEditing", () => {
  it.each([
    ["first", 0, 1],
    ["second", 1, 0],
  ])("waits for both saves of a page when the %s is answered first", async (_, early, late) => {
    const { updateOrg, ensureOrgForEditing } = await loadStore();
    const answers: Array<(row: Row) => void> = [];
    h.updateTeam.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    void updateOrg("t-1", { tagline: "One" });
    void updateOrg("t-1", { tagline: "Second line" });
    h.stored = [newer];
    answers[early]!(newer);
    await settle();

    const opened = vi.fn();
    const opening = ensureOrgForEditing("t-1").finally(opened);
    await settle();
    expect(opened).not.toHaveBeenCalled();

    answers[late]!(newer);
    expect(await opening).toMatchObject({ tagline: "Second line" });
  });

  it("waits for a save that starts only after the one under way", async () => {
    const { updateOrg, ensureOrgForEditing } = await loadStore();
    const answers: Array<(row: Row) => void> = [];
    h.updateTeam.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    // As the autosave sends what was typed during a save: a few steps after that save is answered.
    void updateOrg("t-1", { tagline: "One" }).then(async () => {
      for (let step = 0; step < 50; step++) await Promise.resolve();
      await updateOrg("t-1", { tagline: "Second line" });
    });

    const opening = ensureOrgForEditing("t-1");
    answers[0]!(page({ tagline: "One" }));
    await settle();
    h.stored = [newer];
    answers[1]!(newer);
    expect(await opening).toMatchObject({ tagline: "Second line" });
  });

  it("waits for a page that is still being created", async () => {
    const { addOrg, getOrgById, ensureOrgForEditing } = await loadStore();
    let answer = (_row: Row) => {};
    h.createTeam.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    void addOrg({ ...getOrgById("t-1")!, id: "t-2" });

    const opening = ensureOrgForEditing("t-2");
    await settle();
    const created = page({ id: "t-2" });
    h.stored = [page(), created];
    answer(created);
    expect(await opening).toMatchObject({ id: "t-2" });
  });

  it("finds nothing once a page is deleted", async () => {
    const { deleteOrg, getOrgById, ensureOrgForEditing } = await loadStore();
    let answer = () => {};
    h.deleteTeam.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)));
    void deleteOrg("t-1");

    const opening = ensureOrgForEditing("t-1");
    await settle();
    h.stored = [];
    answer();
    expect(await opening).toBeUndefined();
    expect(getOrgById("t-1")).toBeUndefined();
  });

  it.each([
    ["save", 30_000, /still being saved/],
    ["read", 300_000, /^Couldn't open/],
  ])("gives up when a %s gets no answer, but not too early", async (what, ms, sentence) => {
    const { updateOrg, ensureOrgForEditing } = await loadStore();
    if (what === "read") holdReads();
    h.updateTeam.mockReturnValue(new Promise(() => {}));
    if (what === "save") void updateOrg("t-1", { tagline: "Second line" });

    vi.useFakeTimers();
    let shown = "";
    void ensureOrgForEditing("t-1").catch((e) => (shown = userErrorMessage(e, "Couldn't open")));
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(shown).toBe("");
    await vi.advanceTimersByTimeAsync(1);
    expect(shown).toMatch(sentence);
    // It would go on downloading, for nobody.
    if (what === "read") expect(h.stop?.aborted).toBe(true);
  });

  it.each([
    ["it already had", true],
    ["it reads", false],
  ])("opens with the version %s, also when an older copy arrives meanwhile", async (_, had) => {
    const { ensureOrgForEditing } = await loadStore();
    h.stored = [newer];
    if (had) changed(newer);

    const release = holdReads();
    const opening = ensureOrgForEditing("t-1");
    await settle();
    changed(page());
    release();
    expect(await opening).toMatchObject({ tagline: "Second line" });
  });

  it("doesn't bring back a page that is deleted while it is read", async () => {
    const { ensureOrgForEditing, getOrgById } = await loadStore();
    h.stored = [newer];

    const release = holdReads();
    const opening = ensureOrgForEditing("t-1");
    await settle();
    h.live({ eventType: "DELETE", old: { id: "t-1" } });
    release();
    await opening;
    expect(getOrgById("t-1")).toBeUndefined();
  });

  it("isn't misled by a change that brings only what a visitor may read", async () => {
    h.stored = [page({ cover: "https://img.test/old.png" })];
    const { ensureOrgForEditing, getOrgById, getOrgOwnerId } = await loadStore();
    const cover = "https://img.test/new.png";
    h.stored = [{ ...newer, cover }];
    const { owner_id: _owner, staff: _staff, ...visible } = newer;
    changed(visible);
    expect(getOrgById("t-1")).toMatchObject({
      tagline: "Second line",
      cover: "https://img.test/old.png",
    });
    expect(getOrgOwnerId("t-1")).toBe("u-1");
    expect(await ensureOrgForEditing("t-1")).toMatchObject({ cover });
  });

  it("finds nothing when only an incomplete copy is left of a page", async () => {
    const { ensureOrgForEditing } = await loadStore();
    changed(newer, ["Error 413: Payload Too Large"]);
    h.stored = [];
    expect(await ensureOrgForEditing("t-1")).toBeUndefined();
  });

  it("finds a page that the list didn't bring", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    h.listTeams.mockRejectedValue(new Error("Unauthorized: Invalid token"));
    const { ensureOrgForEditing, getOrgById } = await loadStore();
    expect(await ensureOrgForEditing("t-1")).toMatchObject({ tagline: "First line" });
    expect(getOrgById("t-1")).toMatchObject({ tagline: "First line" });
    expect(await ensureOrgForEditing("t-2")).toBeUndefined();
    logged.mockRestore();
  });

  it("finds nothing for a visitor who isn't signed in", async () => {
    h.signedIn = false;
    const { ensureOrgForEditing } = await loadStore();
    expect(await ensureOrgForEditing("t-1")).toBeUndefined();
  });

  it("fails when what is stored can't be read", async () => {
    const { ensureOrgForEditing } = await loadStore();
    h.error = { message: "TypeError: Failed to fetch" };
    await expect(ensureOrgForEditing("t-1")).rejects.toThrow("Failed to fetch");
  });
});
