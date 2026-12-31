// @vitest-environment jsdom
/**
 * The Profile tab shows the member's profile and never saves it: it used to send this device's copy to the server,
 * over what another device had saved since. It and Settings show no username when the saved one is empty. Rendered
 * from the routes with the real store and an old copy.
 */
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const env = vi.hoisted(() => ({
  writes: [] as unknown[][],
  row: { display_name: "New Name", username: "new", bio: "New bio", city: "Austin" } as Record<
    string,
    unknown
  >,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
}));
const user = { id: "me", email: "sam@example.test", user_metadata: {} };
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user, session: null, loading: false }),
  getCurrentUser: async () => user,
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-return", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-return")>()),
  useAuthSearchHere: () => ({}),
}));
vi.mock("@/integrations/supabase/client", () => {
  const from = (table: string) => {
    const query: Record<string, unknown> = {};
    const answer = () =>
      Promise.resolve({
        data: table === "profiles" ? env.row : null,
        count: 0,
        error: null,
      });
    for (const verb of ["upsert", "update", "insert", "delete"]) {
      query[verb] = (value: unknown) => (env.writes.push([verb, table, value]), query);
    }
    query.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      answer().then(ok, bad);
    // Every filter, order and limit answers the query itself.
    return new Proxy(query, {
      get: (target, key) => (key in target ? target[key as string] : () => from(table)),
    });
  };
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      from,
      rpc: async () => ({ data: null, error: null }),
      channel: () => channel,
      removeChannel: vi.fn(),
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        // The member's games are read for the session's member only (fetchMyHiddenGames): without one that read
        // fails, and the header leaves its count of games out.
        getSession: async () => ({ data: { session: { user } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
      },
    },
  };
});
vi.mock("@/components/public/PreviewGate", () => ({
  PreviewGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/child/GuardianProfileCard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/child/GuardianProfileCard")>()),
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false, isError: false }),
  ProfileGuardianGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/lib/account-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-profiles")>()),
  useMyProfiles: () => ({ profiles: [], active: null, loading: false }),
}));

import { Route } from "@/routes/_tabs.profile";
import { Route as SettingsRoute } from "@/routes/settings";

const componentOf = (route: unknown) =>
  (route as { options: { component: () => ReactNode } }).options.component;
const ProfileTab = componentOf(Route);
const Settings = componentOf(SettingsRoute);

afterEach(cleanup);

it("shows the saved profile over an old copy, and writes no profile", async () => {
  window.localStorage.setItem(
    "openrun.profile.v2.me",
    JSON.stringify({ name: "Old Name", bio: "Old bio" }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProfileTab />
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: /Name/ });
  // Time for a write that would follow the profile.
  await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
  expect(env.writes.filter(([, table]) => table === "profiles")).toEqual([]);
  expect(screen.getByRole("heading", { name: "New Name" })).toBeTruthy();
});

it.each([
  ["the Profile tab", ProfileTab],
  ["Settings", Settings],
])(
  "%s shows no username when the saved one is empty, and no empty line for it",
  async (_name, Page) => {
    const show = () =>
      render(
        <QueryClientProvider client={new QueryClient()}>
          <Page />
        </QueryClientProvider>,
      );
    show();
    await waitFor(() => expect(document.body.textContent).toContain("@new"));
    cleanup();
    env.row = { ...env.row, username: null };
    show();
    await waitFor(() => expect(document.body.textContent).not.toContain("@"));
    expect(screen.getAllByText("New Name").length).toBeGreaterThan(0);
    // The Profile tab lists it once more in its About sheet.
    const about = screen.queryByRole("button", { name: /more$/ });
    if (about) {
      fireEvent.click(about);
      expect((await screen.findByText("Austin")).tagName).toBe("LI");
    }
    for (const el of document.querySelectorAll("li, span.block")) {
      expect(el.textContent?.trim()).not.toBe("");
    }
    env.row = { ...env.row, username: "new" };
  },
);
