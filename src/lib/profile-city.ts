/**
 * The city on a member's profile, saved from the first post they say it on ("Where can you play?"), so that it is asked
 * once. Setup and Edit profile save it with the rest of their forms (profile-form-save.ts).
 */
import { supabase } from "@/integrations/supabase/client";
import { setProfileOverrides } from "@/lib/user-prefs-store";

/** As long as the profile's city can be (profile-payload.ts). */
const CITY_MAX = 80;

/** Whether what was typed as an area can stand as a city on a profile: a street address or a court's name may not. */
export function readsAsCity(area: string): boolean {
  const text = area.trim();
  return text.length > 1 && text.length <= CITY_MAX && !/\d/.test(text);
}

/**
 * Saves the city of the signed-in member where the profile has none; a city already there stays. It never throws: the
 * post it came with has gone out, and an area that was not kept is only asked again.
 */
export async function saveCityIfNone(userId: string, area: string): Promise<void> {
  const city = area.trim();
  try {
    const { data: auth } = await supabase.auth.getSession();
    if (auth.session?.user.id !== userId) return;
    const { data, error } = await supabase
      .from("profiles")
      .update({ city })
      .eq("id", userId)
      .or('city.is.null,city.eq.""')
      .select("id");
    if (error || !data?.length) return;
    setProfileOverrides(userId, { city });
  } catch {
    /* asked again next time */
  }
}
