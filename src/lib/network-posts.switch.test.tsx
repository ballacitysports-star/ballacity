// @vitest-environment jsdom
/**
 * Whether posts are switched on. A later read that fails must not take the posts from the page again, and with them
 * what the member is writing.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const env = vi.hoisted(() => ({
  /** What the settings table answers with. */
  row: (() => {}) as () => unknown,
}));
vi.mock("@/integrations/supabase/client", () => {
  const query = { select: () => query, eq: () => query, maybeSingle: async () => env.row() };
  return { supabase: { from: () => query } };
});

import { useNetworkPostsEnabled } from "@/lib/network-posts";

const ON = { data: { value: { enabled: true } }, error: null };
const NO_ROW = { data: null, error: null };
const FAILED = { data: null, error: { message: "Failed to fetch" } };

let client: QueryClient;
function open() {
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useNetworkPostsEnabled(), { wrapper }).result;
}
beforeEach(() => {
  env.row = () => ON;
});
afterEach(cleanup);

describe("whether posts are switched on", () => {
  const read = () => client.getQueryCache().getAll()[0]!.state;

  it("is off until the first answer, then what it says", async () => {
    const now = open();
    expect(now.current).toBe(false);
    await waitFor(() => expect(now.current).toBe(true));
  });

  it.each([
    ["there is no such setting", () => NO_ROW],
    ["it cannot be read", () => FAILED],
  ])("is off when %s", async (_why, row) => {
    env.row = row;
    const now = open();
    await waitFor(() => expect(read().status).not.toBe("pending"));
    expect(now.current).toBe(false);
  });

  it("stays as it was when a later read fails, and goes off when that says so", async () => {
    const now = open();
    await waitFor(() => expect(now.current).toBe(true));
    env.row = () => FAILED;
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(read().status).toBe("error"));
    expect(now.current).toBe(true);
    env.row = () => NO_ROW;
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(now.current).toBe(false));
  });
});
