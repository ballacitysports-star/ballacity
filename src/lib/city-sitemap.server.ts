import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  bucketByCity,
  citySitemapEntries,
  entitySitemapEntries,
  type CityGameRow,
  type CityGymRow,
  type CityOrgRow,
} from "./city-seo";
import { CITY_GAME_COLUMNS, CITY_GYM_COLUMNS, CITY_ORG_COLUMNS } from "./city-pages.functions";
import { LAUNCH_CITIES } from "./launch-cities";
import { mayBeRunningAllDay } from "./running-games";

/** The server answers at most this many rows per request and does not say that there are more. */
const PAGE_ROWS = 1000;
/** Pages per list: the three lists share one sitemap, which may hold 50,000 addresses. */
const MAX_PAGES = 15;

/** What a paged read needs of the query it is given. */
type PagedQuery = {
  gt(column: "id", after: string): PagedQuery;
  order(
    column: "id",
    options: { ascending: boolean },
  ): { limit(rows: number): PromiseLike<{ data: unknown }> };
};

/** Every row `query` matches, page by page in id order. A page that fails ends the list with what was read. */
export async function allRows<T extends { id: string }>(query: () => PagedQuery): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const last = rows.at(-1);
    const q = last ? query().gt("id", last.id) : query();
    const { data } = await q.order("id", { ascending: true }).limit(PAGE_ROWS);
    const got = (data ?? []) as T[];
    rows.push(...got);
    if (got.length < PAGE_ROWS) break;
  }
  return rows;
}

/**
 * Sitemap rows for launch-city pages plus public games, teams and trainers.
 * Reads with the service role, so every public/minor rule is applied in
 * `city-seo` rather than relying on RLS.
 */
export async function loadCitySitemapEntries() {
  const now = new Date();
  const listableGames = () =>
    supabaseAdmin
      .from("hosted_games")
      .select(CITY_GAME_COLUMNS)
      .eq("is_private", false)
      .is("hidden_at", null)
      .is("org_hidden_at", null)
      .is("cancelled_at", null)
      // Service role bypasses RLS, so ask for adult-only games here (it also stops ineligible
      // rows using up the running read's limit); the full range rule is re-applied in city-seo.
      .gte("min_age", 18);
  const [running, games, orgs, gyms] = await Promise.all([
    // One request, newest first: the page loop below reads in id order, and this read goes by date.
    // The server answers at most 1,000 rows whatever the limit: more all-day games running at once
    // than that would be cut here.
    mayBeRunningAllDay(listableGames(), now.getTime()).limit(5000),
    allRows<CityGameRow>(() => listableGames().gte("date", now.toISOString())),
    allRows<CityOrgRow>(() =>
      supabaseAdmin.from("teams").select(CITY_ORG_COLUMNS).is("hidden_at", null),
    ),
    allRows<CityGymRow>(() =>
      supabaseAdmin.from("trainer_orgs").select(CITY_GYM_COLUMNS).is("hidden_at", null),
    ),
  ]);
  const rows = {
    games: [...((running.data ?? []) as CityGameRow[]).reverse(), ...games],
    orgs,
    gyms,
  };
  return [...citySitemapEntries(LAUNCH_CITIES, bucketByCity(rows)), ...entitySitemapEntries(rows)];
}
