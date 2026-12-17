/**
 * Server-only helpers for image moderation. Loaded inside server-fn handlers.
 */
import { isPublicImageBucket } from "@/lib/image-moderation";

/** Columns that may reference an uploaded image URL, cleared when it is removed. */
const REFERENCES: Array<{ table: string; columns: string[]; jsonColumns?: string[] }> = [
  { table: "profiles", columns: ["avatar_url", "cover_url"] },
  { table: "teams", columns: ["avatar", "avatar_url", "cover"] },
  {
    table: "trainer_orgs",
    columns: ["avatar", "avatar_url", "cover_url"],
    jsonColumns: ["photos"],
  },
  { table: "hosted_games", columns: ["image"] },
  { table: "team_posts", columns: ["image_url"] },
];

/** Clear every DB reference pointing at `bucket/path`. Returns rows touched: a failed update is not counted. */
export async function clearImageReferences(admin: any, bucket: string, path: string) {
  const marker = `${bucket}/${path}`;
  let touched = 0;

  for (const ref of REFERENCES) {
    for (const col of ref.columns) {
      const { data: hits } = await admin.from(ref.table).select("id").like(col, `%${marker}%`);
      if (hits?.length) {
        const { error } = await admin
          .from(ref.table)
          .update({ [col]: null })
          .in(
            "id",
            hits.map((h: any) => h.id),
          );
        if (!error) touched += hits.length;
      }
    }
    for (const col of ref.jsonColumns ?? []) {
      const { data: rows } = await admin.from(ref.table).select(`id, ${col}`);
      for (const row of rows ?? []) {
        const arr = (row as any)[col];
        if (!Array.isArray(arr)) continue;
        const next = arr.filter(
          (item: any) =>
            !(typeof item === "string"
              ? item.includes(marker)
              : typeof item?.url === "string" && item.url.includes(marker)),
        );
        if (next.length !== arr.length) {
          const { error } = await admin
            .from(ref.table)
            .update({ [col]: next })
            .eq("id", (row as any).id);
          if (!error) touched += 1;
        }
      }
    }
  }
  return touched;
}

/** A browser-usable URL for a stored object (public URL or short-lived signed URL). */
export async function imageObjectUrl(admin: any, bucket: string, path: string) {
  if (isPublicImageBucket(bucket)) {
    return admin.storage.from(bucket).getPublicUrl(path).data.publicUrl as string;
  }
  const { data } = await admin.storage.from(bucket).createSignedUrl(path, 60 * 60);
  return (data?.signedUrl as string | undefined) ?? null;
}

/** The one read uploaderIds makes; a structural type, since the generated client type is too deep to check against. */
type ModerationOwnerReader = {
  from: (table: "image_moderation") => {
    select: (columns: string) => {
      in: (
        column: string,
        values: string[],
      ) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>;
    };
  };
};

/**
 * Who uploaded each image, keyed `${bucket}/${path}`. Storage's owner when it has one; otherwise the picture's
 * `image_moderation` row: a picture the server published from staging (G3b) has no Storage owner (the migration's
 * trust rule requires a service-key write), and its row is the only record of who sent it. A failed read throws rather
 * than answering "no uploader".
 */
export async function uploaderIds(
  // The service-role client; typed structurally (the generated client type is too deep to check against this).
  admin: unknown,
  objects: { bucket: string; path: string; storageOwner: string | null }[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const missing = objects.filter((o) => !o.storageOwner);
  for (const o of objects) out.set(`${o.bucket}/${o.path}`, o.storageOwner ?? null);
  if (missing.length === 0) return out;
  const { data, error } = await (admin as ModerationOwnerReader)
    .from("image_moderation")
    .select("bucket, path, owner_id")
    .in(
      "path",
      missing.map((o) => o.path),
    );
  if (error) throw new Error("Could not look up who uploaded these images");
  for (const r of (data ?? []) as { bucket: string; path: string; owner_id: string | null }[]) {
    const key = `${r.bucket}/${r.path}`;
    if (out.has(key) && !out.get(key)) out.set(key, r.owner_id ?? null);
  }
  return out;
}
