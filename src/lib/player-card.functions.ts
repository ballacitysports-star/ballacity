import { createServerFn } from "@tanstack/react-start";
import type { PublicXp } from "@/lib/athlete-xp";
import { FEED_GAME_COLUMNS, publicFeedGame, type FeedGameRow } from "@/lib/highlight-feed-game";
import { errorInsteadOf } from "@/lib/error-report";
import { gameEndsAt } from "@/lib/game-time";
import { isConfirmedMinorCohort, keepsMinorPrivacyFloor } from "@/lib/minor-privacy-floor";

export type PlayerCardGame = {
  id: string;
  title: string;
  sport: string | null;
  date: string | null;
  location: string | null;
  role: "host" | "player";
};

export type PlayerCardData = {
  profile: {
    id: string;
    displayName: string;
    username: string | null;
    initials: string;
    avatarUrl: string | null;
    coverUrl: string | null;
    bio: string | null;
    city: string | null;
    sport: string | null;
    /** Guardian-authorised minor: contact goes to the guardian, no live schedule. */
    isMinor: boolean;
  } | null;
  games: PlayerCardGame[];
  stats: {
    gamesPlayed: number;
    gamesHosted: number;
    reels: number;
    sports: string[];
    upcoming: number;
  };
  /** A minor's level and milestone badges, only when their guardian turned it on. */
  publicXp?: PublicXp | null;
};

/**
 * What getPlayerCard throws when a read that decides what the card may show fails (errorInsteadOf):
 * words, never the database's text. The page shows its "unavailable" screen for a failed call, so a
 * failed read never shows what a member hid, nor a minor's card without the guardian contact.
 */
const CARD_READ_FAILED = "Couldn't load this player card. Please try again.";

type GameEndRow = {
  duration?: string | null;
  ends_at?: string | null;
  all_day?: boolean | null;
  timezone?: string | null;
};

/** When a listed game is over (ms), timed or all-day. A game with no date is never over. */
const endOf = (g: FeedGameRow & GameEndRow) =>
  gameEndsAt({
    date: g.date ?? "",
    duration: g.duration ?? "",
    endsAt: g.ends_at,
    allDay: g.all_day,
    timezone: g.timezone,
  });

/**
 * Public, read-only summary used by the mobile player card page: profile
 * basics, recent/upcoming games (hosted + joined) and aggregate stats.
 * No auth required — only publicly shareable fields are returned.
 */
