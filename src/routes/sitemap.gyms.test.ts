import { beforeEach, expect, it, vi } from "vitest";

/** The sitemap asked for 5,000 gyms, and the server answers at most 1,000 rows per request. */
const h = vi.hoisted(() => ({
  gyms: [] as { id: string; updated_at: string | null }[],
  requests: 0,
  /** The request for gyms that fails. */
  failAt: 0,
  throws: false,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      let after = "";
      let limit = 1000;
      let columns = "";
      const q = {
        select: (c: string) => ((columns = c), q),
        eq: () => q,
        is: () => q,
        gte: () => q,
        gt: (_column: string, id: string) => ((after = id), q),
        order: () => q,
        limit: (n: number) => ((limit = n), q),
        then: (done: (a: unknown) => unknown, failed: (e: unknown) => unknown) => {
          let answer: unknown = { data: [], error: null };
          if (table === "trainer_orgs" && columns === "id, updated_at") {
            if (h.throws) return Promise.reject(new Error("offline")).then(done, failed);
            h.requests += 1;
            const rows = h.gyms.filter((g) => g.id > after).slice(0, Math.min(limit, 1000));
            answer =
              h.requests === h.failAt
                ? { data: null, error: { message: "timeout" } }
                : { data: rows, error: null };
          }
          return Promise.resolve(answer).then(done, failed);
        },
      };
      return q;
    },
  },
}));
vi.mock("@/lib/city-pages.functions", () => ({
  CITY_GAME_COLUMNS: "id",
  CITY_ORG_COLUMNS: "id",
  CITY_GYM_COLUMNS: "id",
}));

const { Route } = await import("./sitemap[.]xml");
const get = (
  Route as unknown as { options: { server: { handlers: { GET: () => Promise<Response> } } } }
).options.server.handlers.GET;

const listed = async () => {
  const xml = await (await get()).text();
  expect(xml).toContain("/cities</loc>");
  return [...xml.matchAll(/\/orgs\/(gym-\d+)<\/loc>/g)].map((m) => m[1]);
};

beforeEach(() => {
  h.gyms = Array.from({ length: 2300 }, (_, n) => ({
    id: `gym-${String(n).padStart(5, "0")}`,
    updated_at: null,
  }));
  h.requests = 0;
  h.failAt = 0;
  h.throws = false;
});

it("lists all 2,300 gyms, page by page", async () => {
  expect(await listed()).toEqual(h.gyms.map((g) => g.id));
  expect(h.requests).toBe(3);
});

it("keeps the pages it has when a later one fails", async () => {
  h.failAt = 2;
  expect(await listed()).toHaveLength(1000);
});

it("still answers when the gyms cannot be read", async () => {
  h.throws = true;
  expect(await listed()).toEqual([]);
});
