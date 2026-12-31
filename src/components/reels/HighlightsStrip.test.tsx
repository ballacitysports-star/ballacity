// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/highlight-feed.functions", () => ({ listHighlightFeed: read }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/highlights">{children}</a>,
}));

import { HighlightsStrip } from "./HighlightsStrip";

afterEach(cleanup);

describe("HighlightsStrip", () => {
  // On Home it stands between the games: it would close up, and open again, under someone who reads there.
  it("stays as it is when a later read fails", async () => {
    const reel = { id: "r1", title: "Buzzer beater", author: { displayName: "Maya" } };
    read.mockResolvedValueOnce({ items: [reel] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <HighlightsStrip heading="Highlights" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Buzzer beater")).toBeTruthy();
    read.mockRejectedValue(new Error("down"));
    await act(async () => {
      await client.refetchQueries();
      // The strip hears of it a moment later.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(client.getQueryCache().getAll()[0].state.status).toBe("error");
    expect(screen.getByText("Buzzer beater")).toBeTruthy();
  });
});
