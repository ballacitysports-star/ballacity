// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const listListings = vi.fn(async (_: unknown) => ({ total: 1, rows: [game] }));
const updateListing = vi.fn(async (_: unknown) => ({ ok: true, changed: ["title"] }));
const moderate = vi.fn(async (_: unknown) => ({ ok: true }));

const game = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Friday Run",
  sport: "Basketball",
  date: "2099-10-20T18:00:00+00:00",
  ends_at: null,
  location: "Rucker Park",
  neighborhood: "Harlem",
  host_id: "h1",
  joined: 4,
  max_players: 10,
  joins_closed: false,
  hidden_at: null,
  owner_name: "Sam",
};

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin-listings.functions", () => ({
  superadminListListings: (a: unknown) => listListings(a),
  superadminUpdateListing: (a: unknown) => updateListing(a),
}));
vi.mock("@/lib/superadmin.functions", () => ({ superadminModerate: (a: unknown) => moderate(a) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { LiveListingsTab } from "./LiveListingsTab";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // Drops any queued once-answer a failing test left behind.
  listListings.mockReset();
  listListings.mockImplementation(async () => ({ total: 1, rows: [game] }));
  onlineManager.setOnline(true);
});

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <LiveListingsTab />
    </QueryClientProvider>,
  );
  return qc;
}

describe("LiveListingsTab", () => {
  it("lists live games with status, host and a link to the live page", async () => {
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText(/Host: Sam/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /View live/ }).getAttribute("href")).toBe(
      `/games/${game.id}`,
    );
    expect(listListings).toHaveBeenCalledWith({
      data: expect.objectContaining({ section: "games", visibility: "visible" }),
    });
  });

  it("names the day of an all-day game, without a clock time", async () => {
    const allDay = { ...game, date: "2099-10-20T04:00:00+00:00", all_day: true };
    listListings.mockResolvedValue({ total: 1, rows: [allDay] });
    renderTab();
    expect(await screen.findByText(/Tue, Oct 20 \(all day\)/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d:\d\d/);
  });

  it("hides one listing through the audited moderation action", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Hide" }));
    await waitFor(() => expect(moderate).toHaveBeenCalledTimes(1));
    expect(moderate.mock.calls[0][0]).toEqual({
      data: { kind: "games", id: game.id, action: "hide", reason: "Live listings tab" },
    });
  });

  it("sends only the fields the admin changed, never an untouched date", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }));
    const title = await screen.findByDisplayValue("Friday Run");
    fireEvent.change(title, { target: { value: "Friday Night Run" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updateListing).toHaveBeenCalledTimes(1));
    expect(updateListing.mock.calls[0][0]).toEqual({
      data: {
        section: "games",
        id: game.id,
        patch: { title: "Friday Night Run" },
        reason: undefined,
      },
    });
  });

  it("blocks saving an invalid player count", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }));
    fireEvent.change(await screen.findByDisplayValue("10"), { target: { value: "0" } });
    expect(await screen.findByText("At least 1 player")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("LiveListingsTab tryouts and availability", () => {
  it("badges a held tryout and approves it through the moderation action", async () => {
    listListings.mockResolvedValue({
      total: 1,
      rows: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          kind: "tryout",
          title: "Fall Tryouts",
          event_date: "2099-11-01T18:00:00Z",
          moderation_status: "held",
          hidden_at: null,
          owner_name: "Hawks",
        },
      ],
    } as never);
    renderTab();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Tryouts & camps/ }));
    expect(await screen.findByText("Held for review")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(moderate).toHaveBeenCalledTimes(1));
    expect(moderate.mock.calls[0][0]).toEqual({
      data: {
        kind: "posts",
        id: "22222222-2222-4222-8222-222222222222",
        action: "approve_text",
        reason: "Live listings tab",
      },
    });
  });

  it("shows availability levels per sport and intent", async () => {
    listListings.mockResolvedValue({
      total: 1,
      rows: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          user_id: "u1",
          sports: ["Basketball", "Soccer"],
          skill_level: "Rec League",
          skill_levels: { Basketball: "Rec League · High School" },
          looking_for: ["guest", "tryout"],
          status: "open",
          city: "Austin",
          hidden_at: null,
          owner_name: "Jo",
        },
      ],
    } as never);
    renderTab();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Player availability/ }));
    expect(await screen.findByText("Basketball (Rec League · High School), Soccer")).toBeTruthy();
    expect(screen.getByText(/Guest player & Trying out · Austin/)).toBeTruthy();
  });
});

