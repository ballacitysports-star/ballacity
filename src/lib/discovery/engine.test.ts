import { describe, expect, it, vi } from "vitest";
import { FakeDb } from "./fake-db";
import {
  PAGES_PER_STEP,
  STEP_BUDGET_MS,
  TASKS_PER_STEP,
  cancelRun,
  latestRun,
  startRun,
  stepRun,
  type DiscoveryDeps,
} from "./engine.server";
import { osmTasks, searchTasks, areaById } from "./areas";
import type { Extraction, CleanOrg } from "./extract";
import { failureBehind } from "@/lib/error-report";

const T0 = Date.parse("2026-10-21T12:00:00Z");
const USER = "00000000-0000-4000-8000-0000000000aa";
const atlanta = areaById("atlanta")!;

const page = { title: "t", description: "", jsonLd: [], text: "readable text ".repeat(40) };

function org(over: Partial<CleanOrg> = {}): CleanOrg {
  return {
    type: "gym",
    name: "Peach State Hoops",
    city: "Atlanta",
    state: "GA",
    address: "12 Court St",
    website: "https://peachhoops.com",
    sports: ["Basketball"],
    category: "Indoor courts",
    description: null,
    confidence: 0.9,
    ...over,
  };
}
const orgPage = (...orgs: CleanOrg[]): Extraction => ({
  pageKind: "organization",
  orgs,
  dropped: [],
});

function makeDeps(over: Partial<DiscoveryDeps> = {}): DiscoveryDeps {
  return {
    now: () => T0,
    searchEnabled: true,
    searchWeb: vi.fn(async () => []),
    osmLeads: vi.fn(async () => []),
    fetchPage: vi.fn(async (url: string) => ({ ok: true as const, url, page })),
    extract: vi.fn(async () => orgPage(org())),
    isFatalError: (m: string) => m === "fatal",
    ...over,
  };
}

/** A run with no lookups left and the given pages queued. */
async function runWithPages(
  db: FakeDb,
  urls: string[],
  opts: { types?: string[]; maxPages?: number } = {},
) {
  const run = await startRun(db, makeDeps(), {
    userId: USER,
    areaId: "atlanta",
    types: opts.types ?? ["gym", "team", "coach"],
    maxPages: opts.maxPages,
  });
  const row = db.rows("listing_discovery_runs")[0];
  row.tasks = [];
  row.pages = urls.map((url) => ({ url, source: "search", depth: 0 }));
  return run.id;
}

const candidates = (db: FakeDb) => db.rows("listing_candidates");

describe("startRun", () => {
  it("plans a map lookup and a set of searches for every requested type", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps(), {
      userId: USER,
      areaId: "atlanta",
      types: ["gym", "team", "coach"],
    });
    const types = ["gym", "team", "coach"] as const;
    expect(run.tasksLeft).toBe(osmTasks(types).length + searchTasks(atlanta, types).length);
    expect(run.status).toBe("running");
    expect(run.maxPages).toBe(80);
  });

  it("falls back to the map alone when web search is not configured", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps({ searchEnabled: false }), {
      userId: USER,
      areaId: "atlanta",
      types: ["gym", "team"],
    });
    expect(run.tasksLeft).toBe(2);
    expect(run.log.join(" ")).toMatch(/Web search is off/);
  });

  it("allows one run at a time, and replaces one that stopped making progress", async () => {
    const db = new FakeDb();
    await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    await expect(
      startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] }),
    ).rejects.toThrow(/already in progress/);
    // The database stamps rows with the real clock; pin it to the test's.
    db.rows("listing_discovery_runs")[0].updated_at = new Date(T0).toISOString();

    const later = makeDeps({ now: () => T0 + 2 * 3_600_000 });
    await startRun(db, later, { userId: USER, areaId: "atlanta", types: ["gym"] });
    expect(db.rows("listing_discovery_runs").map((r) => r.status)).toEqual(["failed", "running"]);
  });

  it("rejects an unknown area, no types, and clamps the page limit", async () => {
    const db = new FakeDb();
    await expect(
      startRun(db, makeDeps(), { userId: USER, areaId: "mars", types: ["gym"] }),
    ).rejects.toThrow(/Unknown area/);
    await expect(
      startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["referee"] }),
    ).rejects.toThrow(/at least one type/);
    const run = await startRun(db, makeDeps(), {
      userId: USER,
      areaId: "atlanta",
      types: ["gym"],
      maxPages: 9999,
    });
    expect(run.maxPages).toBe(200);
  });
});