export const getPlayerCard = createServerFn({ method: "GET" })
  .inputValidator((input: { userId: string }) => {
    if (!input?.userId || typeof input.userId !== "string") {
      throw new Error("userId is required");
    }
    return { userId: input.userId };
  })
  .handler(async ({ data }): Promise<PlayerCardData> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // Everything isPublicGame needs, so a game is listed only if it is public to everyone, and what says when it ends.
    const cols = `${FEED_GAME_COLUMNS},host_id,duration,ends_at,all_day,timezone`;

    const empty: PlayerCardData = {
      profile: null,
      games: [],
      stats: { gamesPlayed: 0, gamesHosted: 0, reels: 0, sports: [], upcoming: 0 },
    };

    // Privacy gate: this endpoint is public, so only surface players whose
    // profile visibility is "public" and who are not suspended/hidden.
    const [visRes, flagsRes, { data: avatarRows }] = await Promise.all([
      supabaseAdmin.rpc("profile_visibility_of" as never, { _user: data.userId } as never),
      supabaseAdmin.rpc("public_privacy_flags" as never, { _ids: [data.userId] } as never),
      supabaseAdmin.rpc("visible_avatars" as never, { _ids: [data.userId] } as never),
    ]);
    if (visRes.error) throw errorInsteadOf(visRes.error, CARD_READ_FAILED);
    if ((visRes.data as unknown as string) !== "public") return empty;
    // What the member hid (games played, sports): a failed read fails the card, never shows them.
    if (flagsRes.error) throw errorInsteadOf(flagsRes.error, CARD_READ_FAILED);

    const flags =
      ((flagsRes.data ?? []) as { show_sports?: boolean; show_games_played?: boolean }[])[0] ?? {};
    const avatar = ((avatarRows ?? []) as any[])[0] ?? {};
    const showGames = flags.show_games_played !== false;
    const showSports = flags.show_sports !== false;

    const [profRes, hostedRes, joinsRes, reelsRes] = await Promise.all([
      supabaseAdmin
        .from("profiles")
        .select(
          "id, display_name, username, avatar_initials, cover_url, bio, city, sport, suspended_at, moderation_state",
        )
        .eq("id", data.userId)
        .maybeSingle(),
      supabaseAdmin
        .from("hosted_games")
        .select(cols)
        .eq("host_id", data.userId)
        .is("hidden_at", null)
        .order("date", { ascending: false })
        .limit(40),
      supabaseAdmin
        .from("game_participants")
        .select("game_id")
        .eq("user_id", data.userId)
        .limit(120),
      supabaseAdmin
        .from("highlight_reels")
        .select("id", { count: "exact", head: true })
        .eq("user_id", data.userId)
        .eq("status", "completed")
        .eq("is_draft", false)
        .is("hidden_at", null),
    ]);

    if (profRes.error) throw errorInsteadOf(profRes.error, CARD_READ_FAILED);
    const prof = profRes.data as any | null;
    if (!prof || prof.suspended_at) return empty;

    const { data: cohortRaw, error: cohortError } = await supabaseAdmin.rpc(
      "age_cohort_of" as never,
      { _user: data.userId } as never,
    );
    // A failed age lookup fails the card: a minor's card is never shown without the guardian badge and contact.
    if (cohortError) throw errorInsteadOf(cohortError, CARD_READ_FAILED);
    // A confirmed minor: the guardian badge, contact through the guardian, opt-in public XP.
    const isMinor = isConfirmedMinorCohort(cohortRaw);
    // Where they will be is hidden for anyone not confirmed adult: an unknown age (no birthday) or a
    // failed lookup keeps the floor too (src/lib/minor-privacy-floor.ts).
    const hideSchedule = keepsMinorPrivacyFloor(cohortRaw, Boolean(cohortError));

    // Only games that pass the shared public-game rule are listed. A failed lookup lists none.
    const publicGames = (rows: unknown, error: unknown, role: "host" | "player") =>
      error
        ? []
        : ((rows ?? []) as (FeedGameRow & GameEndRow)[]).flatMap((g) => {
            const visible = publicFeedGame(g);
            return visible ? [{ ...visible, role, over: endOf(g) }] : [];
          });

    const hosted = showGames ? publicGames(hostedRes.data, hostedRes.error, "host") : [];
    const hostedIds = new Set(hosted.map((g) => g.id));
    const joinedIds = showGames
      ? ((joinsRes.data ?? []) as any[])
          .map((r) => r.game_id as string)
          .filter((id) => id && !hostedIds.has(id))
      : [];

    let joined: ReturnType<typeof publicGames> = [];
    if (joinedIds.length > 0) {
      const { data: rows, error: joinedError } = await supabaseAdmin
        .from("hosted_games")
        .select(cols)
        .in("id", joinedIds)
        .is("hidden_at", null)
        .order("date", { ascending: false })
        .limit(40);
      joined = publicGames(rows, joinedError, "player");
    }

    const now = Date.now();
    const games: PlayerCardGame[] = [...hosted, ...joined]
      // Minors, and anyone not confirmed adult: never publish where they are or will be. Only games that are over, and
      // no venue.
      .filter((g) => !hideSchedule || g.over <= now)
      .map((g) => ({
        id: g.id as string,
        title: (g.title as string) ?? "Game",
        sport: (g.sport as string) ?? null,
        date: (g.date as string) ?? null,
        location: (g.location as string) ?? null,
        role: g.role as "host" | "player",
      }))
      .map((g) => (hideSchedule ? { ...g, location: null } : g))
      .sort((a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime())
      .slice(0, 30);

    const sports = showSports
      ? Array.from(new Set(games.map((g) => g.sport).filter((s): s is string => Boolean(s)))).slice(
          0,
          6,
        )
      : [];

    // Safe public XP: only when the guardian opted in, and only the allow-listed fields.
    let publicXp: PublicXp | null = null;
    if (isMinor) {
      try {
        const { data: on } = await supabaseAdmin.rpc(
          "public_xp_enabled" as never,
          {
            _user: data.userId,
          } as never,
        );
        if (on === true) {
          const [{ loadAthleteProgress }, { toPublicXp }] = await Promise.all([
            import("@/lib/athlete-progress.server"),
            import("@/lib/athlete-xp"),
          ]);
          publicXp = toPublicXp(await loadAthleteProgress(supabaseAdmin, data.userId));
        }
      } catch {
        publicXp = null;
      }
    }

    return {
      publicXp,
      profile: {
        id: prof.id as string,
        displayName: (avatar.display_name as string) ?? (prof.display_name as string) ?? "Player",
        username: (prof.username as string) ?? null,
        initials:
          (avatar.avatar_initials as string) ??
          (prof.avatar_initials as string) ??
          ((prof.display_name as string) ?? "PL").slice(0, 2).toUpperCase(),
        avatarUrl: (avatar.avatar_url as string) ?? null,
        coverUrl: (prof.cover_url as string) ?? null,
        bio: (prof.bio as string) ?? null,
        city: (prof.city as string) ?? null,
        sport: showSports ? ((prof.sport as string) ?? null) : null,
        isMinor,
      },
      games,
      stats: {
        gamesPlayed: showGames
          ? games.filter((g) => new Date(g.date ?? 0).getTime() <= now).length
          : 0,
        gamesHosted: showGames ? hosted.length : 0,
        reels: reelsRes.count ?? 0,
        sports,
        upcoming: showGames ? games.filter((g) => new Date(g.date ?? 0).getTime() > now).length : 0,
      },
    };
  });
