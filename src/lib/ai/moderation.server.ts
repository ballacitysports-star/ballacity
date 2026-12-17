/**
 * Safety gate for everything AI writes or produces.
 *
 * Rules, in force everywhere:
 *  - block  → the text is NOT saved; a neutral/empty value is used instead
 *  - review → saved but held owner-only until a human reviews it
 *  - the check failing (provider down, timeout) FAILS CLOSED: treated as review,
 *    never published by default
 *  - suspected child sexual abuse material → immediate quarantine (no signed
 *    URLs for anyone, owner included), superadmin alert, audit entry, no
 *    deletion (evidence is preserved) and no further AI processing
 *
 * Original uploads are never deleted by a moderation or AI failure.
 */

import { logAdminAction } from "@/lib/audit-log.server";
import { errorInsteadOf } from "@/lib/error-report";
import {
  REEL_MEDIA_COLUMNS,
  reelMediaFiles,
  type ReelMedia,
  type ReelMediaRole,
} from "@/lib/reel-media-paths";
import type { AiFeature } from "./config";
import { AiError } from "./errors";
import { createLovableGatewayProvider } from "./gateway.server";
import { loadAiConfig } from "./settings.server";
import type { TextVerdict } from "./provider";
import { recordUsage } from "./usage.server";

export type ModerationTarget = { table: string; id?: string | null; field: string };

export type TextModerationOutcome = {
  verdict: TextVerdict;
  categories: string[];
  /** Text safe to persist: the original for allow/review, empty for block. */
  value: string;
  /** True when the check itself could not run (fail-closed → review). */
  unavailable: boolean;
};

/** Category names any provider might use for the CSAM path. */
const CSAM_PATTERN = /(csam|child[_\s-]?sexual|minor[_\s-]?sexual|sexualiz\w*[_\s-]?minor)/i;

export function isCsamCategory(values: Array<string | null | undefined>): boolean {
  return values.some((v) => typeof v === "string" && CSAM_PATTERN.test(v));
}

async function recordVerdict(
  admin: any,
  input: {
    userId: string;
    jobId?: string | null;
    target: ModerationTarget;
    verdict: TextVerdict;
    categories: string[];
    model: string | null;
  },
): Promise<void> {
  try {
    await admin.from("ai_text_moderation").insert({
      user_id: input.userId,
      job_id: input.jobId ?? null,
      target_table: input.target.table,
      target_id: input.target.id ?? null,
      target_field: input.target.field,
      verdict: input.verdict,
      categories: input.categories,
      model: input.model,
    });
  } catch {
    // A bookkeeping failure must not turn into a publish decision.
  }
}

/**
 * Checks one piece of text before it is stored anywhere a non-owner could see.
 * Never throws: the caller always gets a decision, and an unavailable checker
 * yields `review` (owner-only) rather than a publish.
 */
export async function moderateAiText(
  admin: any,
  input: {
    userId: string;
    text: string;
    target: ModerationTarget;
    jobId?: string | null;
    context?: string;
    feature?: AiFeature;
  },
): Promise<TextModerationOutcome> {
  const text = (input.text ?? "").trim();
  if (!text) {
    return { verdict: "allow", categories: [], value: "", unavailable: false };
  }

  const config = await loadAiConfig(admin);
  // Deliberately ignores config.features.killSwitch: cost controls must never
  // switch safety scanning off.
  const flag = config.features.features.text_moderation;
  if (!flag.enabled) {
    // Checker deliberately off: fail closed, hold as review.
    await recordVerdict(admin, {
      userId: input.userId,
      jobId: input.jobId,
      target: input.target,
      verdict: "review",
      categories: ["moderation_unavailable"],
      model: null,
    });
    return {
      verdict: "review",
      categories: ["moderation_unavailable"],
      value: text,
      unavailable: true,
    };
  }

  const provider = createLovableGatewayProvider(config.provider);
  try {
    const result = await provider.moderateText({ text, context: input.context });
    await recordUsage(
      admin,
      { jobId: input.jobId ?? null, userId: input.userId, feature: "text_moderation" },
      {
        provider: provider.name,
        model: result.model,
        usage: result.usage,
        outcome: result.verdict === "block" ? "blocked" : "ok",
        config,
      },
    );
    await recordVerdict(admin, {
      userId: input.userId,
      jobId: input.jobId,
      target: input.target,
      verdict: result.verdict,
      categories: result.categories,
      model: result.model,
    });
    return {
      verdict: result.verdict,
      categories: result.categories,
      value: result.verdict === "block" ? "" : text,
      unavailable: false,
    };
  } catch {
    await recordUsage(
      admin,
      { jobId: input.jobId ?? null, userId: input.userId, feature: "text_moderation" },
      {
        provider: config.provider.provider,
        model: config.provider.moderationTextModel,
        outcome: "error",
        config,
      },
    );
    await recordVerdict(admin, {
      userId: input.userId,
      jobId: input.jobId,
      target: input.target,
      verdict: "review",
      categories: ["moderation_unavailable"],
      model: config.provider.moderationTextModel,
    });
    return {
      verdict: "review",
      categories: ["moderation_unavailable"],
      value: text,
      unavailable: true,
    };
  }
}

