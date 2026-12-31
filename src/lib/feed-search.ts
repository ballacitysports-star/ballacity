import { fallback } from "@tanstack/zod-adapter";
import { z } from "zod";

// URL-persisted feed state. Refreshing or sharing the URL preserves search
// text, sport chip, sort, distance cap, position, day, view/density toggles, and
// section flags. Values fall back to defaults when malformed or absent.
export const feedSearchSchema = z.object({
  q: fallback(z.string(), "").default(""),
  sport: fallback(z.string(), "").default(""),
  sort: fallback(z.string(), "").default(""),
  dist: fallback(z.number().nullable(), null).default(null),
  pos: fallback(z.string(), "").default(""),
  // "Any day · Today · Tomorrow · This weekend" (src/lib/feed-day.ts).
  day: fallback(z.string(), "").default(""),
  view: fallback(z.string(), "").default(""),
  density: fallback(z.string(), "").default(""),
  urgent: fallback(z.boolean().optional(), undefined).default(undefined),
  foryou: fallback(z.boolean().optional(), undefined).default(undefined),
  hosted: fallback(z.boolean().optional(), undefined).default(undefined),
  joined: fallback(z.boolean().optional(), undefined).default(undefined),
  free: fallback(z.boolean().optional(), undefined).default(undefined),
  paid: fallback(z.boolean().optional(), undefined).default(undefined),
  tab: fallback(z.string(), "upcoming").default("upcoming"),
  // Home feed type chips (docs/design/home-feed.md, slice D).
  type: fallback(z.string(), "all").default("all"),
});

export type FeedSearch = z.infer<typeof feedSearchSchema>;
