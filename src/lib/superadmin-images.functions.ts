import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertSuperadmin, getAdmin, writeAudit, throwIfFailed } from "@/lib/superadmin.server";
import { REVIEW_BUCKET_KEYS } from "@/lib/image-moderation";
import { errorInsteadOf } from "@/lib/error-report";
import { IMAGE_STAGING_BUCKET, isLiveClaim, isMemberStagingPath } from "@/lib/image-staging";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

// Vetted sentences, so the Images tool shows them as they are (userErrorMessage passes only vetted text through).
const STAGING_BUSY = FEATURE_ERROR_MESSAGES.imageReviewBusy;
const STAGING_CHANGED = FEATURE_ERROR_MESSAGES.imageReviewChanged;
const STAGING_GONE = FEATURE_ERROR_MESSAGES.imageReviewGone;
const STAGING_NOT_UPLOAD = FEATURE_ERROR_MESSAGES.imageReviewNotUpload;
const STAGING_NOT_DELETED = FEATURE_ERROR_MESSAGES.imageReviewNotDeleted;
const STAGING_REMOVED_NOT_DELETED = FEATURE_ERROR_MESSAGES.imageReviewRemovedNotDeleted;
const STAGING_DELETE_UNCONFIRMED = FEATURE_ERROR_MESSAGES.imageReviewDeleteUnconfirmed;

type StagingDecision = {
  bucket: string;
  path: string;
  owner_id: string | null;
  status: string;
  reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  quarantined_at: string | null;
};

/**
 * Taking back a staging decision this call wrote: "undone" (the row is as it was before), "changed" (another writer's
 * row is there now, and is left alone), or "failed" (the write errored, so the decision may still stand).
 */
type UndoOutcome = "undone" | "changed" | "failed";

/** Narrow a write on image_moderation to the row exactly as this call wrote it, so another writer's row never matches. */
function asWritten<Q extends { eq(c: string, v: string): Q; is(c: string, v: null): Q }>(
  q: Q,
  row: StagingDecision,
): Q {
  let w = q.eq("bucket", row.bucket).eq("path", row.path).eq("status", row.status);
  w = row.reason == null ? w.is("reason", null) : w.eq("reason", row.reason);
  w = row.reviewed_by == null ? w.is("reviewed_by", null) : w.eq("reviewed_by", row.reviewed_by);
  w = row.reviewed_at == null ? w.is("reviewed_at", null) : w.eq("reviewed_at", row.reviewed_at);
  return w;
}

/** Delete the decision row this call inserted, and only that one (another writer's row is left alone). */
async function dropOwnDecision(
  admin: Awaited<ReturnType<typeof getAdmin>>,
  row: StagingDecision,
): Promise<UndoOutcome> {
  const { data, error } = await asWritten(admin.from("image_moderation").delete(), row).select(
    "path",
  );
  if (error) {
    console.error("[superadminReviewImage] could not take back a decision", error.message);
    return "failed";
  }
  return Array.isArray(data) && data.length > 0 ? "undone" : "changed";
}

/**
 * A reviewer's decision on a held original in staging (G3b). The row may belong to a promotion in progress, so it is a
 * compare-and-swap: a live claim is never written over (the promotion owns it), and the row must still be what was
 * read. A claim untouched for STALE_CLAIM_MS was abandoned and may be decided. The staged file must still exist once
 * the row is read: a promotion that finished deletes the file and then its row, so a missing row with a missing file
 * means the picture was published (or refused) and there is nothing here left to decide. Together with promotion's own
 * conditional writes, exactly one side decides what happens to the file.
 */