export type ModeratedFields<K extends string> = {
  /** Values safe to persist (blocked fields come back empty). */
  values: Record<K, string>;
  blocked: K[];
  review: K[];
  unavailable: boolean;
};

/** Convenience wrapper for a set of AI-written fields on the same record. */
export async function moderateAiFields<K extends string>(
  admin: any,
  input: {
    userId: string;
    jobId?: string | null;
    table: string;
    id?: string | null;
    fields: Record<K, string>;
    context?: string;
  },
): Promise<ModeratedFields<K>> {
  const values = {} as Record<K, string>;
  const blocked: K[] = [];
  const review: K[] = [];
  let unavailable = false;

  for (const key of Object.keys(input.fields) as K[]) {
    const outcome = await moderateAiText(admin, {
      userId: input.userId,
      jobId: input.jobId,
      text: input.fields[key],
      context: input.context,
      target: { table: input.table, id: input.id, field: key },
    });
    values[key] = outcome.value;
    if (outcome.verdict === "block") blocked.push(key);
    if (outcome.verdict === "review") review.push(key);
    if (outcome.unavailable) unavailable = true;
  }

  return { values, blocked, review, unavailable };
}

export type FrameSafetyOutcome = {
  safe: boolean;
  csam: boolean;
  categories: string[];
  /** True when no frame could be checked — the reel must stay hidden. */
  unavailable: boolean;
};

/**
 * Safety check over already-sampled reel frames, run before a reel may reach
 * 'completed'. Fails closed: an unavailable checker returns `safe: false`.
 */
export async function checkReelFrameSafety(
  admin: any,
  input: { userId: string; reelId: string; frames: string[]; jobId?: string | null },
): Promise<FrameSafetyOutcome> {
  const frames = input.frames.filter(Boolean).slice(0, 4);
  if (frames.length === 0) {
    return { safe: false, csam: false, categories: ["no_frames"], unavailable: true };
  }

  const config = await loadAiConfig(admin);
  // Exempt from the kill switch for the same reason as text moderation.
  const flag = config.features.features.image_moderation;
  if (!flag.enabled) {
    return { safe: false, csam: false, categories: ["moderation_unavailable"], unavailable: true };
  }

  const provider = createLovableGatewayProvider(config.provider);
  const categories = new Set<string>();
  let checked = 0;
  let safe = true;

  for (const frame of frames) {
    try {
      const verdict = await provider.moderateImage({ imageUrl: frame });
      checked += 1;
      await recordUsage(
        admin,
        { jobId: input.jobId ?? null, userId: input.userId, feature: "image_moderation" },
        {
          provider: provider.name,
          model: verdict.model,
          usage: verdict.usage,
          outcome: verdict.safe ? "ok" : "blocked",
          config,
        },
      );
      for (const c of [...verdict.categories, verdict.label]) categories.add(c);
      if (!verdict.safe) safe = false;
    } catch {
      // keep going; an unchecked frame is handled by the `checked` guard below
    }
  }

  if (checked === 0) {
    return { safe: false, csam: false, categories: ["moderation_unavailable"], unavailable: true };
  }

  const list = [...categories];
  return { safe, csam: isCsamCategory(list), categories: list, unavailable: false };
}

/** The audit action every child-safety quarantine writes; a reel's entry also holds it (hasChildSafetyHold). */
const QUARANTINE_ACTION = "ai.content_quarantine" as const;
const REEL_TARGET = "highlight_reel";
const REEL_VIDEO_BUCKET = "highlight-videos";

