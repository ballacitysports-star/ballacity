import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { assertModerator } from "@/lib/moderation.server";
import { errorInsteadOf } from "@/lib/error-report";
import { getAdmin, writeAudit } from "@/lib/superadmin.server";
import {
  FACILITY_NOT_FOUND_MESSAGE,
  FACILITY_READ_FAILED_MESSAGE,
  FEATURED_COUNT_FAILED_MESSAGE,
  FEATURED_LIMIT_MESSAGE,
  MAX_FEATURED_ORGS,
  canFeatureAnother,
} from "@/lib/featured-orgs";
import { CLAIM_READ_FAILED_MESSAGE } from "@/lib/listing-claims";
import {
  UNCLAIMED_LISTING_INPUT,
  createUnclaimedListingRecord,
  type UnclaimedListingInput,
} from "@/lib/listings-create.server";

export type ListingSubjectType = "team" | "gym";

/**
 * `listing_claims` and the listing RPCs are newer than the checked-in generated
 * types, so they are reached through an untyped handle — the same escape hatch
 * `transfer_team_ownership` already uses. Regenerating types will not break this.
 */
const untyped = (client: unknown) => client as any;

export type UnclaimedListing = {
  subjectType: ListingSubjectType;
  id: string;
  name: string;
  handle: string | null;
  city: string | null;
  listedAt: string | null;
  createdAt: string;
  pendingClaims: number;
};

export type PendingClaim = {
  id: string;
  subjectType: ListingSubjectType;
  subjectId: string;
  subjectName: string;
  userId: string;
  claimantName: string;
  message: string | null;
  evidenceUrl: string | null;
  createdAt: string;
  status: "pending" | "needs_info";
  /** What the claimant said their connection is; null on claims filed before it was asked. */
  relationship: string | null;
  attestedAt: string | null;
  /** The reviewer's open question, while the claim waits on the claimant. */
  infoRequest: string | null;
  /** Other open claims on the same listing. */
  competingClaims: number;
};

const SUBJECT = z.enum(["team", "gym"]);

/**
 * What the staff listings panel's reads throw when the database read fails (errorInsteadOf): words, never the
 * database's text. A failed read is not an empty list, a "Deleted listing" or a count of 0. The panel shows its own
 * error with "Try again". A write whose read fails (reviewClaim, setOrgFeatured) changes nothing and throws the words
 * in listing-claims.ts and featured-orgs.ts, which adminListingErrorMessage shows as they are.
 */
const CLAIMS_READ_FAILED = "Couldn't load the claims. Please try again.";
const UNCLAIMED_READ_FAILED = "Couldn't load unclaimed listings. Please try again.";
const FEATURABLE_READ_FAILED = "Couldn't load gyms. Please try again.";

export const listingsCheck = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.rpc("is_moderator", {
      _user_id: context.userId,
    });
    // A failed read is not a "no". Throwing lets /admin/listings offer "Try again" (after retrying a first check; a
    // failed re-check offers it at once), instead of sending a moderator home as if they were a member. Only an
    // explicit true grants access.
    if (error) throw new Error(error.message);
    return { isModerator: data === true, userId: context.userId };
  });

export const listUnclaimedListings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { search?: string } | undefined) =>
    z.object({ search: z.string().max(120).optional() }).parse(d ?? {}),
  )
  .handler(async ({ context, data }): Promise<UnclaimedListing[]> => {
    await assertModerator(context);
    const admin = await getAdmin();
    const search = (data.search ?? "").trim();
    const like = `%${search.replace(/[%_]/g, (m) => `\\${m}`)}%`;

    let teamQ = admin
      .from("teams")
      .select("id, name, handle, city, listed_at, created_at")
      .is("owner_id", null)
      .order("created_at", { ascending: false })
      .limit(100);
    let gymQ = admin
      .from("trainer_orgs")
      .select("id, name, handle, city, listed_at, created_at")
      .is("owner_id", null)
      .order("created_at", { ascending: false })
      .limit(100);
    if (search) {
      teamQ = teamQ.or(`name.ilike.${like},handle.ilike.${like},city.ilike.${like}`);
      gymQ = gymQ.or(`name.ilike.${like},handle.ilike.${like},city.ilike.${like}`);
    }

    const [teams, gyms, claims] = await Promise.all([
      teamQ,
      gymQ,
      untyped(admin)
        .from("listing_claims")
        .select("subject_type, subject_id")
        .eq("status", "pending"),
    ]);
    const failed = teams.error ?? gyms.error ?? claims.error;
    if (failed) throw errorInsteadOf(failed, UNCLAIMED_READ_FAILED);

    const pending = new Map<string, number>();
    for (const c of (claims.data ?? []) as any[]) {
      const key = `${c.subject_type}:${c.subject_id}`;
      pending.set(key, (pending.get(key) ?? 0) + 1);
    }

    const shape = (rows: any[], subjectType: ListingSubjectType): UnclaimedListing[] =>
      rows.map((r) => ({
        subjectType,
        id: String(r.id),
        name: r.name,
        handle: r.handle ?? null,
        city: r.city ?? null,
        listedAt: r.listed_at ?? null,
        createdAt: r.created_at,
        pendingClaims: pending.get(`${subjectType}:${r.id}`) ?? 0,
      }));

    return [...shape(teams.data ?? [], "team"), ...shape(gyms.data ?? [], "gym")].sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : -1,
    );
  });

