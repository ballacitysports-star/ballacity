import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import {
  bucketByCity,
  emptyListings,
  filterBySport,
  isPublicOrg,
  isPublicUpcomingGame,
  sportForGuideSlug,
  toPublicGameSeo,
  toPublicTeam,
  toPublicTrainer,
  type CityGameRow,
  type CityListings,
  type PublicGameSeo,
  type PublicTeam,
  type PublicTrainer,
  type PublicTeamRow,
} from "./city-seo";
import { cityBounds, cityBySlug } from "./launch-cities";
import { mayBeRunningAllDay } from "./running-games";

function publicClient() {
  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY!;
  return createClient<Database>(url, key, {
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => {
        const h = new Headers(init?.headers);
        if (key.startsWith("sb_") && h.get("Authorization") === `Bearer ${key}`) {
          h.delete("Authorization");
        }
        h.set("apikey", key);
        return fetch(input, { ...init, headers: h });
      },
    },
  });
}

// Public columns only: no host identity, roster, or contact details.
export const CITY_GAME_COLUMNS =
  "id,title,sport,date,all_day,duration,ends_at,timezone,status,completed_at,location,neighborhood,price,skill,lat,lng,min_age,max_age,is_private,hidden_at,org_hidden_at,cancelled_at,updated_at";
export const CITY_ORG_COLUMNS = "id,name,city,sports,kind,tagline,age_groups,hidden_at,updated_at";
export const CITY_GYM_COLUMNS = "id,name,city,category,hidden_at,updated_at";

/**
 * Everything public in one launch city, optionally narrowed to one sport
 * (by guide slug). Returns null for an unknown city or sport slug so the
 * route can 404 instead of serving an empty indexable page.
 */