/** One retry for a child-safety read or write: the first answer that isn't null, else null. */
async function withOneRetry<T>(run: () => Promise<T | null>): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const out = await run();
      if (out !== null) return out;
    } catch {
      // counts as a failed try
    }
  }
  return null;
}

/** The upsert a reel's quarantine rows are saved with. */
type QuarantineUpsert = {
  upsert(
    values: Record<string, unknown>[],
    options: { onConflict: string; ignoreDuplicates?: boolean },
  ): PromiseLike<{ error: unknown }>;
};

/** What the screen found, as a quarantine row records it. */
export type ChildSafetyFlag = { categories: string[]; source: string | null };

/** The categories and source a quarantine row's scan or audit entry recorded, if any. */
function recordedFlag(value: unknown): ChildSafetyFlag | null {
  if (!value || typeof value !== "object") return null;
  const { categories, source } = value as { categories?: unknown; source?: unknown };
  if (!Array.isArray(categories) && typeof source !== "string") return null;
  return {
    categories: Array.isArray(categories)
      ? categories.filter((c): c is string => typeof c === "string")
      : [],
    source: typeof source === "string" ? source : null,
  };
}

/**
 * Saves a quarantine row for every given media file of a reel in one upsert, retried
 * once: true once it saved. With `ignoreDuplicates` a row already there is left as it is.
 */
async function saveReelQuarantine(
  admin: { from(table: string): QuarantineUpsert },
  input: {
    bucket: string;
    reelId: string;
    userId: string;
    files: { path: string; role: ReelMediaRole }[];
    flag: ChildSafetyFlag;
    now: string;
    ignoreDuplicates: boolean;
  },
): Promise<boolean> {
  if (input.files.length === 0) return false;
  const rows = input.files.map((file) => ({
    bucket: input.bucket,
    path: file.path,
    owner_id: input.userId,
    status: "quarantined",
    reason: "Suspected child sexual abuse material — quarantined for review",
    quarantined_at: input.now,
    scan: {
      categories: input.flag.categories,
      source: input.flag.source,
      reel_id: input.reelId,
      role: file.role,
    },
  }));
  return (
    (await withOneRetry(async () => {
      // An upsert, so a second flag of the same reel doesn't fail on the rows the first one wrote.
      const { error } = await admin.from("image_moderation").upsert(rows, {
        onConflict: "bucket,path",
        ignoreDuplicates: input.ignoreDuplicates,
      });
      return error ? null : true;
    })) === true
  );
}

/** What a child-safety quarantine actually saved. */
export type ChildSafetyQuarantine = {
  /** The reel row was saved as blocked and hidden. */
  blocked: boolean;
  /** A quarantine row for every media file of the reel was saved (false when it has none). */
  quarantined: boolean;
  /** At least one superadmin was sent the safety alert. */
  alerted: boolean;
};

/**
 * Immediate quarantine for suspected child sexual abuse material.
 *
 * Hides the reel, records a quarantine row so no signed URL is issued to
 * anyone (owner included), alerts superadmins and writes an audit entry.
 * Nothing is deleted — evidence must be preserved — and the item is never
 * re-processed by AI.
 *
 * Every media file of the reel gets its own row (reelMediaFiles), in one write.
 * Each write is retried once; the result, the alert and the audit entry say
 * which ones did not save.
 *
 * NOTE FOR OPERATIONS: this code path must be paired with a documented legal
 * reporting process (NCMEC in the US) owned by a human. Software quarantine
 * alone does not satisfy the reporting obligation.
 */
