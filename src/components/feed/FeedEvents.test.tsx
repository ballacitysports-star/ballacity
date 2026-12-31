// @vitest-environment jsdom
/**
 * Tryouts and clinics on Home follow the member's sports. With none to show, the page says which sports it looked for:
 * before, "No upcoming tryouts" was true of soccer only and read as if there were none at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/feed-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feed-events")>()),
  listFeedEvents: read,
}));

import { FeedEventsList } from "./FeedEvents";
import type { FeedEventKind } from "@/lib/feed-events";

beforeEach(() => void read.mockReset().mockResolvedValue([]));
afterEach(cleanup);

describe("nothing coming up", () => {
  it.each<[string, FeedEventKind[], string[]]>([
    ["No upcoming Soccer tryouts", ["tryout"], ["Soccer"]],
    ["No upcoming tryouts for these sports", ["tryout"], ["Soccer", "Tennis"]],
    ["No upcoming tryouts", ["tryout"], []],
    ["No upcoming Running open gym sessions", ["open_gym"], ["Running"]],
    ["Nothing coming up yet", ["tryout", "clinic"], ["Soccer"]],
  ])("%s", async (says, kinds, sports) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FeedEventsList kinds={kinds} sports={sports} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(says)).toBeTruthy();
  });
});

describe("a later read that fails", () => {
  // Between Home's games the list would close up, and open again under someone who reads there (HomeInsert).
  it.each([
    ["the short list on All", 3],
    ["a type's own list", undefined],
  ])("leaves %s as it is", async (_which, limit) => {
    read.mockResolvedValueOnce([{ id: "e1", kind: "tryout", title: "Spring tryout" }]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <FeedEventsList kinds={["tryout"]} sports={[]} limit={limit} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Spring tryout")).toBeTruthy();
    read.mockRejectedValue(new Error("down"));
    await act(async () => {
      await client.refetchQueries();
      // The list hears of it a moment later.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Spring tryout")).toBeTruthy();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
  });

  it("says so when there was none before it", async () => {
    read.mockRejectedValue(new Error("down"));
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <FeedEventsList kinds={["tryout"]} sports={[]} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Couldn't load events. Try again soon.")).toBeTruthy();
  });
});