describe("stepRun: lookups", () => {
  it("turns map and search results into a de-duplicated queue of sites to read", async () => {
    const db = new FakeDb({
      listing_discovery_pages: [
        {
          url: "https://old.com/",
          host: "old.com",
          outcome: "ok",
          fetched_at: new Date(T0 - 86_400_000).toISOString(),
        },
        {
          url: "https://err.com/",
          host: "err.com",
          outcome: "error",
          fetched_at: new Date(T0 - 86_400_000).toISOString(),
        },
      ],
    });
    const run = await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    const deps = makeDeps({
      osmLeads: vi.fn(async () => [
        { ref: "way/1", website: "https://a.com", hintName: "A Court", hintSport: "basketball" },
        { ref: "way/2", website: "facebook.com/somegym", hintName: null, hintSport: null },
        { ref: "way/3", website: "not a url", hintName: null, hintSport: null },
      ]),
      searchWeb: vi.fn(async () => [
        { url: "https://www.a.com/programs" }, // same site as the map lead
        { url: "https://old.com/" }, // read recently
        { url: "https://err.com/x" }, // failed last time, so try again
        { url: "https://b.com/" },
        { url: "https://yelp.com/biz/x" },
      ]),
    });

    // The map lookup can try several servers, so it has a step to itself.
    const first = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(deps.osmLeads).toHaveBeenCalledTimes(1);
    expect(deps.searchWeb).not.toHaveBeenCalled();
    expect(first.tasksLeft).toBe(run.tasksLeft - 1);
    expect(first.pagesLeft).toBe(1);

    const second = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(deps.searchWeb).toHaveBeenCalledTimes(TASKS_PER_STEP);
    expect(deps.osmLeads).toHaveBeenCalledTimes(1);
    const queued = (db.rows("listing_discovery_runs")[0].pages as { url: string }[]).map(
      (p) => p.url,
    );
    expect(queued).toEqual(["https://a.com/", "https://err.com/x", "https://b.com/"]);
    expect(second.pagesLeft).toBe(3);
    expect(second.tasksLeft).toBe(run.tasksLeft - 1 - TASKS_PER_STEP);
    expect(second.status).toBe("running");
    expect(db.rows("listing_discovery_runs")[0].lock_until).toBeNull();
  });

  it("records a failed lookup and carries on", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    const deps = makeDeps({
      osmLeads: vi.fn(async () => {
        throw new Error("The OpenStreetMap servers are busy or down (overpass-api.de: HTTP 522).");
      }),
      searchWeb: vi.fn(async () => [{ url: "https://c.com" }]),
    });
    const first = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(first.stats.errors).toBe(1);
    expect(first.log.join(" ")).toMatch(
      /Map lookup failed: The OpenStreetMap servers are busy or down/,
    );
    expect(first.status).toBe("running");

    const second = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(second.pagesLeft).toBe(1);
    expect(second.status).toBe("running");
  });
});

