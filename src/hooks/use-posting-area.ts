import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { isManagedUser } from "@/lib/managed-children";
import { useMyPrivacy } from "@/lib/privacy";
import { readsAsCity, saveCityIfNone } from "@/lib/profile-city";

/**
 * What the two posting forms do with "Where can you play?".
 *
 * A post needs an area: without one it goes out and no host near the member ever finds it. That holds for a confirmed
 * adult who decides about their own account. The database keeps no position for anybody else, so an area would not help
 * them to be found, and nobody who may be a minor has to say where they are: for them it stays optional. A member whose
 * location is set to Hidden is not asked at all: the database takes the area off their posts whatever they type.
 *
 * The first area an adult gives becomes the city on their profile, so that the next post and Home have it too, and only
 * while it is known that the profile has no city and that the location is not hidden.
 *
 * `profileCity` is the city as it is saved, "" for none and null while that is not known.
 */
export function usePostingArea(profileCity: string | null) {
  const { user } = useAuth();
  const { status } = useMyChildStatus();
  const { prefs } = useMyPrivacy();
  const precision = prefs?.location_precision;
  const hidden = precision === "hidden";
  const adult =
    !!user && !isManagedUser(user) && status?.cohort === "adult" && !status.ageReviewRequired;
  const becomesCity = (area: string) =>
    adult && !!precision && !hidden && profileCity === "" && readsAsCity(area);
  return {
    hidden,
    /** Whether a post waits for an area. */
    required: adult && !hidden,
    /** Whether this area will be saved to the profile with the post. The field says so. */
    becomesCity,
    /** After the post went out. */
    keep: (area: string) => {
      if (user && becomesCity(area)) void saveCityIfNone(user.id, area);
    },
  };
}