export async function quarantineForChildSafety(
  admin: any,
  input: {
    userId: string;
    reelId: string;
    bucket?: string;
    /** The reel's video. */
    path?: string | null;
    /** The reel's other media columns, as the caller read them. */
    media?: Omit<ReelMedia, "user_id"> | null;
    categories: string[];
    source: string;
  },
): Promise<ChildSafetyQuarantine> {
  const now = new Date().toISOString();

  const blockedRow = await withOneRetry(async () => {
    const { data, error } = await admin
      .from("highlight_reels")
      .update({ hidden_at: now, status: "blocked" })
      .eq("id", input.reelId)
      .select(REEL_MEDIA_COLUMNS);
    return !error && Array.isArray(data) && data.length > 0 ? (data[0] as ReelMedia) : null;
  });
  const blocked = blockedRow !== null;

  // The saved row names every file; the caller's paths still count when the block didn't save.
  const files = reelMediaFiles(
    ...(blockedRow ? [blockedRow] : []),
    { user_id: input.userId, video_path: input.path },
    { ...input.media, user_id: input.userId },
  );
  const quarantined =
    files.length > 0 &&
    (await saveReelQuarantine(admin, {
      bucket: input.bucket ?? REEL_VIDEO_BUCKET,
      reelId: input.reelId,
      userId: input.userId,
      files,
      flag: { categories: input.categories, source: input.source },
      now,
      ignoreDuplicates: false,
    }));

  const notSaved = [
    ...(blocked ? [] : ["Couldn't save the reel as blocked."]),
    ...(files.length > 0 && !quarantined ? ["Couldn't save the media quarantine."] : []),
  ];
  if (notSaved.length > 0) {
    console.error("[child-safety] quarantine writes failed", {
      reelId: input.reelId,
      blocked,
      quarantined,
    });
  }

  const { alerted } = await alertChildSafety(admin, {
    body: [
      "Automated screening quarantined a reel for suspected child sexual abuse material.",
      ...notSaved,
    ].join(" "),
    link: `/superadmin?reel=${input.reelId}`,
    targetType: REEL_TARGET,
    targetId: input.reelId,
    categories: input.categories,
    source: input.source,
    // reprocessing_blocked stays true: this entry alone holds the reel (hasChildSafetyHold).
    facts: { reel_blocked: blocked, media_quarantined: quarantined, media_paths: files.length },
  });
  return { blocked, quarantined, alerted };
}

/** A filtered read, as the service-role client answers it. */
type HoldRead = PromiseLike<{ data: unknown; error: unknown }> & {
  eq(column: string, value: unknown): HoldRead;
  limit(count: number): HoldRead;
};

/**
 * Whether the child-safety screen flagged this reel: its quarantine audit entry
 * or its video's quarantine row. Either one is enough, so the hold survives a
 * failed write of the other. Throws when it can't tell: the caller then neither
 * runs AI on the reel nor completes it.
 */
export async function hasChildSafetyHold(
  admin: { from(table: string): { select(columns: string): HoldRead } },
  reel: { id: string; video_path?: string | null },
): Promise<boolean> {
  const words = "Couldn't load the reel's safety status.";
  const entries = await admin
    .from("admin_audit_log")
    .select("id")
    .eq("action", QUARANTINE_ACTION)
    .eq("target_type", REEL_TARGET)
    .eq("target_id", reel.id)
    .limit(1);
  if (entries.error || !Array.isArray(entries.data)) throw errorInsteadOf(entries.error, words);
  if (entries.data.length > 0) return true;
  if (!reel.video_path) return false;

  const rows = await admin
    .from("image_moderation")
    .select("id")
    .eq("bucket", REEL_VIDEO_BUCKET)
    .eq("path", reel.video_path)
    .eq("status", "quarantined")
    .limit(1);
  if (rows.error || !Array.isArray(rows.data)) throw errorInsteadOf(rows.error, words);
  return rows.data.length > 0;
}

/**
 * Every media file of a held reel is covered by its quarantine. For a reel whose flag saved
 * fewer rows (a failed write, or a flag from before every file was covered), inserts the
 * missing ones; a row already there is never rewritten. Without this run's own flag, when a
 * superadmin has reviewed the video (its row is no longer quarantined), nothing is written.
 * The categories and source come from this run's own flag, the video's row or the quarantine
 * audit entry; with none of them the reel isn't held, and nothing is written. Each read and
 * the write are retried once. False when a needed row may not be saved.
 */
