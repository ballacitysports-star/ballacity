import { supabase } from "@/integrations/supabase/client";
import { NEW_GAME_LOOKUP_DEADLINE_MS, within } from "@/lib/game-publish";
import { resolveHostSnapshot, type HostSnapshot } from "@/lib/host-snapshot";
import type { MyProfile } from "@/lib/user-prefs-store";

/**
 * The host's name and picture for a new game's card, from the freshest profile there is, so it never falls back to an
 * email-prefix default when the in-memory profile hasn't loaded yet (host-snapshot.test.ts). When the read is late or
 * fails, the in-memory one.
 */
export function hostCard(
  user: { id: string; email?: string | null },
  profile: MyProfile | null,
): Promise<HostSnapshot> {
  return resolveHostSnapshot({
    userId: user.id,
    userEmail: user.email,
    fallback: profile
      ? {
          name: profile.name,
          username: profile.username,
          avatar: profile.avatar,
          rating: profile.stats.sportsmanship,
        }
      : null,
    fetchDbProfile: async (id) => {
      const answer = await within(
        supabase
          .from("profiles")
          .select("display_name, username, avatar_initials, avatar_url")
          .eq("id", id)
          .maybeSingle(),
        NEW_GAME_LOOKUP_DEADLINE_MS,
      );
      return answer?.data ?? null;
    },
  });
}