type Answer = { total: number; rows: unknown[] };
/** A read that answers only when the test says so. */
function deferred() {
  let resolve!: (v: Answer) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Answer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise: promise as never, resolve, reject };
}

const isDisabled = (name: string | RegExp) =>
  (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
const COUNT = /^\d+ listings?$/;

/**
 * A failed read says so and offers "Try again"; it never reads as "No listings match." and "0 listings". Rows from
 * an earlier filter or page stay on screen while the next read runs, but dimmed and with nothing on them that acts.
 */
describe("LiveListingsTab when a read fails or has not answered", () => {
  it("shows an error with Try again when the read fails, not an empty list", async () => {
    listListings.mockRejectedValue(new Error("boom"));
    renderTab();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load listings.");
    expect(alert.textContent).toContain("It's usually temporary — try again in a moment.");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(document.body.textContent).not.toContain("boom");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the rows", async () => {
    const next = deferred();
    listListings.mockRejectedValueOnce(new Error("boom")).mockReturnValueOnce(next.promise);
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("No listings match.")).toBeNull();
    next.resolve({ total: 1, rows: [game] });
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    expect(screen.getByText("1 listing")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(listListings).toHaveBeenCalledTimes(2);
  });

  it("keeps the rows on screen, with no alert, when a later refresh fails", async () => {
    listListings
      .mockResolvedValueOnce({ total: 1, rows: [game] })
      .mockRejectedValueOnce(new Error("boom"));
    const qc = renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    // React Query tells the tab on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-listings"] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(listListings).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(["superadmin-listings", "games", "visible", "", 0])?.status).toBe(
      "error",
    );
    expect(screen.getByText("Friday Run")).toBeTruthy();
    expect(screen.getByText("1 listing")).toBeTruthy();
    expect(isDisabled("Hide")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Couldn't load listings/)).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("shows Loading, and no empty line or count, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const qc = renderTab();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the tab must not take that for
    // an answer.
    expect(qc.getQueryState(["superadmin-listings", "games", "visible", "", 0])?.fetchStatus).toBe(
      "paused",
    );
    expect(listListings).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
  });

  it("keeps the previous filter's rows dimmed and inert while the next read runs, then shows the answer", async () => {
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    const next = deferred();
    listListings.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    await waitFor(() =>
      expect(listListings).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ section: "games", visibility: "hidden" }),
      }),
    );
    const list = screen.getByText("Friday Run").closest("ul")!;
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(list.className).toContain("opacity-60");
    expect(isDisabled("Hide")).toBe(true);
    expect(isDisabled(/Edit/)).toBe(true);
    // The live page is only a link; it stays.
    expect(screen.getByRole("link", { name: /View live/ })).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    next.resolve({
      total: 1,
      rows: [
        {
          ...game,
          id: "44444444-4444-4444-8444-444444444444",
          title: "Saturday Run",
          hidden_at: "2099-10-01T00:00:00Z",
        },
      ],
    });
    expect(await screen.findByText("Saturday Run")).toBeTruthy();
    expect(screen.queryByText("Friday Run")).toBeNull();
    const answered = screen.getByText("Saturday Run").closest("ul")!;
    expect(answered.getAttribute("aria-busy")).toBeNull();
    expect(answered.className).not.toContain("opacity-60");
    expect(isDisabled("Unhide")).toBe(false);
    expect(isDisabled(/Edit/)).toBe(false);
    expect(screen.getByText("1 listing")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("shows the error, not the previous filter's rows or an empty list, when the next read fails", async () => {
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    const next = deferred();
    listListings.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    expect(isDisabled("Hide")).toBe(true);
    next.reject(new Error("boom"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load listings.");
    expect(screen.queryByText("Friday Run")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("says No listings match. only from an answer, not while the next filter loads", async () => {
    listListings.mockResolvedValueOnce({ total: 0, rows: [] });
    renderTab();
    expect(await screen.findByText("No listings match.")).toBeTruthy();
    expect(screen.getByText("0 listings")).toBeTruthy();
    const next = deferred();
    listListings.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    await waitFor(() => expect(screen.queryByText("No listings match.")).toBeNull());
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(COUNT)).toBeNull();
    next.resolve({ total: 0, rows: [] });
    expect(await screen.findByText("No listings match.")).toBeTruthy();
    expect(screen.getByText("0 listings")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("never draws one section's rows under another while the new section loads", async () => {
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    listListings.mockReturnValueOnce(deferred().promise);
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Tryouts & camps/ }));
    await waitFor(() =>
      expect(listListings).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ section: "tryouts" }),
      }),
    );
    expect(screen.queryByText("Friday Run")).toBeNull();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops one section's placeholder rows when another section is picked before they answer", async () => {
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    listListings.mockReturnValueOnce(deferred().promise).mockReturnValueOnce(deferred().promise);
    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));
    await waitFor(() => expect(isDisabled("Hide")).toBe(true));
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Tryouts & camps/ }));
    await waitFor(() =>
      expect(listListings).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ section: "tryouts" }),
      }),
    );
    expect(screen.queryByText("Friday Run")).toBeNull();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
    expect(screen.queryByText("No listings match.")).toBeNull();
    expect(screen.queryByText(COUNT)).toBeNull();
  });

  it("disables Approve, Edit and Hide on a page's rows while the next page loads", async () => {
    const held = {
      id: "22222222-2222-4222-8222-222222222222",
      kind: "tryout",
      title: "Fall Tryouts",
      event_date: "2099-11-01T18:00:00Z",
      moderation_status: "held",
      hidden_at: null,
      owner_name: "Hawks",
    };
    const page2 = deferred();
    listListings.mockImplementation((async ({
      data,
    }: {
      data: { section: string; offset: number };
    }) =>
      data.section !== "tryouts"
        ? { total: 1, rows: [game] }
        : data.offset === 0
          ? { total: 30, rows: [held] }
          : page2.promise) as never);
    renderTab();
    expect(await screen.findByText("Friday Run")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Tryouts & camps/ }));
    expect(await screen.findByText("Fall Tryouts")).toBeTruthy();
    expect(screen.getByText("30 listings")).toBeTruthy();
    expect(isDisabled("Approve")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    // No page count from the previous page's total while this page loads.
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.getByText("Fall Tryouts")).toBeTruthy();
    for (const name of ["Approve", /Edit/, "Hide"]) expect(isDisabled(name)).toBe(true);
    expect(screen.getByText("Loading…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(moderate).not.toHaveBeenCalled();

    page2.resolve({
      total: 30,
      rows: [{ ...held, id: "55555555-5555-4555-8555-555555555555", title: "Winter Camp" }],
    });
    expect(await screen.findByText("Winter Camp")).toBeTruthy();
    for (const name of ["Approve", /Edit/, "Hide"]) expect(isDisabled(name)).toBe(false);
    expect(screen.getByText("30 listings")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
  });
});