async function writeStagingDecision(
  admin: Awaited<ReturnType<typeof getAdmin>>,
  stillStaged: () => Promise<boolean>,
  row: StagingDecision,
): Promise<() => Promise<UndoOutcome>> {
  const { data: cur, error } = await admin
    .from("image_moderation")
    .select("status, reason, reviewed_by, reviewed_at, quarantined_at, updated_at")
    .eq("bucket", row.bucket)
    .eq("path", row.path)
    .maybeSingle();
  if (error) throw new Error("Could not read the image's review state");
  if (isLiveClaim(cur, Date.now())) throw new Error(STAGING_BUSY);
  if (!(await stillStaged())) throw new Error(STAGING_GONE);
  if (!cur) {
    const { error: insErr } = await admin.from("image_moderation").insert(row);
    if (insErr) throw new Error(insErr.code === "23505" ? STAGING_CHANGED : insErr.message);
    // A promotion can claim, publish and finish (file, then row) between the file check above and this insert, which
    // then lands on a file that is gone. Look again now that the row is ours; if the file is gone (or cannot be looked
    // up), take back the row just written.
    let stillThere = false;
    try {
      stillThere = await stillStaged();
    } catch (e) {
      await dropOwnDecision(admin, row);
      throw e;
    }
    if (!stillThere) {
      await dropOwnDecision(admin, row);
      throw new Error(STAGING_GONE);
    }
    return () => dropOwnDecision(admin, row);
  }
  let q = admin
    .from("image_moderation")
    .update(row)
    .eq("bucket", row.bucket)
    .eq("path", row.path)
    .eq("status", cur.status)
    .eq("updated_at", cur.updated_at);
  q = cur.reason == null ? q.is("reason", null) : q.eq("reason", cur.reason);
  const { data: hit, error: upErr } = await q.select("path");
  if (upErr) throw new Error(upErr.message);
  if (!hit || hit.length !== 1) throw new Error(STAGING_CHANGED);
  // Undo: write back what was read, only while the row is still exactly what this call wrote. The touch trigger
  // refreshes updated_at, so a stale claim written back reads as live again until STALE_CLAIM_MS has passed.
  return async () => {
    const { data: back, error: backErr } = await asWritten(
      admin.from("image_moderation").update({
        status: cur.status,
        reason: cur.reason ?? null,
        reviewed_by: cur.reviewed_by ?? null,
        reviewed_at: cur.reviewed_at ?? null,
        quarantined_at: cur.quarantined_at ?? null,
      }),
      row,
    ).select("path");
    if (backErr) {
      console.error("[superadminReviewImage] could not take back a decision", backErr.message);
      return "failed";
    }
    return Array.isArray(back) && back.length === 1 ? "undone" : "changed";
  };
}

export const superadminListImages = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      buckets?: string[];
      search?: string;
      status?: string;
      limit?: number;
      offset?: number;
    }) =>
      z
        .object({
          buckets: z.array(z.string().max(60)).optional(),
          search: z.string().max(200).optional(),
          status: z.enum(["all", "pending", "kept", "quarantined", "removed"]).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).optional(),
        })
        .parse(d ?? {}),
  )
  .handler(async ({ context, data }) => {
    await assertSuperadmin(context);
    const admin = await getAdmin();
    const { imageObjectUrl, uploaderIds } = await import("@/lib/image-moderation.server");

    // G3b: staging (held and flagged originals, never published) is listed alongside the destinations.
    const allowed = new Set<string>(REVIEW_BUCKET_KEYS);
    const requested = (data.buckets ?? []).filter((b) => allowed.has(b));
    const buckets = requested.length ? requested : REVIEW_BUCKET_KEYS;

    const { data: rows, error } = await context.supabase.rpc("admin_list_storage_objects", {
      _buckets: buckets,
      _search: data.search ?? undefined,
      _status: data.status ?? "pending",
      _limit: data.limit ?? 60,
      _offset: data.offset ?? 0,
    });
    if (error) throw new Error(error.message);

    const raw = (rows ?? []) as any[];
    // G3b: a `_scan/` scratch copy in staging (a promotion's clean bytes while they are scanned) is not an upload and
    // cannot be decided, so it is not listed. The total is the RPC's as it is (it has no path filter, so it counts
    // scratch copies too): the same on every page, so the page count is stable and every page stays reachable. A page
    // holding a scratch copy therefore shows fewer rows than the page size.
    const list = raw.filter(
      (r) => r.bucket_id !== IMAGE_STAGING_BUCKET || isMemberStagingPath(r.name),
    );
    const total = raw.length > 0 ? Number(raw[0].total ?? raw.length) : 0;

    // G3b: a picture the server published has no Storage owner; its moderation row names the uploader.
    const uploaders = await uploaderIds(
      admin,
      list.map((r) => ({ bucket: r.bucket_id, path: r.name, storageOwner: r.owner ?? null })),
    );
    const uploaderOf = (r: any) => uploaders.get(`${r.bucket_id}/${r.name}`) ?? null;
    const ownerIds = Array.from(new Set(list.map(uploaderOf).filter(Boolean))) as string[];
    const { data: owners, error: ownersError } = ownerIds.length
      ? await admin
          .from("profiles")
          .select("id, display_name, username, suspended_at")
          .in("id", ownerIds)
      : { data: [] as any[], error: null };
    throwIfFailed(ownersError, "Couldn't load images.");
    const ownerMap = new Map((owners ?? []).map((o: any) => [o.id, o]));

    const images = await Promise.all(
      list.map(async (r) => ({
        bucket: r.bucket_id as string,
        path: r.name as string,
        url: await imageObjectUrl(admin, r.bucket_id, r.name),
        size: r.size ? Number(r.size) : null,
        mimetype: (r.mimetype as string) ?? null,
        createdAt: r.created_at as string,
        status: (r.status as string) ?? "pending",
        reason: (r.reason as string) ?? null,
        reviewedAt: (r.reviewed_at as string) ?? null,
        ownerId: uploaderOf(r),
        owner: uploaderOf(r) ? (ownerMap.get(uploaderOf(r)) ?? null) : null,
      })),
    );

    return { total, images };
  });

