// @vitest-environment jsdom
/**
 * The host page's games when they can't be loaded: both tabs say so and offer Try again, never "No games yet" or an
 * empty calendar, and games already shown stay.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  defaultScheduler,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query";

const env = vi.hoisted(() => ({
  tab: "",
  user: { id: "h1" },
  /** Every read of hosted_games, in order; each test answers or fails them itself. */
  reads: [] as { host: string; answer: (res: { data: unknown; error: unknown }) => void }[],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({ tab: env.tab }),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      let host = "";
      const b: Record<string, unknown> = {};
      for (const m of ["select", "order", "limit"]) b[m] = () => b;
      b.eq = (_: string, id: string) => ((host = id), b);
      b.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
        new Promise((resolve) => env.reads.push({ host, answer: resolve })).then(ok, bad);
      return b;
    },
  },
}));
vi.mock("@/components/payments/UnpaidPlayersPanel", () => ({ UnpaidPlayersPanel: () => null }));
vi.mock("@/components/ShareSheet", () => ({ ShareSheet: () => null }));

import { Route } from "@/routes/host";

const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

const LOAD_FAILED = "Couldn't load your games.";
const REFRESH_FAILED = "Couldn't refresh your games.";
const LOADING = "Loading your games…";
const NOTHING = { "": "No games yet", calendar: "No games scheduled this month." } as const;
const GAME = {
  id: "g1",
  title: "Sunday run",
  date: new Date().toISOString(),
  all_day: false,
  price: 0,
  location: null,
  cancelled_at: null,
};

let qc: QueryClient;
const tree = () => (
  <QueryClientProvider client={qc}>
    <Page />
  </QueryClientProvider>
);
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const answer = async (i: number, rows: unknown[]) => {
  env.reads[i]!.answer({ data: rows, error: null });
  await settle();
};
const fail = async (i: number) => {
  env.reads[i]!.answer({ data: null, error: { message: "timeout xyz" } });
  await settle();
};
const tryAgain = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await settle();
};

beforeEach(() => {
  env.tab = "";
  env.user = { id: "h1" };
  env.reads = [];
  notifyManager.setScheduler((cb) => queueMicrotask(cb));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  qc.clear();
  notifyManager.setScheduler(defaultScheduler);
});

describe.each(["", "calendar"] as const)("/host tab '%s'", (tab) => {
  beforeEach(() => {
    env.tab = tab;
  });

  it("loads, then says the read failed with Try again, never that there are no games", async () => {
    render(tree());
    await settle();
    expect(screen.getByText(LOADING)).toBeTruthy();
    expect(screen.queryByText(NOTHING[tab])).toBeNull();
    await fail(0);
    expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
    expect(document.body.textContent).not.toContain("xyz");
    expect(screen.queryByText(NOTHING[tab])).toBeNull();

    await tryAgain();
    await answer(1, [GAME]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Sunday run")).toBeTruthy();
  });

  it("says there are no games only after an empty answer", async () => {
    render(tree());
    await settle();
    await answer(0, []);
    expect(screen.getByText(NOTHING[tab])).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the games when a later read fails", async () => {
    render(tree());
    await settle();
    await answer(0, [GAME]);
    act(() => void qc.invalidateQueries());
    await settle();
    await fail(1);
    expect(screen.getByText("Sunday run")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(REFRESH_FAILED);
    await tryAgain();
    await answer(2, [GAME]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("/host says so without a connection, and loads when it is back", async () => {
  onlineManager.setOnline(false);
  render(tree());
  await settle();
  await fail(0);
  expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
  onlineManager.setOnline(true);
  await settle();
  await answer(1, [GAME]);
  expect(screen.getByText("Sunday run")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("/host shows another account none of the last one's games", async () => {
  const view = render(tree());
  await settle();
  await answer(0, [GAME]);
  env.user = { id: "h2" };
  view.rerender(tree());
  await settle();
  expect(screen.queryByText("Sunday run")).toBeNull();
  expect(env.reads[1]!.host).toBe("h2");
  await fail(1);
  expect(screen.getByRole("alert").textContent).toContain(LOAD_FAILED);
});