export async function quarantineHeldReelMedia(
  admin: { from(table: string): { select(columns: string): HoldRead } & QuarantineUpsert },
  reel: ReelMedia & { id: string },
  more: {
    /** The reel's media columns as read again (the block write's returned row). */
    media?: ReelMedia | null;
    /**
     * This run's own flag: the reel is held, so no row or entry is read, and the missing rows
     * are added even when a superadmin had reviewed the video. A row already there, a reviewed
     * one included, still stays as it is: only the flag's own write (quarantineForChildSafety)
     * sets a reviewed file back to quarantined.
     */
    flagged?: ChildSafetyFlag | null;
  } = {},
): Promise<boolean> {
  const files = reelMediaFiles(...(more.media ? [more.media] : []), reel);
  if (files.length === 0) return true;

  let flag = more.flagged ?? null;
  if (!flag) {
    const videoPath = reel.video_path;
    const rows = !videoPath
      ? []
      : await withOneRetry(async () => {
          const { data, error } = await admin
            .from("image_moderation")
            .select("status,scan")
            .eq("bucket", REEL_VIDEO_BUCKET)
            .eq("path", videoPath)
            .limit(1);
          return error || !Array.isArray(data)
            ? null
            : (data as { status?: unknown; scan?: unknown }[]);
        });
    if (rows === null) return false;
    const video = rows[0];
    // A superadmin reviewed the video: the reel's files stay as that review left them.
    if (video && video.status !== "quarantined") return true;
    flag = video ? recordedFlag(video.scan) : null;

    if (!flag) {
      const entries = await withOneRetry(async () => {
        const { data, error } = await admin
          .from("admin_audit_log")
          .select("metadata")
          .eq("action", QUARANTINE_ACTION)
          .eq("target_type", REEL_TARGET)
          .eq("target_id", reel.id)
          .limit(1);
        return error || !Array.isArray(data) ? null : (data as { metadata?: unknown }[]);
      });
      const entry = entries?.[0];
      // Held by neither the video's row nor an entry (false when that can't be told): nothing to save.
      if (!video && !entry) return entries !== null;
      flag = recordedFlag(entry?.metadata) ?? { categories: [], source: null };
    }
  }

  return saveReelQuarantine(admin, {
    bucket: REEL_VIDEO_BUCKET,
    reelId: reel.id,
    userId: reel.user_id,
    files,
    flag,
    now: new Date().toISOString(),
    ignoreDuplicates: true,
  });
}

/**
 * Escalation for an uploaded photo flagged as suspected CSAM. The caller has
 * already recorded the `image_moderation` row as quarantined (which stops it
 * being served); this adds the superadmin alert and audit entry the reel path
 * gets. Nothing is deleted — evidence must be preserved.
 */
export async function escalateImageForChildSafety(
  admin: any,
  input: { bucket: string; path: string; categories: string[]; source: string },
): Promise<void> {
  await alertChildSafety(admin, {
    body: "Automated screening quarantined an uploaded image for suspected child sexual abuse material.",
    link: "/superadmin",
    targetType: "image_upload",
    targetId: `${input.bucket}/${input.path}`,
    categories: input.categories,
    source: input.source,
  });
}

/**
 * Alerts every superadmin and writes the audit entry. The superadmin read and
 * the alert insert are each retried once; `alert_sent` in the entry says
 * whether the alert went out.
 */
async function alertChildSafety(
  admin: any,
  input: {
    body: string;
    link: string;
    targetType: string;
    targetId: string;
    categories: string[];
    source: string;
    /** What the caller saved, recorded in the audit entry. */
    facts?: Record<string, boolean | number>;
  },
): Promise<{ alerted: boolean }> {
  const superadmins = await withOneRetry(async () => {
    const { data, error } = await admin
      .from("user_roles")
      .select("user_id")
      .eq("role", "superadmin");
    return error || !Array.isArray(data) ? null : (data as { user_id: string }[]);
  });
  const rows = (superadmins ?? []).map((row) => ({
    user_id: row.user_id,
    type: "safety_alert",
    title: "Urgent safety review required",
    body: input.body,
    link: input.link,
  }));
  const alerted =
    rows.length > 0 &&
    (await withOneRetry(async () => {
      const res = await admin.from("notifications").insert(rows);
      return res?.error ? null : true;
    })) === true;
  if (!alerted) {
    // Fixed words only. An image's target id is its storage path, so only a reel's id is named.
    console.error("[child-safety] superadmin alert not sent", {
      targetType: input.targetType,
      targetId: input.targetType === REEL_TARGET ? input.targetId : null,
      reason:
        superadmins === null
          ? "superadmin_read_failed"
          : rows.length === 0
            ? "no_superadmins"
            : "alert_insert_failed",
    });
  }

  await logAdminAction(admin, null, {
    action: QUARANTINE_ACTION,
    targetType: input.targetType,
    targetId: input.targetId,
    reason: "Suspected child sexual abuse material detected by automated screening",
    metadata: {
      categories: input.categories,
      source: input.source,
      preserved: true,
      reprocessing_blocked: true,
      ...input.facts,
      alert_sent: alerted,
    },
  });
  return { alerted };
}

/** Thrown when blocked content must abort the caller outright. */
export function moderationBlocked(): AiError {
  return new AiError("MODERATION_BLOCKED");
}
