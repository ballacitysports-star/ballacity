// @vitest-environment jsdom
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The host dashboard's "Share invite link". The text goes to someone else, who may read it on a later day, so it names
 * the date; the list on the page may still say "Tomorrow". Rendered, with the stores stubbed: the stubbed read answers
 * only the columns it is asked for, as the API does.
 */
const env = vi.hoisted(() => ({
  auth: { user: { id: "host-1" }, loading: false },
  tab: "",
  games: [
    {
      id: "g1",
      title: "Night Run",
      date: "2026-12-19T23:00:00.000Z",
      all_day: false,
      price: 0,
      location: null,
      cancelled_at: null,
    },
    {
      id: "g2",
      title: "Open Day",
      date: "2026-12-19T05:00:00.000Z",
      all_day: true,
      price: 0,
      location: null,
      cancelled_at: null,
    },
  ],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => ({ tab: env.tab }),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => env.auth }));
vi.mock("@/integrations/supabase/client", () => {
  let columns: string[] = [];
  const query = {
    select: (list: string) => ((columns = list.split(", ")), query),
    eq: () => query,
    order: () => query,
    limit: async () => ({
      data: env.games.map((g) => Object.fromEntries(columns.map((c) => [c, g[c as never]]))),
      error: null,
    }),
  };
  return { supabase: { from: () => query } };
});
vi.mock("@/components/ShareSheet", () => ({
  ShareSheet: ({ content }: { content: { text: string } }) => <p>Shared: {content.text}</p>,
}));
vi.mock("@/components/payments/UnpaidPlayersPanel", () => ({ UnpaidPlayersPanel: () => null }));

const { Route } = await import("./host");
const HostDashboard = (Route as unknown as { options: { component: ComponentType } }).options
  .component;
const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <HostDashboard />
    </QueryClientProvider>,
  );

beforeEach(() => {
  env.tab = "";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T17:00:00Z")); // Friday noon in New York
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the host dashboard's shared text", () => {
  it.each([
    ["Night Run", "Sat, Dec 19 · 6:00 PM", /Tomorrow · 6:00 PM/],
    ["Open Day", "Sat, Dec 19 (all day)", /Tomorrow · All day/],
  ])("names the date of %s, which is tomorrow", async (title, when, onThePage) => {
    renderPage();
    const row = env.games.findIndex((g) => g.title === title);
    fireEvent.click((await screen.findAllByRole("button", { name: /Share invite link/ }))[row]!);
    expect(screen.getByText(`Shared: Join my game "${title}" on BallaCity — ${when}`)).toBeTruthy();
    expect(screen.getByText(onThePage)).toBeTruthy();
  });
});

it("the host dashboard's calendar says All day, not a clock time, for an all-day game", async () => {
  env.tab = "calendar";
  renderPage();
  // The first day with games is the all-day game's, whatever time zone this runs in.
  fireEvent.click((await screen.findAllByRole("button", { name: /, [1-9]\d* games?$/ }))[0]!);
  expect(screen.getByText("Tomorrow · All day")).toBeTruthy();
});