describe("stepRun: a run that found nothing", () => {
  it("ends as failed, with a plain reason, when every lookup failed", async () => {
    const db = new FakeDb();
    const noSearch = makeDeps({ searchEnabled: false });
    const run = await startRun(db, noSearch, {
      userId: USER,
      areaId: "atlanta",
      types: ["gym", "team"],
    });
    const deps = makeDeps({
      searchEnabled: false,
      osmLeads: vi.fn(async () => {
        throw new Error("The OpenStreetMap servers are busy or down.");
      }),
    });
    const first = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(first.status).toBe("running");
    const last = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(last.status).toBe("failed");
    expect(last.error).toMatch(/map servers could not be reached and web search is off/);
    expect(last.error).toMatch(/FIRECRAWL_API_KEY/);
    expect(last.finishedAt).not.toBeNull();
    expect(last.stats).toMatchObject({ errors: 2, leads: 0, pagesRead: 0 });
  });

  it("gives a different reason when web search was on", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    db.rows("listing_discovery_runs")[0].tasks = [
      { kind: "search", type: "gym", q: "gym Atlanta GA" },
    ];
    const deps = makeDeps({
      searchWeb: vi.fn(async () => {
        throw new Error("Web search failed (HTTP 401).");
      }),
    });
    const out = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(out.status).toBe("failed");
    expect(out.error).toBe(
      "Every lookup failed, so there was nothing to read. Try again in a few minutes.",
    );
  });

  it("is simply done, with a note, when the lookups worked but found no sites", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    db.rows("listing_discovery_runs")[0].tasks = [
      { kind: "search", type: "gym", q: "gym Atlanta GA" },
    ];
    const out = await stepRun(db, makeDeps(), { runId: run.id, userId: USER });
    expect(out.status).toBe("done");
    expect(out.error).toBeNull();
    expect(out.log.join(" ")).toMatch(/No sites to read/);
  });

  it("is not failed when some lookups failed but others found sites", async () => {
    const db = new FakeDb();
    const run = await startRun(db, makeDeps(), { userId: USER, areaId: "atlanta", types: ["gym"] });
    db.rows("listing_discovery_runs")[0].tasks = [
      { kind: "osm", type: "gym" },
      { kind: "search", type: "gym", q: "gym Atlanta GA" },
    ];
    const deps = makeDeps({
      osmLeads: vi.fn(async () => {
        throw new Error("down");
      }),
      searchWeb: vi.fn(async () => [{ url: "https://a.com" }]),
    });
    await stepRun(db, deps, { runId: run.id, userId: USER });
    const out = await stepRun(db, deps, { runId: run.id, userId: USER });
    expect(out.status).toBe("running");
    expect(out.pagesLeft).toBe(1);
    expect(out.error).toBeNull();
  });
});