const offsets = () =>
  listListings.mock.calls.map(([a]) => (a as { data: { offset: number } }).data.offset);
/** The tab's search box settles (300 ms after it mounts) and sets the first page: let it, before paging. */
const searchSettles = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
/** Whether `text` was ever put on screen from now on, even for one render. */
function watchFor(text: string) {
  let seen = false;
  const observer = new MutationObserver((records) => {
    for (const r of records)
      for (const node of r.addedNodes) if (node.textContent?.includes(text)) seen = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => {
    observer.disconnect();
    return seen || !!document.body.textContent?.includes(text);
  };
}

/**
 * The pager counts only from an answer. While a page's rows are placeholder from the previous filter or page, Previous
 * and Next are off and no page count is given. An answer that leaves the page past the last page (a listing was hidden
 * from the last page, say) moves to the last page rather than show an empty page reading "No listings match."; a
 * failed read does not move it.
 */
describe("LiveListingsTab pager", () => {
  /** `total()` games; each page answers one game naming its offset. */
  function gamesOf(total: () => number) {
    listListings.mockImplementation((async ({ data }: { data: { offset: number } }) => ({
      total: total(),
      rows:
        data.offset < total()
          ? [{ ...game, id: `game-${data.offset}`, title: `Run at ${data.offset}` }]
          : [],
    })) as never);
  }

  it("turns paging off, and gives no page count, while the next page loads", async () => {
    gamesOf(() => 60);
    renderTab();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    const next = deferred();
    listListings.mockReturnValueOnce(next.promise);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);
    expect(screen.getByText("Run at 0").closest("ul")!.getAttribute("aria-busy")).toBe("true");

    next.resolve({ total: 60, rows: [{ ...game, id: "game-25", title: "Run at 25" }] });
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    expect(isDisabled("Previous")).toBe(false);
    expect(isDisabled("Next")).toBe(false);
    expect(offsets()).toEqual([0, 25]);
  });

  it("moves to the last page, not an empty page, when hiding the last page's only listing", async () => {
    let total = 51;
    gamesOf(() => total);
    moderate.mockImplementationOnce(async () => {
      total -= 1;
      return { ok: true };
    });
    renderTab();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Run at 50")).toBeTruthy();
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();

    const sawEmpty = watchFor("No listings match.");
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(await screen.findByText("Page 2 of 2")).toBeTruthy();
    expect(await screen.findByText("50 listings")).toBeTruthy();
    expect(screen.getByText("Run at 25")).toBeTruthy();
    expect(offsets().at(-1)).toBe(25);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move back on a cached answer while the page's fresh read runs", async () => {
    let total = 26;
    gamesOf(() => total);
    moderate.mockImplementationOnce(async () => {
      total -= 1;
      return { ok: true };
    });
    const qc = renderTab();
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Run at 25")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(screen.queryByText(/^Page /)).toBeNull());
    expect(await screen.findByText("25 listings")).toBeTruthy();

    // A listing comes back: page 1's next answer has two pages again, while page 2's cached answer still has one.
    total = 26;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ["superadmin-listings"], type: "active" });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Page 1 of 2")).toBeTruthy();
    const next = deferred();
    listListings.mockReturnValueOnce(next.promise);
    const sawEmpty = watchFor("No listings match.");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2")).toBeTruthy();
    expect(screen.queryByText(/ of \d+$/)).toBeNull();
    expect(isDisabled("Previous")).toBe(true);
    expect(isDisabled("Next")).toBe(true);

    next.resolve({ total: 26, rows: [{ ...game, id: "game-25", title: "Run at 25" }] });
    expect(await screen.findByText("Run at 25")).toBeTruthy();
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();
    expect(offsets().at(-1)).toBe(25);
    expect(sawEmpty()).toBe(false);
  });

  it("does not move the page on a failed read: Try again reads the same page", async () => {
    gamesOf(() => 60);
    renderTab();
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
    await searchSettles();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    listListings.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load listings.");
    expect(screen.queryByText("No listings match.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Run at 50")).toBeTruthy();
    expect(screen.getByText("Page 3 of 3")).toBeTruthy();
    expect(offsets()).toEqual([0, 25, 50, 50]);
  });
});