export const superadminReviewImage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      bucket: string;
      path: string;
      action: string;
      reason?: string;
      suspendOwner?: boolean;
    }) =>
      z
        .object({
          bucket: z.string().max(60),
          path: z.string().min(1).max(500),
          action: z.enum(["keep", "quarantine", "remove", "reopen"]),
          reason: z.string().max(500).optional(),
          suspendOwner: z.boolean().optional(),
        })
        .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertSuperadmin(context);
    const admin = await getAdmin();
    const { clearImageReferences, uploaderIds } = await import("@/lib/image-moderation.server");

    if (!(REVIEW_BUCKET_KEYS as string[]).includes(data.bucket)) {
      throw new Error("Unsupported bucket");
    }
    const { bucket, path, action } = data;
    const reason = data.reason?.trim() || null;
    const isStaging = bucket === IMAGE_STAGING_BUCKET;
    // G3b: in staging only a member's upload is decided; a `_scan/` scratch copy belongs to a promotion's scan.
    if (isStaging && !isMemberStagingPath(path)) throw new Error(STAGING_NOT_UPLOAD);

    let removedRefs = 0;
    let suspendedOwner = false;
    let suspendFailed = false;
    let uploaderNotFound = false;

    // The RPC matches ILIKE '%search%' (newest first), so escape the wildcards and look past near-misses for the exact
    // name. Every row the RPC returns names its bucket and object; a row without them cannot be told from the match.
    const lookUp = async () => {
      const { data: objRows, error } = await context.supabase.rpc("admin_list_storage_objects", {
        _buckets: [bucket],
        _search: path.replace(/[\\%_]/g, (c) => `\\${c}`),
        _status: "all",
        _limit: 200,
        _offset: 0,
      });
      const obj = ((objRows as any[]) ?? []).find(
        (r) => (r.bucket_id ?? bucket) === bucket && (r.name ?? path) === path,
      );
      return { obj, error };
    };
    const findObject = async () => {
      const { obj, error } = await lookUp();
      if (error) throw new Error("Could not look up the image");
      return obj;
    };
    const first = await lookUp();
    if (first.error) {
      // Asked to suspend the uploader but can't tell who it is: stop before anything is cleared or removed.
      if (action === "remove" && data.suspendOwner) {
        throw errorInsteadOf(first.error, "Couldn't look up the uploader. Nothing was removed.");
      }
      // G3b: a held upload is decided only once it is known to be still in staging.
      if (isStaging) throw new Error("Could not look up the image");
    }
    // The uploader, kept on the moderation row whatever the action. A picture the server published (G3b) has no Storage
    // owner, so the row's owner_id is the fallback; writing null over it would lose the only record of who sent it.
    const ownerId =
      (await uploaderIds(admin, [{ bucket, path, storageOwner: first.obj?.owner ?? null }])).get(
        `${bucket}/${path}`,
      ) ?? null;

    const status =
      action === "remove"
        ? "removed"
        : action === "keep"
          ? "kept"
          : action === "quarantine"
            ? "quarantined"
            : "pending";
    const decision = {
      bucket,
      path,
      owner_id: ownerId,
      status,
      reason,
      reviewed_by: action === "reopen" ? null : context.userId,
      reviewed_at: action === "reopen" ? null : new Date().toISOString(),
      quarantined_at: action === "quarantine" ? new Date().toISOString() : null,
    };
    // Staging (G3b): the decision is recorded before the file is touched, so an upload being processed sees it and
    // stops (the compare-and-swap in writeStagingDecision).
    const undoStagingDecision = isStaging
      ? await writeStagingDecision(admin, async () => !!(await findObject()), decision)
      : null;

    if (action === "remove") {
      // A staged file is never referenced (members cannot read staging), so its references are cleared only once it is
      // deleted: a failed delete then changes nothing.
      if (!isStaging) removedRefs = await clearImageReferences(admin, bucket, path);

      const { error: delErr } = await admin.storage.from(bucket).remove([path]);
      if (delErr) {
        // Elsewhere nothing has been recorded yet, as on main.
        if (!undoStagingDecision) throw new Error(delErr.message);
        // Staging: an error does not prove the file is still there (the delete may have gone through and its answer
        // been lost), so it is looked up again. Gone: the delete is done, and the removal goes on as if it had
        // succeeded. Still there: the decision is taken back, so the upload is listed as it was and the reviewer can
        // retry from it; if that fails too, the upload stays marked as removed (Reopen, then Remove, deletes it).
        // Cannot tell: the decision is kept, never taken back over a file that may be gone.
        const stillThere = await findObject().then(
          (obj) => !!obj,
          (e: unknown) => {
            console.error(
              "[superadminReviewImage] could not look the file up after a failed delete",
              e instanceof Error ? e.message : e,
            );
            return null;
          },
        );
        if (stillThere === null) throw errorInsteadOf(delErr, STAGING_DELETE_UNCONFIRMED);
        if (stillThere) {
          const undone = await undoStagingDecision();
          if (undone === "undone") throw errorInsteadOf(delErr, STAGING_NOT_DELETED);
          if (undone === "changed") throw errorInsteadOf(delErr, STAGING_CHANGED);
          throw errorInsteadOf(delErr, STAGING_REMOVED_NOT_DELETED);
        }
        console.error(
          "[superadminReviewImage] the delete reported an error, but the file is gone",
          delErr.message,
        );
      }
      if (isStaging) removedRefs = await clearImageReferences(admin, bucket, path);

      if (data.suspendOwner && ownerId) {
        // The image is gone by now, so a failed suspension is reported, not thrown. The returned rows tell a
        // suspension apart from an update that matched no profile.
        const { data: suspended, error: suspendError } = await admin
          .from("profiles")
          .update({
            suspended_at: new Date().toISOString(),
            suspended_reason: reason ?? "Abusive image upload",
          })
          .eq("id", ownerId)
          .select("id");
        suspendedOwner = !suspendError && suspended?.length === 1;
        suspendFailed = !suspendedOwner;
      } else if (data.suspendOwner) {
        // Say so rather than report a suspension that did not happen (the picture is removed either way).
        uploaderNotFound = true;
      }
    }

    // Destination buckets, as on main: the decision is recorded once the file is gone, so a failed delete leaves the
    // row as it was and the reviewer can simply retry.
    if (!isStaging) {
      const { error: upErr } = await admin
        .from("image_moderation")
        .upsert(decision, { onConflict: "bucket,path" });
      if (upErr) throw new Error(upErr.message);
    }

    await writeAudit(admin, context.userId, {
      action: `image_${action}`,
      targetType: "storage_object",
      targetId: `${bucket}/${path}`,
      reason,
      // What happened, not what was asked for.
      after: { status, removedRefs, suspendedOwner },
    });

    // Why a suspension that was asked for did not happen: no uploader is recorded, or suspending them failed.
    return {
      ok: true,
      status,
      removedRefs,
      suspendedOwner,
      ...(uploaderNotFound ? { uploaderNotFound } : {}),
      ...(suspendFailed ? { suspendFailed } : {}),
    };
  });

export const superadminImageStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertSuperadmin(context);
    const admin = await getAdmin();
    // The buckets the list shows, held uploads in image-staging included. Rows for held reel media live in the same
    // table but are not listed here.
    const { data, error } = await admin
      .from("image_moderation")
      .select("status")
      .in("bucket", REVIEW_BUCKET_KEYS);
    throwIfFailed(error, "Couldn't load the image counts.");
    const counts: Record<string, number> = { pending: 0, kept: 0, quarantined: 0, removed: 0 };
    (data ?? []).forEach((r: any) => {
      counts[r.status] = (counts[r.status] ?? 0) + 1;
    });
    return counts;
  });
