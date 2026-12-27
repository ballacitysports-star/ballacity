// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  updateTeam: vi.fn(),
  /** While set, the answer to a read of one page waits for it. */
  hold: null as Promise<void> | null,
  /** While set, a read of one page fails with this. */
  error: null as { message: string } | null,
  live: (_payload: unknown): void => {},
}));

vi.mock("./teams.functions", () => ({
  createTeam: vi.fn(),
  updateTeam: h.updateTeam,
  deleteTeam: vi.fn(),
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
  h.signedIn = true;
  h.stored = [page()];
  h.listTeams.mockReset().mockImplementation(async () => h.stored);
  h.updateTeam.mockReset();
  h.hold = null;
  h.error = null;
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

  it("opens with what was stored when it asked, also when an older copy arrives meanwhile", async () => {
    const { ensureOrgForEditing } = await loadStore();
    h.stored = [newer];
    changed(newer);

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