describe("stepRun: reading pages", () => {
  it("saves what a page describes as a candidate that waits for a person", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://peachhoops.com/about"]);
    const out = await stepRun(db, makeDeps(), { runId: id, userId: USER });

    expect(candidates(db)).toHaveLength(1);
    expect(candidates(db)[0]).toMatchObject({
      subject_type: "gym",
      name: "Peach State Hoops",
      city: "Atlanta",
      state: "GA",
      source: "search",
      source_url: "https://peachhoops.com/about",
      status: "pending",
      confidence: 0.9,
      duplicate_of: null,
      reject_reason: null,
    });
    expect(out.stats).toMatchObject({ pagesRead: 1, candidates: 1, aiCalls: 1 });
    expect(db.rows("listing_discovery_pages")[0]).toMatchObject({
      host: "peachhoops.com",
      outcome: "ok",
      candidates: 1,
    });
    expect(out.status).toBe("done"); // nothing left to do
  });

  it("does not list an organization we already list, but remembers it", async () => {
    const db = new FakeDb({
      trainer_orgs: [{ id: "g1", name: "Peach State Hoops LLC", city: "Atlanta", website: null }],
    });
    const id = await runWithPages(db, ["https://peachhoops.com/"]);
    const out = await stepRun(db, makeDeps(), { runId: id, userId: USER });
    expect(candidates(db)).toHaveLength(1);
    expect(candidates(db)[0]).toMatchObject({
      status: "rejected",
      reject_reason: "Already listed: Peach State Hoops LLC",
    });
    expect(out.stats.candidates).toBe(0);
    expect(out.stats.duplicates).toBe(1);
  });

  it("matches trainers against trainers and teams against teams", async () => {
    const db = new FakeDb({
      teams: [
        { id: "t1", name: "Coach Dre Training", city: "Atlanta", kind: "team" },
        { id: "t2", name: "Atlanta Elite Basketball", city: "Atlanta", kind: "coach" },
      ],
    });
    const id = await runWithPages(db, ["https://dre.com/", "https://elite.com/"]);
    const extract = vi
      .fn()
      .mockResolvedValueOnce(
        orgPage(
          org({
            type: "coach",
            name: "Coach Dre Training",
            address: null,
            website: "https://dre.com",
          }),
        ),
      )
      .mockResolvedValueOnce(
        orgPage(
          org({
            type: "team",
            name: "Atlanta Elite Basketball",
            address: null,
            website: "https://elite.com",
          }),
        ),
      );
    await stepRun(db, makeDeps({ extract }), { runId: id, userId: USER });
    // Same names, but in the other kind of listing, so neither counts as already listed.
    expect(candidates(db).map((c) => c.status)).toEqual(["pending", "pending"]);
  });

  it("warns about a likely repeat instead of hiding it", async () => {
    const db = new FakeDb({
      trainer_orgs: [
        { id: "g1", name: "Peach State Hoops Academy", city: "Atlanta", website: null },
      ],
    });
    const id = await runWithPages(db, ["https://peachhoops.com/"]);
    await stepRun(db, makeDeps(), { runId: id, userId: USER });
    const c = candidates(db)[0];
    expect(c.status).toBe("pending");
    expect(c.duplicate_of).toMatchObject({
      kind: "gym",
      id: "g1",
      name: "Peach State Hoops Academy",
    });
  });

  it("finds an organization once even when two pages describe it", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/", "https://b.com/"]);
    const out = await stepRun(db, makeDeps(), { runId: id, userId: USER });
    expect(candidates(db)).toHaveLength(1);
    expect(out.stats).toMatchObject({ candidates: 1, duplicates: 1 });
  });

  it("keeps a rejected find rejected when a later run finds it again", async () => {
    const db = new FakeDb();
    const first = await runWithPages(db, ["https://a.com/"]);
    await stepRun(db, makeDeps(), { runId: first, userId: USER });
    candidates(db)[0].status = "rejected";

    db.rows("listing_discovery_runs")[0].status = "done";
    const again = await runWithPages(db, ["https://other-site.com/"]);
    db.rows("listing_discovery_runs")[1].tasks = [];
    await stepRun(db, makeDeps(), { runId: again, userId: USER });
    expect(candidates(db)).toHaveLength(1);
    expect(candidates(db)[0].status).toBe("rejected");
  });

  it("follows a directory page to each listed site once, and no deeper", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://guide.com/best-gyms"]);
    const directory = (...sites: [string, string][]): Extraction => ({
      pageKind: "directory",
      orgs: sites.map(([name, website]) => org({ name, website })),
      dropped: [],
    });
    const extract = vi
      .fn()
      // The guide lists two sites…
      .mockResolvedValueOnce(directory(["One", "https://one.com"], ["Two", "https://two.com"]))
      // …and the first of them is itself a directory pointing at a third.
      .mockResolvedValueOnce(directory(["Three", "https://three.com"]));
    const out = await stepRun(db, makeDeps({ extract }), { runId: id, userId: USER });

    expect(candidates(db)).toHaveLength(0); // nothing is taken from a directory itself
    const queued = db.rows("listing_discovery_runs")[0].pages as {
      url: string;
      depth: number;
      hint: { name: string };
    }[];
    // One was read this step; Two is still waiting; Three was never queued.
    expect(queued.map((p) => [p.url, p.depth, p.hint.name])).toEqual([
      ["https://two.com/", 1, "Two"],
    ]);
    expect(out.stats.leads).toBe(2);
    expect(out.status).toBe("running");
  });

  it("skips pages it may not or cannot read, retrying only real failures later", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://closed.com/", "https://down.com/"]);
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "blocked by robots.txt" })
      .mockResolvedValueOnce({ ok: false, reason: "HTTP 503" });
    const out = await stepRun(db, makeDeps({ fetchPage }), { runId: id, userId: USER });
    expect(out.stats.pagesSkipped).toBe(2);
    expect(out.log.join(" ")).toMatch(/closed.com: skipped \(blocked by robots.txt\)/);
    expect(db.rows("listing_discovery_pages").map((p) => [p.host, p.outcome])).toEqual([
      ["closed.com", "skipped"],
      ["down.com", "error"],
    ]);
  });

  it("stops at the page limit and says so", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/", "https://b.com/", "https://c.com/"], {
      maxPages: 1,
    });
    const out = await stepRun(db, makeDeps({ extract: vi.fn(async () => orgPage(org())) }), {
      runId: id,
      userId: USER,
    });
    expect(out.status).toBe("done");
    expect(out.pagesDone).toBe(1);
    expect(out.pagesLeft).toBe(0);
    expect(out.log.join(" ")).toMatch(/Stopped at the page limit/);
  });

  it("reads at most a couple of pages per step, and stops early when the step runs long", async () => {
    const db = new FakeDb();
    const urls = ["https://a.com/", "https://b.com/", "https://c.com/", "https://d.com/"];
    const id = await runWithPages(db, urls);
    const out = await stepRun(db, makeDeps(), { runId: id, userId: USER });
    expect(out.pagesDone).toBe(PAGES_PER_STEP);
    expect(out.status).toBe("running");

    const db2 = new FakeDb();
    const id2 = await runWithPages(db2, urls);
    let t = T0;
    const slow = makeDeps({ now: () => (t += STEP_BUDGET_MS * 0.6) });
    const out2 = await stepRun(db2, slow, { runId: id2, userId: USER });
    expect(out2.pagesDone).toBe(1);
  });

  it("stops the whole run on an error that would repeat, and keeps the page for next time", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/", "https://b.com/"]);
    const extract = vi.fn().mockRejectedValue(new Error("fatal"));
    const out = await stepRun(db, makeDeps({ extract }), { runId: id, userId: USER });
    expect(out.status).toBe("failed");
    expect(out.error).toBe("fatal");
    expect(out.pagesLeft).toBe(2);
    expect(out.pagesDone).toBe(0);
  });

  it("counts an ordinary read failure and moves on", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/", "https://b.com/"]);
    const extract = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider hiccup"))
      .mockResolvedValueOnce(orgPage(org()));
    const out = await stepRun(db, makeDeps({ extract }), { runId: id, userId: USER });
    expect(out.stats).toMatchObject({ errors: 1, candidates: 1 });
    expect(db.rows("listing_discovery_pages").map((p) => p.outcome)).toEqual(["error", "ok"]);
  });
});

