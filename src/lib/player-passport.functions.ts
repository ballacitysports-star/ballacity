import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { computeAthleteProgress, type AthleteProgress } from "@/lib/athlete-xp";
import { errorInsteadOf } from "@/lib/error-report";
import { teamAvatarDisplay } from "@/lib/team-avatar";
import { keepsMinorPrivacyFloor } from "@/lib/minor-privacy-floor";
import { readByIds } from "@/lib/read-by-ids";
import { isRunningAllDay, mayBeRunningAllDay, type RunningGameRow } from "@/lib/running-games";

export type PassportTeam = {
  id: string;
  name: string;
  handle: string | null;
  avatar: string | null;
  kind: string | null;
  role: string;
};

export type PassportAccolade = {
  postId: string;
  title: string;
  kind: string | null;
  teamId: string;
  teamName: string | null;
  date: string | null;
};

export type PassportRun = {
  id: string;
  title: string;
  sport: string | null;
  date: string;
  allDay?: boolean | null;
  location: string | null;
  orgId: string | null;
};

export type PlayerPassport = {
  teams: PassportTeam[];
  accolades: PassportAccolade[];
  upcomingRuns: PassportRun[];
  /** Null for minors or when the player hides games played. */
  progress?: AthleteProgress | null;
};

const EMPTY: PlayerPassport = { teams: [], accolades: [], upcomingRuns: [], progress: null };

/**
 * What getPlayerPassport throws when a read that decides what the passport may show fails
 * (errorInsteadOf): words, never the database's text. The section shows nothing for a failed call,
 * so a failed read never shows what a member hid, nor a passport across a block.
 */
const PASSPORT_READ_FAILED = "Couldn't load this player's passport. Please try again.";

/**
 * A player's footprint on the platform for `/players/$userId`: team badges,
 * verified tryout/camp attendance and the public runs they've joined.
 *
 * Same privacy model as `getPlayerCard`: nothing for private profiles or
 * across a block, and minors never publish attendance or where they'll be
 * (team badges only). Tryout scores and notes are never returned.
 */