export const createUnclaimedListing = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: UnclaimedListingInput) => UNCLAIMED_LISTING_INPUT.parse(d))
  .handler(async ({ context, data }) => {
    await assertModerator(context);

    const { id } = await createUnclaimedListingRecord(context.supabase, data);

    await writeAudit(await getAdmin(), context.userId, {
      action: "listing.create_unclaimed",
      targetType: data.subjectType === "team" ? "team" : "org",
      targetId: id,
      after: { name: data.name, handle: data.handle, city: data.city ?? null, ownerId: null },
    });

    return { id, subjectType: data.subjectType };
  });

export const listPendingClaims = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<PendingClaim[]> => {
    await assertModerator(context);
    const admin = await getAdmin();

    const { data: claims, error: claimsErr } = await untyped(admin)
      .from("listing_claims")
      .select(
        "id, subject_type, subject_id, user_id, message, evidence_url, created_at, status, relationship, attested_at, info_request",
      )
      .in("status", ["pending", "needs_info"])
      .order("created_at", { ascending: true })
      .limit(200);
    if (claimsErr) throw errorInsteadOf(claimsErr, CLAIMS_READ_FAILED);
    const rows: any[] = claims ?? [];
    if (!rows.length) return [];

    const teamIds = rows.filter((r) => r.subject_type === "team").map((r) => r.subject_id);
    const gymIds = rows.filter((r) => r.subject_type === "gym").map((r) => r.subject_id);
    const [teams, gyms, profiles] = await Promise.all([
      teamIds.length
        ? admin.from("teams").select("id, name").in("id", teamIds)
        : Promise.resolve({ data: [] as any[], error: null }),
      gymIds.length
        ? admin.from("trainer_orgs").select("id, name").in("id", gymIds)
        : Promise.resolve({ data: [] as any[], error: null }),
      admin
        .from("profiles")
        .select("id, display_name, username")
        .in("id", [...new Set(rows.map((r) => r.user_id))]),
    ]);
    // A failed name lookup would put "Deleted listing" or "Someone" on a claim that can be approved.
    const lookupErr = teams.error ?? gyms.error ?? profiles.error;
    if (lookupErr) throw errorInsteadOf(lookupErr, CLAIMS_READ_FAILED);

    const names = new Map<string, string>();
    for (const t of teams.data ?? []) names.set(`team:${t.id}`, t.name);
    for (const g of gyms.data ?? []) names.set(`gym:${g.id}`, g.name);
    const people = new Map<string, string>();
    for (const p of profiles.data ?? [])
      people.set(p.id, p.display_name || p.username || "Someone");

    const open = new Map<string, number>();
    for (const r of rows) {
      const k = `${r.subject_type}:${r.subject_id}`;
      open.set(k, (open.get(k) ?? 0) + 1);
    }

    return rows.map((r) => ({
      id: r.id,
      subjectType: r.subject_type as ListingSubjectType,
      subjectId: r.subject_id,
      subjectName: names.get(`${r.subject_type}:${r.subject_id}`) ?? "Deleted listing",
      userId: r.user_id,
      claimantName: people.get(r.user_id) ?? "Someone",
      message: r.message ?? null,
      evidenceUrl: r.evidence_url ?? null,
      createdAt: r.created_at,
      status: r.status,
      relationship: r.relationship ?? null,
      attestedAt: r.attested_at ?? null,
      infoRequest: r.info_request ?? null,
      competingClaims: (open.get(`${r.subject_type}:${r.subject_id}`) ?? 1) - 1,
    }));
  });