describe("stepRun: locking and stopping", () => {
  it("does nothing while another step holds the run", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/"]);
    db.rows("listing_discovery_runs")[0].lock_until = new Date(T0 + 60_000).toISOString();
    const deps = makeDeps();
    const out = await stepRun(db, deps, { runId: id, userId: USER });
    expect(out.busy).toBe(true);
    expect(deps.fetchPage).not.toHaveBeenCalled();

    db.rows("listing_discovery_runs")[0].lock_until = new Date(T0 - 1).toISOString();
    const free = await stepRun(db, deps, { runId: id, userId: USER });
    expect(free.busy).toBe(false);
    expect(deps.fetchPage).toHaveBeenCalledTimes(1);
  });

  it("stays stopped when stopped from another tab mid-step", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/", "https://b.com/", "https://c.com/"]);
    const fetchPage = vi.fn(async (url: string) => {
      await cancelRun(db, id, T0);
      return { ok: true as const, url, page };
    });
    const out = await stepRun(db, makeDeps({ fetchPage }), { runId: id, userId: USER });
    expect(out.status).toBe("cancelled");
    expect(db.rows("listing_discovery_runs")[0].status).toBe("cancelled");
  });

  it("reports a stopped run without doing work, and rejects an unknown one", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://a.com/"]);
    await cancelRun(db, id, T0);
    const deps = makeDeps();
    const out = await stepRun(db, deps, { runId: id, userId: USER });
    expect(out.status).toBe("cancelled");
    expect(out.busy).toBe(false);
    expect(deps.fetchPage).not.toHaveBeenCalled();
    await expect(
      stepRun(db, deps, { runId: "00000000-0000-4000-8000-00000000ffff", userId: USER }),
    ).rejects.toThrow(/no longer exists/);
  });
});