export const getPlayerPassport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { userId: string }) => z.object({ userId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<PlayerPassport> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const userId = data.userId;

    const [visRes, blockRes, cohortRes, flagsRes, profRes] = await Promise.all([
      supabaseAdmin.rpc("profile_visibility_of", { _user: userId }),
      supabaseAdmin.rpc("blocks_exist_between", { _a: context.userId, _b: userId }),
      supabaseAdmin.rpc("age_cohort_of", { _user: userId }),
      supabaseAdmin.rpc("public_privacy_flags" as never, { _ids: [userId] } as never),
      supabaseAdmin.from("profiles").select("suspended_at").eq("id", userId).maybeSingle(),
    ]);
    if (visRes.error) throw errorInsteadOf(visRes.error, PASSPORT_READ_FAILED);
    const visibility = visRes.data as string | null;
    if (visibility !== "public" && visibility !== "members") return EMPTY;
    // Only a block check that answered "no block" lets the passport through.
    const { data: blocked, error: blockErr, status: blockStatus } = blockRes;
    if (blockErr || typeof blocked !== "boolean") {
      throw errorInsteadOf(blockErr ?? { status: blockStatus }, PASSPORT_READ_FAILED);
    }
    if (blocked) return EMPTY;
    if (profRes.error) throw errorInsteadOf(profRes.error, PASSPORT_READ_FAILED);
    if (!profRes.data || profRes.data.suspended_at) return EMPTY;
    // What the member hid (games played): a failed read fails the passport, never shows it.
    if (flagsRes.error) throw errorInsteadOf(flagsRes.error, PASSPORT_READ_FAILED);

    // Fails closed: an unknown age or a failed lookup keeps the minor floor (src/lib/minor-privacy-floor.ts).
    const isMinor = keepsMinorPrivacyFloor(cohortRes.data, Boolean(cohortRes.error));
    const flags = ((flagsRes.data ?? []) as { show_games_played?: boolean | null }[])[0] ?? {};
    const showGames = flags.show_games_played !== false;

    const { data: memberRows } = await supabaseAdmin
      .from("team_members")
      .select("role, teams(id, name, handle, avatar, avatar_url, kind, hidden_at)")
      .eq("user_id", userId)
      .limit(20);
    const teams: PassportTeam[] = [];
    for (const row of (memberRows ?? []) as {
      role: string;
      teams: {
        id: string;
        name: string;
        handle: string | null;
        avatar: string | null;
        avatar_url?: string | null;
        kind: string | null;
        hidden_at: string | null;
      } | null;
    }[]) {
      const t = row.teams;
      if (!t || t.hidden_at) continue;
      teams.push({
        id: t.id,
        name: t.name,
        handle: t.handle,
        avatar: teamAvatarDisplay(t) || null,
        kind: t.kind,
        role: row.role,
      });
    }

    // Minors: team badges only, never where they've been or will be.
    if (isMinor) return { teams, accolades: [], upcomingRuns: [], progress: null };

    const [rsvpRes, joinRes] = await Promise.all([
      supabaseAdmin
        .from("tryout_rsvps")
        .select("id, post_id, team_id")
        .eq("user_id", userId)
        .limit(50),
      showGames
        ? supabaseAdmin
            .from("game_participants")
            .select("game_id, attended")
            .eq("user_id", userId)
            .limit(500)
        : Promise.resolve({ data: [] as { game_id: string; attended: boolean | null }[] }),
    ]);

    let accolades: PassportAccolade[] = [];
    let attendedTryouts = 0;
    const rsvps = rsvpRes.data ?? [];
    if (rsvps.length > 0) {
      const { data: evals } = await supabaseAdmin
        .from("tryout_evaluations")
        .select("rsvp_id")
        .in(
          "rsvp_id",
          rsvps.map((r) => r.id),
        )
        .eq("attended", true);
      const attended = new Set((evals ?? []).map((e) => e.rsvp_id));
      attendedTryouts = attended.size;
      const postIds = rsvps.filter((r) => attended.has(r.id)).map((r) => r.post_id);
      if (postIds.length > 0) {
        const { data: posts } = await supabaseAdmin
          .from("team_posts")
          .select("id, title, kind, team_id, event_date, teams(name)")
          .in("id", postIds);
        accolades = (
          (posts ?? []) as {
            id: string;
            title: string;
            kind: string | null;
            team_id: string;
            event_date: string | null;
            teams: { name: string } | null;
          }[]
        )
          .map((p) => ({
            postId: p.id,
            title: p.title,
            kind: p.kind,
            teamId: p.team_id,
            teamName: p.teams?.name ?? null,
            date: p.event_date,
          }))
          .sort((a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime())
          .slice(0, 12);
      }
    }

    let upcomingRuns: PassportRun[] = [];
    const gameIds = (joinRes.data ?? []).map((r) => r.game_id).filter(Boolean);
    if (gameIds.length > 0) {
      const now = Date.now();
      type Run = Omit<PassportRun, "orgId" | "allDay"> & RunningGameRow & { org_id: string | null };
      const publicRuns = (part: string[]) =>
        supabaseAdmin
          .from("hosted_games")
          .select(
            "id, title, sport, date, all_day, duration, ends_at, timezone, status, completed_at, location, org_id",
          )
          .in("id", part)
          .eq("is_private", false)
          .is("hidden_at", null)
          .is("cancelled_at", null);
      const [running, games] = await Promise.all([
        // The newest fifty of each part hold the newest fifty of all.
        readByIds<Run>(gameIds, (part) => mayBeRunningAllDay(publicRuns(part), now).limit(50)),
        // The soonest five of each part hold the soonest five of all.
        readByIds<Run>(gameIds, (part) =>
          publicRuns(part)
            .gte("date", new Date(now).toISOString())
            .order("date", { ascending: true })
            .limit(5),
        ),
      ]);
      running.sort((a, b) => +new Date(b.date) - +new Date(a.date));
      games.sort((a, b) => +new Date(a.date) - +new Date(b.date));
      const on = running
        .filter((g) => isRunningAllDay(g, now))
        .slice(0, 5)
        .reverse();
      upcomingRuns = [...on, ...games.slice(0, 5)].map((g) => ({
        id: g.id,
        title: g.title,
        sport: g.sport,
        date: g.date,
        allDay: g.all_day,
        location: g.location,
        orgId: g.org_id,
      }));
    }

    let progress: AthleteProgress | null = null;
    if (showGames) {
      const marked = (joinRes.data ?? []).filter((r) => r.attended != null);
      const [dates, hostedRes, lateRes] = await Promise.all([
        readByIds<{ id: string; date: string }>(
          marked.map((r) => r.game_id),
          (part) => supabaseAdmin.from("hosted_games").select("id, date").in("id", part),
        ),
        supabaseAdmin
          .from("hosted_games")
          .select("id", { count: "exact", head: true })
          .eq("host_id", userId)
          .is("cancelled_at", null)
          .lt("date", new Date().toISOString()),
        supabaseAdmin
          .from("late_cancellations")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .eq("cancelled_by", userId),
      ]);
      const dateOf = new Map(dates.map((g) => [g.id, +new Date(g.date)]));
      const history = [...marked]
        .sort((a, b) => (dateOf.get(b.game_id) ?? 0) - (dateOf.get(a.game_id) ?? 0))
        .map((r) => r.attended === true);
      progress = computeAthleteProgress({
        attendedRuns: history.filter(Boolean).length,
        noShows: history.filter((x) => !x).length,
        lateCancels: lateRes.count ?? 0,
        hostedGames: hostedRes.count ?? 0,
        attendedTryouts,
        attendanceHistory: history,
      });
    }

    return { teams, accolades, upcomingRuns, progress };
  });