export const reviewClaim = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: { claimId: string; action: "approve" | "deny" | "request_info"; reason?: string }) =>
      z
        .object({
          claimId: z.string().uuid(),
          action: z.enum(["approve", "deny", "request_info"]),
          reason: z.string().trim().max(500).optional(),
        })
        .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const admin = await getAdmin();

    // Snapshot before the write so the audit entry records what actually changed. A failed read stops here, before
    // any rpc: the entry would name no listing. No row is the rpc's to refuse (CLAIM_NOT_FOUND).
    const { data: claim, error: claimErr } = await untyped(admin)
      .from("listing_claims")
      .select("subject_type, subject_id, user_id")
      .eq("id", data.claimId)
      .maybeSingle();
    if (claimErr) throw errorInsteadOf(claimErr, CLAIM_READ_FAILED_MESSAGE);

    const rpc = untyped(context.supabase).rpc.bind(context.supabase) as (
      n: string,
      a: Record<string, unknown>,
    ) => Promise<any>;
    if (data.action === "request_info") {
      // The note goes to the claimant as written; it is their question, not an internal note.
      const { error } = await rpc("request_listing_claim_info", {
        _claim: data.claimId,
        _note: data.reason ?? null,
      });
      if (error) throw new Error(error.message);
      await writeAudit(admin, context.userId, {
        action: "listing.claim_request_info",
        targetType: claim?.subject_type === "gym" ? "org" : "team",
        targetId: claim?.subject_id ?? null,
        reason: data.reason ?? null,
        after: { claimId: data.claimId, status: "needs_info" },
      });
      return { ok: true };
    }

    const { error } =
      data.action === "approve"
        ? await rpc("approve_listing_claim", { _claim: data.claimId })
        : await rpc("deny_listing_claim", { _claim: data.claimId, _reason: data.reason ?? null });
    if (error) throw new Error(error.message);

    await writeAudit(admin, context.userId, {
      action: data.action === "approve" ? "listing.claim_approve" : "listing.claim_deny",
      targetType: claim?.subject_type === "gym" ? "org" : "team",
      targetId: claim?.subject_id ?? null,
      reason: data.reason ?? null,
      before: { ownerId: null },
      after:
        data.action === "approve"
          ? { ownerId: claim?.user_id ?? null, claimId: data.claimId }
          : { ownerId: null, claimId: data.claimId },
    });

    return { ok: true };
  });

export type FeaturableOrg = {
  id: string;
  name: string;
  handle: string;
  city: string | null;
  featuredAt: string | null;
};

/** Gyms a moderator can feature, featured ones first. */
export const listFeaturableOrgs = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { search?: string } | undefined) =>
    z.object({ search: z.string().max(120).optional() }).parse(d ?? {}),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const admin = await getAdmin();
    const search = (data.search ?? "").trim();
    const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`).replace(/[,()"]/g, " ")}%`;

    let q = admin
      .from("trainer_orgs")
      .select("id, name, handle, city, featured_at")
      .order("featured_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(50);
    if (search) q = q.or(`name.ilike.${like},handle.ilike.${like},city.ilike.${like}`);
    const { data: rows, error } = await q;
    if (error) throw errorInsteadOf(error, FEATURABLE_READ_FAILED);

    const {
      count,
      error: countErr,
      status: countStatus,
    } = await admin
      .from("trainer_orgs")
      .select("id", { count: "exact", head: true })
      .not("featured_at", "is", null);
    // A HEAD read can fail with no error and no count (a 404 answers 204): no count is not 0 featured.
    if (countErr || typeof count !== "number") {
      throw errorInsteadOf(countErr ?? { status: countStatus }, FEATURABLE_READ_FAILED);
    }

    return {
      max: MAX_FEATURED_ORGS,
      featuredCount: count,
      orgs: (rows ?? []).map((r): FeaturableOrg => ({
        id: r.id,
        name: r.name,
        handle: r.handle,
        city: r.city ?? null,
        featuredAt: r.featured_at ?? null,
      })),
    };
  });

export const setOrgFeatured = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { orgId: string; featured: boolean }) =>
    z.object({ orgId: z.string().uuid(), featured: z.boolean() }).parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertModerator(context);
    const admin = await getAdmin();

    const { data: org, error: orgErr } = await admin
      .from("trainer_orgs")
      .select("id, name, featured_at")
      .eq("id", data.orgId)
      .maybeSingle();
    if (orgErr) throw errorInsteadOf(orgErr, FACILITY_READ_FAILED_MESSAGE);
    if (!org) throw new Error(FACILITY_NOT_FOUND_MESSAGE);
    if (!!org.featured_at === data.featured) return { ok: true, featuredAt: org.featured_at };

    if (data.featured) {
      const {
        count,
        error: countErr,
        status: countStatus,
      } = await admin
        .from("trainer_orgs")
        .select("id", { count: "exact", head: true })
        .not("featured_at", "is", null);
      // An unknown count must not skip the cap: refuse before writing anything. A HEAD read can fail with no error
      // and no count, so a missing count is unknown too, never 0.
      if (countErr || typeof count !== "number") {
        throw errorInsteadOf(countErr ?? { status: countStatus }, FEATURED_COUNT_FAILED_MESSAGE);
      }
      if (!canFeatureAnother(count)) {
        throw new Error(FEATURED_LIMIT_MESSAGE);
      }
    }

    const featuredAt = data.featured ? new Date().toISOString() : null;
    const { error } = await admin
      .from("trainer_orgs")
      .update({ featured_at: featuredAt })
      .eq("id", data.orgId);
    if (error) throw new Error(error.message);

    await writeAudit(admin, context.userId, {
      action: data.featured ? "listing.feature" : "listing.unfeature",
      targetType: "org",
      targetId: data.orgId,
      before: { featuredAt: org.featured_at },
      after: { featuredAt },
      metadata: { name: org.name },
    });
    return { ok: true, featuredAt };
  });