export const getCityListings = createServerFn({ method: "GET" })
  .inputValidator((d: { city: string; sport?: string }) =>
    z.object({ city: z.string().max(60), sport: z.string().max(40).optional() }).parse(d),
  )
  .handler(async ({ data }): Promise<{ listings: CityListings } | null> => {
    const city = cityBySlug(data.city);
    if (!city) return null;
    const sport = data.sport ? sportForGuideSlug(data.sport) : undefined;
    if (data.sport && !sport) return null;

    const sb = publicClient();
    const b = cityBounds(city);
    const namePrefix = `${city.name.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const now = new Date();
    const cityGames = () =>
      sb
        .from("hosted_games")
        .select(CITY_GAME_COLUMNS)
        .eq("is_private", false)
        .is("hidden_at", null)
        .is("org_hidden_at", null)
        .is("cancelled_at", null)
        // Adult-only games only (the database also enforces this for anon); the full
        // range rule is applied again by bucketByCity.
        .gte("min_age", 18)
        .gte("lat", b.minLat)
        .lte("lat", b.maxLat)
        .gte("lng", b.minLng)
        .lte("lng", b.maxLng);
    const [running, games, orgs, gyms] = await Promise.all([
      mayBeRunningAllDay(cityGames(), now.getTime()).limit(200),
      cityGames().gte("date", now.toISOString()).order("date", { ascending: true }).limit(200),
      sb
        .from("teams")
        .select(CITY_ORG_COLUMNS)
        .is("hidden_at", null)
        .ilike("city", namePrefix)
        .limit(200),
      sb
        .from("trainer_orgs")
        .select(CITY_GYM_COLUMNS)
        .is("hidden_at", null)
        .ilike("city", namePrefix)
        .limit(200),
    ]);
    if (running.error) throw new Error(running.error.message);
    if (games.error) throw new Error(games.error.message);
    if (orgs.error) throw new Error(orgs.error.message);
    if (gyms.error) throw new Error(gyms.error.message);

    // Re-bucket so the page applies exactly the same rules (and the same
    // nearest-city tie-break) as the sitemap.
    const listings =
      bucketByCity(
        {
          games: [...(running.data ?? []).reverse(), ...(games.data ?? [])],
          orgs: orgs.data ?? [],
          gyms: gyms.data ?? [],
        },
        now,
      ).get(city.slug) ?? emptyListings();
    return { listings: sport ? filterBySport(listings, sport) : listings };
  });

export type { PublicGameSeo };

export const PUBLIC_TEAM_COLUMNS = `${CITY_ORG_COLUMNS},handle,bio,verified,founded,positions_needed`;

/**
 * One team for a signed-out visitor. Public columns only, and null for a team
 * that is hidden, a coach profile, or aimed at under-18s, so the page can show
 * one generic prompt without saying which of those it is.
 */
export const getPublicTeam = createServerFn({ method: "GET" })
  .inputValidator((d: { id: string }) => z.object({ id: z.string().min(1).max(64) }).parse(d))
  .handler(async ({ data }): Promise<PublicTeam | null> => {
    const { data: row, error } = await publicClient()
      .from("teams")
      .select(PUBLIC_TEAM_COLUMNS)
      .eq("id", data.id)
      .maybeSingle();
    if (error || !row) return null;
    return toPublicTeam(row as unknown as PublicTeamRow);
  });

/**
 * One trainer for a signed-out visitor, from the same public columns as a team.
 * Rates, session types, availability and venues are not public. Null for a
 * hidden profile, a team, or a trainer aimed at under-18s.
 */
export const getPublicTrainer = createServerFn({ method: "GET" })
  .inputValidator((d: { id: string }) => z.object({ id: z.string().min(1).max(64) }).parse(d))
  .handler(async ({ data }): Promise<PublicTrainer | null> => {
    const { data: row, error } = await publicClient()
      .from("teams")
      .select(PUBLIC_TEAM_COLUMNS)
      .eq("id", data.id)
      .maybeSingle();
    if (error || !row) return null;
    return toPublicTrainer(row as unknown as PublicTeamRow);
  });

/**
 * Public facts for a game page's title, link preview and structured data. Null unless the
 * game is public to everyone (see toPublicGameSeo), so a restricted game and a missing one
 * look the same to the caller.
 */
export const getPublicGameSeo = createServerFn({ method: "GET" })
  .inputValidator((d: { id: string }) => z.object({ id: z.string().min(1).max(64) }).parse(d))
  .handler(async ({ data }): Promise<PublicGameSeo | null> => {
    const { data: row, error } = await publicClient()
      .from("hosted_games")
      .select(`${CITY_GAME_COLUMNS},description`)
      .eq("id", data.id)
      .maybeSingle();
    if (error || !row) return null;
    return toPublicGameSeo(
      row as unknown as CityGameRow & { description: string; all_day: boolean | null },
    );
  });

export const SPORT_HUBS_SETTING_KEY = "sport_hubs";
const HUB_LIMIT = 12;

export type SportHubListings = Pick<CityListings, "games" | "teams" | "trainers">;

/**
 * Public listings for one sport hub, filtered by sport in the database and
 * capped. Same public columns and adult-only/hidden/private rules as the city
 * pages; no gyms, because a gym row carries no verified sport. Returns null
 * for an unknown sport slug, or when the `sport_hubs` switch in app_settings is
 * set to {"enabled": false} (a missing row means on).
 */
export const getSportHubListings = createServerFn({ method: "GET" })
  .inputValidator((d: { sport: string }) => z.object({ sport: z.string().max(40) }).parse(d))
  .handler(async ({ data }): Promise<SportHubListings | null> => {
    const sport = sportForGuideSlug(data.sport);
    if (!sport) return null;

    const sb = publicClient();
    const flag = await sb
      .from("app_settings")
      .select("value")
      .eq("key", SPORT_HUBS_SETTING_KEY)
      .maybeSingle();
    const enabled = (flag.data?.value as { enabled?: unknown } | null | undefined)?.enabled;
    if (enabled === false) return null;

    const now = new Date();
    const sportGames = () =>
      sb
        .from("hosted_games")
        .select(CITY_GAME_COLUMNS)
        .eq("sport", sport)
        .eq("is_private", false)
        .is("hidden_at", null)
        .is("org_hidden_at", null)
        .is("cancelled_at", null)
        .gte("min_age", 18);
    const [running, games, orgs] = await Promise.all([
      mayBeRunningAllDay(sportGames(), now.getTime()).limit(200),
      sportGames()
        .gte("date", now.toISOString())
        .order("date", { ascending: true })
        .limit(HUB_LIMIT),
      sb
        .from("teams")
        .select(CITY_ORG_COLUMNS)
        .is("hidden_at", null)
        .contains("sports", [sport])
        .limit(HUB_LIMIT * 2),
    ]);
    if (running.error) throw new Error(running.error.message);
    if (games.error) throw new Error(games.error.message);
    if (orgs.error) throw new Error(orgs.error.message);

    const isListable = (g: CityGameRow) => isPublicUpcomingGame(g, now);
    const publicOrgs = (orgs.data ?? []).filter(isPublicOrg);
    return {
      games: [
        ...(running.data ?? []).filter(isListable).slice(0, HUB_LIMIT).reverse(),
        ...(games.data ?? []).filter(isListable),
      ],
      teams: publicOrgs.filter((o) => o.kind !== "coach").slice(0, HUB_LIMIT),
      trainers: publicOrgs.filter((o) => o.kind === "coach").slice(0, HUB_LIMIT),
    };
  });