describe("rendering through Firecrawl is only allowed while a step has time", () => {
  it("allows it for the first page of a step and refuses it once the step is running long", async () => {
    const db = new FakeDb();
    const id = await runWithPages(db, ["https://one.com/", "https://two.com/"]);
    const calls: boolean[] = [];
    let t = T0;
    const fetchPage = vi.fn(async (url: string, opts?: { allowRender?: boolean }) => {
      calls.push(opts?.allowRender !== false);
      t += 10_000; // each page takes ten seconds
      return { ok: true as const, url, page };
    });
    const deps = makeDeps({ now: () => t, fetchPage: fetchPage as never });
    await stepRun(db, deps, { runId: id, userId: USER });
    // 25s budget: the first page starts with 25s left (renders), the second with 15s (does not).
    expect(calls).toEqual([true, false]);
  });
});

describe("a failed read stops the run or the request instead of acting on an empty answer", () => {
  const DOWN = { message: 'relation "x" does not exist', code: "42P01" };
  const RUNNING_READ_FAILED =
    "Couldn't check for a discovery run in progress, so nothing was started. Please try again.";
  const STALE_RUN_FAILED =
    "Couldn't close the discovery run that stopped making progress, so nothing was started. Please try again.";
  const RUN_READ_FAILED = "Couldn't load the discovery run. Please try again.";
  const LOCK_FAILED =
    "Couldn't check this discovery run, so no step was taken. Resume to try again.";
  const STEP_READ_FAILED =
    "Couldn't check what discovery has already seen, so this step stopped. Resume to try again.";

  async function rejection(p: Promise<unknown>): Promise<Error> {
    try {
      await p;
    } catch (e) {
      return e as Error;
    }
    throw new Error("expected a rejection");
  }
  /** Words for staff, with the database's failure kept behind them for the error report. */
  function expectWords(e: Error, words: string) {
    expect(e.message).toBe(words);
    expect(e.message).not.toMatch(/relation|does not exist|42P01/);
    expect(failureBehind(e)).toBe(DOWN);
  }
  const runRow = (db: FakeDb) => db.rows("listing_discovery_runs")[0];
  const start = (db: FakeDb, deps = makeDeps()) =>
    startRun(db, deps, { userId: USER, areaId: "atlanta", types: ["gym"] });

  describe("startRun", () => {
    it("starts nothing when it can't check for a run in progress", async () => {
      const db = new FakeDb();
      db.fail("listing_discovery_runs", "select", DOWN);
      expectWords(await rejection(start(db)), RUNNING_READ_FAILED);
      expect(db.rows("listing_discovery_runs")).toEqual([]);
    });

    it("starts nothing when it can't close a run that stopped making progress", async () => {
      const db = new FakeDb();
      await start(db);
      runRow(db).updated_at = new Date(T0).toISOString();
      db.fail("listing_discovery_runs", "update", DOWN);
      const later = makeDeps({ now: () => T0 + 2 * 3_600_000 });
      expectWords(await rejection(start(db, later)), STALE_RUN_FAILED);
      expect(db.rows("listing_discovery_runs").map((r) => r.status)).toEqual(["running"]);
    });
  });

  describe("latestRun", () => {
    it("answers the newest run, or null when there is none", async () => {
      const db = new FakeDb();
      expect(await latestRun(db)).toBeNull();
      const run = await start(db);
      expect((await latestRun(db))?.id).toBe(run.id);
    });

    it('throws instead of answering "no run"', async () => {
      const db = new FakeDb();
      await start(db);
      db.fail("listing_discovery_runs", "select", DOWN);
      expectWords(await rejection(latestRun(db)), RUN_READ_FAILED);
    });
  });

  describe("stepRun", () => {
    it("takes no step when the lock can't be claimed, instead of reporting it busy", async () => {
      const db = new FakeDb();
      const id = await runWithPages(db, ["https://a.com/"]);
      const before = structuredClone(runRow(db));
      db.fail("listing_discovery_runs", "update", DOWN);
      const deps = makeDeps();
      expectWords(await rejection(stepRun(db, deps, { runId: id, userId: USER })), LOCK_FAILED);
      expect(deps.fetchPage).not.toHaveBeenCalled();
      expect(runRow(db)).toEqual(before);
    });

    it("does not call a run that can't be read gone or busy", async () => {
      const db = new FakeDb();
      const id = await runWithPages(db, ["https://a.com/"]);
      runRow(db).lock_until = new Date(T0 + 60_000).toISOString();
      db.fail("listing_discovery_runs", "select", DOWN);
      expectWords(
        await rejection(stepRun(db, makeDeps(), { runId: id, userId: USER })),
        LOCK_FAILED,
      );
    });

    it.each(["teams", "trainer_orgs", "listing_candidates"])(
      "reads no page and saves nothing when what is already listed can't be read (%s)",
      async (table) => {
        const db = new FakeDb({
          trainer_orgs: [
            { id: "g1", name: "Peach State Hoops LLC", city: "Atlanta", website: null },
          ],
        });
        const id = await runWithPages(db, ["https://peachhoops.com/"]);
        const before = structuredClone(runRow(db));
        const heal = db.fail(table, "select", DOWN);
        const deps = makeDeps();
        expectWords(
          await rejection(stepRun(db, deps, { runId: id, userId: USER })),
          STEP_READ_FAILED,
        );
        expect(deps.fetchPage).not.toHaveBeenCalled();
        expect(candidates(db)).toEqual([]);
        expect(db.rows("listing_discovery_pages")).toEqual([]);
        // The run is where it was, with its lock let go, so Resume starts the step again.
        expect(runRow(db)).toEqual(before);

        heal();
        await stepRun(db, deps, { runId: id, userId: USER });
        expect(candidates(db)).toHaveLength(1);
        expect(candidates(db)[0]).toMatchObject({
          status: "rejected",
          reject_reason: "Already listed: Peach State Hoops LLC",
        });
      },
    );

    it("queues nothing and keeps the lookup when the sites read lately can't be checked", async () => {
      const db = new FakeDb();
      const run = await start(db);
      const before = structuredClone(runRow(db));
      const heal = db.fail("listing_discovery_pages", "select", DOWN);
      const deps = makeDeps({
        osmLeads: vi.fn(async () => [
          { ref: "way/1", website: "https://a.com", hintName: null, hintSport: null },
        ]),
      });
      expectWords(
        await rejection(stepRun(db, deps, { runId: run.id, userId: USER })),
        STEP_READ_FAILED,
      );
      // Not counted as a failed lookup, and the lookup is still to do.
      expect(runRow(db)).toEqual(before);

      heal();
      const out = await stepRun(db, deps, { runId: run.id, userId: USER });
      expect(out.tasksLeft).toBe(run.tasksLeft - 1);
      expect(out.pagesLeft).toBe(1);
      expect(out.stats.errors).toBe(0);
    });

    it("keeps a directory page queued when the sites it lists can't be checked", async () => {
      const db = new FakeDb();
      const id = await runWithPages(db, ["https://guide.com/best-gyms"]);
      const before = structuredClone(runRow(db));
      db.fail("listing_discovery_pages", "select", DOWN);
      const extract = vi.fn(async () => ({
        pageKind: "directory" as const,
        orgs: [org({ name: "One", website: "https://one.com" })],
        dropped: [],
      }));
      expectWords(
        await rejection(stepRun(db, makeDeps({ extract }), { runId: id, userId: USER })),
        STEP_READ_FAILED,
      );
      expect(runRow(db)).toEqual(before);
      expect(db.rows("listing_discovery_pages")).toEqual([]);
    });

    it("saves no find twice when a read fails after an earlier page in the step saved one", async () => {
      const db = new FakeDb();
      const id = await runWithPages(db, ["https://a.com/", "https://guide.com/list"]);
      const before = structuredClone(runRow(db));
      // Only the directory page checks which sites were read lately.
      const heal = db.fail("listing_discovery_pages", "select", DOWN);
      const extract = vi.fn(async (input: { pageUrl: string }) =>
        input.pageUrl.includes("guide.com")
          ? {
              pageKind: "directory" as const,
              orgs: [org({ name: "One", website: "https://one.com" })],
              dropped: [],
            }
          : orgPage(org()),
      );
      const deps = makeDeps({ extract });
      expectWords(
        await rejection(stepRun(db, deps, { runId: id, userId: USER })),
        STEP_READ_FAILED,
      );
      // The first page's find is saved, but the run's place is not.
      expect(candidates(db)).toHaveLength(1);
      expect(runRow(db)).toEqual(before);

      heal();
      const out = await stepRun(db, deps, { runId: id, userId: USER });
      expect(candidates(db)).toHaveLength(1);
      expect(db.rows("listing_discovery_pages").map((r) => r.url)).toEqual([
        "https://a.com/",
        "https://guide.com/list",
      ]);
      expect(out.pagesLeft).toBe(1);
    });

    it("keeps the words when the lock can't be let go either, and the lock runs out", async () => {
      const db = new FakeDb();
      const run = await start(db);
      const lead = { ref: "way/1", website: "https://a.com", hintName: null, hintSport: null };
      const heals: (() => void)[] = [];
      const osmLeads = vi
        .fn(async () => [lead])
        .mockImplementationOnce(async () => {
          heals.push(
            db.fail("listing_discovery_runs", "update", { message: "lock release failed" }),
            db.fail("listing_discovery_pages", "select", DOWN),
          );
          return [lead];
        });
      expectWords(
        await rejection(stepRun(db, makeDeps({ osmLeads }), { runId: run.id, userId: USER })),
        STEP_READ_FAILED,
      );
      const lockUntil = runRow(db).lock_until as string;
      expect(Date.parse(lockUntil)).toBeGreaterThan(T0);

      heals.forEach((heal) => heal());
      const held = await stepRun(db, makeDeps({ osmLeads }), { runId: run.id, userId: USER });
      expect(held.busy).toBe(true);
      expect(held.tasksLeft).toBe(run.tasksLeft);
      const later = makeDeps({ osmLeads, now: () => Date.parse(lockUntil) + 1 });
      const out = await stepRun(db, later, { runId: run.id, userId: USER });
      expect(out.busy).toBe(false);
      expect(out.tasksLeft).toBe(run.tasksLeft - 1);
    });

    it("does not show a run stopped mid-step as running when it can't be read again", async () => {
      const db = new FakeDb();
      const id = await runWithPages(db, ["https://a.com/"]);
      const fetchPage = vi.fn(async (url: string) => {
        await cancelRun(db, id, T0);
        db.fail("listing_discovery_runs", "select", DOWN);
        return { ok: true as const, url, page };
      });
      expectWords(
        await rejection(stepRun(db, makeDeps({ fetchPage }), { runId: id, userId: USER })),
        RUN_READ_FAILED,
      );
      expect(runRow(db).status).toBe("cancelled");
    });
  });
});
