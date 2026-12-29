import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { validateVenueList } from "./venue-address";
import { requireAccountType } from "./account-type-guard";
import { cleanStaffAvatars } from "./inline-image-metadata";

// No field has a `.default()`. Zod would also fill it in for a field that a
// patch leaves out, so saving a new name would reset the rest of the row. A new
// row gets the column defaults.
const TeamShape = z.object({
  id: z.string().min(1).max(200),
  kind: z.enum(["team", "coach"]),
  name: z.string().min(1).max(120),
  handle: z.string().min(1).max(60),
  tagline: z.string().max(200).optional(),
  city: z.string().max(200).optional(),
  founded: z.number().int().nullable().optional(),
  sports: z.array(z.string()).optional(),
  bio: z.string().max(4000).optional(),
  achievements: z.array(z.string()).optional(),
  accent: z.string().max(20).optional(),
  avatar: z.string().max(2048).optional(),
  /** Uploaded logo; `avatar` then holds only the initials. */
  avatar_url: z.string().max(2048).nullable().optional(),
  cover: z.string().max(2000).optional(),
  league: z.string().max(200).nullable().optional(),
  home_court: z.string().max(200).nullable().optional(),
  wins: z.number().int().min(0).optional(),
  losses: z.number().int().min(0).optional(),
  staff: z.array(z.object({ name: z.string(), role: z.string(), avatar: z.string() })).optional(),
  credentials: z.array(z.string()).optional(),
  rate_per_hour: z.number().int().nullable().optional(),
  skill_min: z.number().int().min(1).max(5).optional(),
  skill_max: z.number().int().min(1).max(5).optional(),
  format: z.string().max(120).nullable().optional(),
  formats: z.array(z.string().max(120)).optional(),
  venues: z.array(z.string().max(60)).optional(),
  venue_addresses: z.array(z.string()).optional(),
  verified_venues: z.array(z.string()).optional(),
  venue_geo: z
    .array(
      z.object({
        address: z.string().max(400),
        placeId: z.string().max(200),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      }),
    )
    .optional(),
  primary_venue: z.string().max(300).nullable().optional(),
  cadence: z.string().max(60).nullable().optional(),
  cadences: z.array(z.string().max(60)).optional(),
  positions_needed: z
    .record(z.string(), z.record(z.string(), z.number().int().min(0).max(30)))
    .optional(),
  rating_system: z.enum(["NTRP", "DUPR", "UTR", "PACE", "SELF"]).nullable().optional(),
  rating_min: z.string().max(20).nullable().optional(),
  rating_max: z.string().max(20).nullable().optional(),
  distances: z.array(z.string().max(40)).optional(),
  session_types: z.array(z.string().max(40)).optional(),
  age_groups: z.array(z.enum(["youth", "teen", "adult"])).optional(),
  cancel_cutoff_min: z.number().int().min(0).max(10080).optional(),
  refund_rule: z.enum(["until_cutoff", "before_start", "none"]).optional(),
  late_refund_pct: z.number().int().min(0).max(100).optional(),
  timezone: z.string().max(60).optional(),
  availability_slots: z
    .array(
      z.object({
        day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
        start: z.string().regex(/^\d{2}:\d{2}$/),
        end: z.string().regex(/^\d{2}:\d{2}$/),
        venue: z.string().max(300).optional(),
      }),
    )
    .optional(),
  availability_overrides: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        closed: z.boolean().optional(),
        windows: z
          .array(
            z.object({
              start: z.string().regex(/^\d{2}:\d{2}$/),
              end: z.string().regex(/^\d{2}:\d{2}$/),
              venue: z.string().max(300).optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  availability_rules: z
    .array(
      z.object({
        id: z.string().min(1).max(60),
        label: z.string().max(120).optional(),
        weekdays: z.array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])).min(1),
        start: z.string().regex(/^\d{2}:\d{2}$/),
        end: z.string().regex(/^\d{2}:\d{2}$/),
        venue: z.string().max(300).optional(),
        freq: z.enum(["weekly", "biweekly", "monthly-nth"]),
        interval: z.number().int().min(1).max(12).optional(),
        weekOfMonth: z
          .array(
            z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal("last")]),
          )
          .optional(),
        anchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        until: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      }),
    )
    .optional(),
});

function refineVenues(
  obj: { venue_addresses?: string[]; verified_venues?: string[] },
  ctx: z.RefinementCtx,
) {
  const list = obj.venue_addresses ?? [];
  if (list.length === 0) return;
  const { errors } = validateVenueList(list, obj.verified_venues ?? []);
  errors.forEach((err, i) => {
    if (err)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["venue_addresses", i],
        message: err,
      });
  });
}

export const TeamInput = TeamShape.superRefine(refineVenues);
export const TeamPatch = TeamShape.partial().extend({ id: z.string() }).superRefine(refineVenues);
export type TeamPatchField = keyof z.input<typeof TeamPatch>;

/**
 * Strip fields that aren't real DB columns before writing to Supabase, and
 * (G3) the location and camera tags from staff photos, which the edit screens
 * send inline as data URLs and the row stores as they come.
 */
function stripNonDbFields<
  T extends { verified_venues?: unknown; staff?: { name: string; role: string; avatar: string }[] },
>(input: T) {
  const { verified_venues: _v, ...rest } = input;
  void _v;
  return rest.staff ? { ...rest, staff: cleanStaffAvatars(rest.staff) } : rest;
}

/**
 * Every team and coach profile the signed-in viewer may read (row level
 * security decides which). Needs a session: a signed-out visitor gets the
 * short public description from `getPublicTeam` instead, because this returns
 * whole rows (owner, staff, availability, refund rules).
 */
export const listTeams = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase
      .from("teams")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return data ?? [];
  });

export const listMyTeams = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase
      .from("teams")
      .select("id, name, kind, handle, avatar")
      .eq("owner_id", context.userId)
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return (data ?? []) as {
      id: string;
      name: string;
      kind: "team" | "coach";
      handle: string;
      avatar: string;
    }[];
  });

export const createTeam = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => TeamInput.parse(input))
  .handler(async ({ data, context }) => {
    await requireAccountType(
      context.supabase,
      context.userId,
      data.kind === "coach" ? "trainer" : "team",
    );
    const clean = stripNonDbFields(data);
    const { data: row, error } = await context.supabase
      .from("teams")
      .insert({ ...clean, owner_id: context.userId })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    return row;
  });

export const updateTeam = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => TeamPatch.parse(input))
  .handler(async ({ data, context }) => {
    const { id, ...patch } = data;
    const clean = stripNonDbFields(patch);
    const { data: row, error } = await context.supabase
      .from("teams")
      .update(clean)
      .eq("id", id)
      .eq("owner_id", context.userId)
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    return row;
  });

export const deleteTeam = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ id: z.string() }).parse(input))
  .handler(async ({ data, context }) => {
    const { error } = await context.supabase
      .from("teams")
      .delete()
      .eq("id", data.id)
      .eq("owner_id", context.userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });
