// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const db = vi.hoisted(() => ({
  joined: [] as { game_id: string }[],
  games: [] as { id: string; title: string; date: string }[],
  gameReads: 0,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      let ids: string[] | null = null;
      const q: Record<string, unknown> = {
        in: (_column: string, part: string[]) => ((ids = part), q),
        then: (done: (answer: { data: unknown }) => unknown) => {
          let data: unknown[] = [];
          if (table === "game_participants") data = db.joined;
          if (table === "hosted_games" && ids) {
            db.gameReads += 1;
            data = db.games.filter((g) => ids!.includes(g.id));
          }
          return Promise.resolve({ data }).then(done);
        },
      };
      for (const m of ["select", "eq", "is", "gte", "lte", "or", "order", "limit"]) q[m] = () => q;
      return q;
    },
  },
}));
const user = { id: "me" };
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user }) }));
vi.mock("@/lib/messages", () => ({ listMyConversations: async () => [] }));
vi.mock("@/lib/payments", () => ({ withoutGuardianOnly: async (rows: unknown[]) => rows }));

import { useNeedsAction } from "./use-needs-action";

afterEach(cleanup);

it("names the first of today's games for someone who has joined more than 100", async () => {
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  db.joined = Array.from({ length: 150 }, (_, n) => ({ game_id: `g${n}` }));
  // Read in two parts of ids; the part with the later game comes first.
  db.games = [
    { id: "g5", title: "Late run", date: inHours(5) },
    { id: "g120", title: "Early run", date: inHours(1) },
  ];
  const client = new QueryClient();
  const { result } = renderHook(() => useNeedsAction(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  expect(db.gameReads).toBe(2);
  expect(result.current.items[0]).toMatchObject({
    label: "Early run",
    detail: expect.stringMatching(/\+1 more game$/),
  });
});
