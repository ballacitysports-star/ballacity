// @vitest-environment jsdom
/**
 * Tryouts and clinics on Home follow the member's sports. With none to show, the page says which sports it looked for:
 * before, "No upcoming tryouts" was true of soccer only and read as if there were none at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/feed-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feed-events")>()),
  listFeedEvents: async () => [],
}));

import { FeedEventsList } from "./FeedEvents";
import type { FeedEventKind } from "@/lib/feed-events";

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
