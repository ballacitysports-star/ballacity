import { formatDatedWhen } from "@/lib/format";
import type { PublicGameSeo } from "@/lib/city-seo";
import { ogImageUrl, pageHead } from "@/lib/seo";

const GENERIC_TITLE = "Pickup game";
const GENERIC_DESCRIPTION = "See the details for this pickup game and request a spot on BallaCity.";

/**
 * Head metadata for /games/<id>. `seo` is non-null only for a game that is public to
 * everyone (getPublicGameSeo); anything else gets one generic, noindex head that is
 * identical for every game, so the title, description, Open Graph and Twitter tags and
 * the share-card URL say nothing about a restricted game or whether it exists.
 */
export function gamePageHead(gameId: string, seo: PublicGameSeo | null) {
  if (!seo) {
    return pageHead({
      path: `/games/${gameId}`,
      title: `${GENERIC_TITLE} — BallaCity`,
      description: GENERIC_DESCRIPTION,
      ogType: "article",
      noindex: true,
      image: ogImageUrl({
        kind: "game",
        title: GENERIC_TITLE,
        subtitle: "Pickup game on BallaCity",
      }),
    });
  }
  return pageHead({
    path: `/games/${gameId}`,
    title: `${seo.title} — BallaCity`,
    description: (seo.description || GENERIC_DESCRIPTION).slice(0, 155),
    ogType: "article",
    noindex: false,
    image: ogImageUrl({
      kind: "game",
      title: seo.title,
      subtitle: [seo.sport, seo.neighborhood || seo.location].filter(Boolean).join(" • "),
      meta: [
        formatDatedWhen({ date: seo.date }),
        seo.location,
        seo.price ? `$${seo.price}` : "Free",
      ],
    }),
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "SportsEvent",
      name: seo.title,
      startDate: seo.date,
      location: { "@type": "Place", name: seo.location, address: seo.neighborhood },
      sport: seo.sport,
      url: `https://ballacity.com/games/${gameId}`,
    },
  });
}

/** How long the game page's loader waits for the head's public facts before it uses the generic head. */
export const GAME_SEO_DEADLINE_MS = 3000;

/**
 * Reads the game page's head facts (getPublicGameSeo), but never for longer than `deadlineMs`.
 *
 * The router shows /games/<id> only once its loader has finished. That holds on a first load (the
 * server renders nothing until then) and on a tap from inside the app (an Alerts invite, a feed
 * card), where the old screen stays up until then. The facts only decorate the tab title and the
 * share card, so a slow read must not hold the page: at the deadline this answers null, which
 * gives the generic, noindex head (gamePageHead), as a failed read always has. A late answer is
 * dropped.
 */
export async function loadGameSeoWithin(
  load: () => Promise<PublicGameSeo | null>,
  deadlineMs: number = GAME_SEO_DEADLINE_MS,
): Promise<PublicGameSeo | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs);
  });
  try {
    return await Promise.race([load().catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
