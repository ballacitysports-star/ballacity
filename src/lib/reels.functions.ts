import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { normalizeReelStyle } from "@/lib/reel-style";
import { sanitizePostCopy } from "@/lib/reel-post";
import { errorInsteadOf } from "@/lib/error-report";
import { FEATURE_ERROR_MESSAGES } from "@/lib/user-error";

/**
 * AI/video processing is opt-out for adults (Settings → Privacy) and
 * guardian-controlled for minors (child_controls.ai_analysis, which wins over
 * the minor's own toggle). `ai_analysis_allowed` resolves both in the database
 * so every entry point — server fn or worker — sees the same answer.
 */
async function assertAiProcessingAllowed(context: { supabase: any; userId: string }) {
  const { data: allowed, error } = await context.supabase.rpc("ai_analysis_allowed", {
    _user: context.userId,
  });
  if (error) throw new Error(error.message);
  if (allowed !== true) {
    throw new Error(
      "AI video processing is turned off. Enable it in Settings → AI & Video Privacy — for a child account, a parent or guardian controls this.",
    );
  }
}

/**
 * Runs the highlight-reel pipeline for the signed-in user's queued reels.
 *
 * Called right after an upload (so nothing sits in the queue) and from the
 * "Resume processing" button. Only the caller's own rows are ever touched.
 */
export const processMyReels = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId?: string } | undefined) => ({
    reelId: typeof input?.reelId === "string" ? input.reelId : undefined,
  }))
  .handler(async ({ data, context }) => {
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) throw new Error("AI is not configured yet — please try again later");

    const { withAiSession } = await import("@/lib/ai/session.server");
    const { MAX_ATTEMPTS, REEL_WORK_COLUMNS, claimReel, processReel, rejectIfOverClipLimits } =
      await import("@/lib/reels-pipeline.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    let q = supabaseAdmin
      .from("highlight_reels")
      .select(REEL_WORK_COLUMNS)
      .eq("user_id", context.userId)
      .in("status", ["processing", "failed"])
      .lt("attempts", MAX_ATTEMPTS)
      .order("created_at", { ascending: true })
      .limit(3);
    if (data.reelId) q = q.eq("id", data.reelId);

    const { data: rows, error } = await q;
    if (error) throw new Error(error.message);

    const { resolveAiTier } = await import("@/lib/ai/gate.server");
    const results = [];
    for (const reel of (rows ?? []) as any[]) {
      // Both before opening an AI job, so a refused or overlapping run never
      // reserves quota for work it will not do.
      if (await rejectIfOverClipLimits(supabaseAdmin, reel)) {
        results.push({ id: reel.id, status: "rejected" });
        continue;
      }
      // The AI gate reads the member's tier only after the claim. Read it just before, so a failed read throws (with
      // the failure behind it) before this reel uses an attempt or loses its error message.
      await resolveAiTier(supabaseAdmin, context.userId);
      // Claim so an overlapping request never runs the pipeline twice.
      if (!(await claimReel(supabaseAdmin, reel))) continue;
      results.push(
        await withAiSession(
          { userId: context.userId, feature: "reel_pipeline", relatedReelId: reel.id },
          (session) => processReel(reel, supabaseAdmin, apiKey, session, true),
        ),
      );
    }

    return { processed: results.length, results };
  });

/**
 * Reel Coach: a conversational sports agent grounded in the AI analysis of one
 * of the caller's reels. Can rewrite the title/caption/hashtags on request.
 */
export const askReelCoach = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      reelId: string;
      question: string;
      history?: { role: "user" | "assistant"; content: string }[];
    }) => {
      if (!input?.reelId) throw new Error("reelId is required");
      const question = String(input.question ?? "").trim();
      if (!question) throw new Error("Ask the coach something first");
      return {
        reelId: input.reelId,
        question: question.slice(0, 1000),
        history: (Array.isArray(input.history) ? input.history : []).slice(-8).map((h) => ({
          role: (h?.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
          content: String(h?.content ?? "").slice(0, 2000),
        })),
      };
    },
  )
  .handler(async ({ data, context }) => {
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) throw new Error("AI is not configured yet — please try again later");

    const { withAiSession } = await import("@/lib/ai/session.server");
    const { runReelCoachAgent } = await import("@/lib/reel-agent.server");
    return withAiSession(
      { userId: context.userId, feature: "reel_coach", relatedReelId: data.reelId },
      (session) =>
        runReelCoachAgent(apiKey, {
          supabase: context.supabase,
          userId: context.userId,
          reelId: data.reelId,
          question: data.question,
          history: data.history,
          session,
        }),
    );
  });

/**
 * Builds a publish-ready package for one of the caller's reels: an optimized
 * caption, on-screen text moments tied to the footage, and sport-tailored
 * hashtags. Read-only — the athlete applies it explicitly.
 */
export const buildReelPackage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; tone?: string }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    return {
      reelId: input.reelId,
      // Tone is a short style label interpolated into the system prompt:
      // keep only plain words so it can't carry extra instructions.
      tone: input.tone
        ? String(input.tone)
            .replace(/[^a-zA-Z ,-]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 40) || undefined
        : undefined,
    };
  })
  .handler(async ({ data, context }) => {
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) throw new Error("AI is not configured yet — please try again later");

    const { withAiSession } = await import("@/lib/ai/session.server");
    const { REEL_COACH_COLUMNS, generateReelPackage } = await import("@/lib/reel-coach.server");
    const { data: reel, error } = await context.supabase
      .from("highlight_reels")
      .select(REEL_COACH_COLUMNS)
      .eq("id", data.reelId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!reel) throw new Error("Reel not found");

    return withAiSession(
      { userId: context.userId, feature: "reel_package", relatedReelId: data.reelId },
      (session) =>
        generateReelPackage(apiKey, reel as Record<string, any>, { tone: data.tone, session }),
    );
  });

/** The answer when the reel to restyle is not, or no longer, a finished one. */
const ONLY_FINISHED_REELS = "Only finished reels can be restyled — let this one finish first";

/**
 * Re-runs the style-dependent AI steps (timeline, edit plan, coaching, title,
 * caption, hashtags, overlays) for a completed reel using the SAME captured
 * media — frames and audio are not re-read. Only the reel's owner can restyle.
 *
 * It counts toward the member's restyle allowance, as previewReelStyle does. The
 * AI gate answers before the reel is reset, so a refusal leaves it as it was.
 */
export const regenerateReelStyle = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; style?: unknown }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    return { reelId: input.reelId, style: normalizeReelStyle(input.style) };
  })
  .handler(async ({ data, context }) => {
    await assertAiProcessingAllowed(context as any);
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) throw new Error("AI is not configured yet — please try again later");

    const { withAiSession } = await import("@/lib/ai/session.server");
    const { MAX_ATTEMPTS, REEL_WORK_COLUMNS, prepareStyleRegen, processReel } =
      await import("@/lib/reels-pipeline.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: reel, error } = await supabaseAdmin
      .from("highlight_reels")
      .select(`${REEL_WORK_COLUMNS},status`)
      .eq("id", data.reelId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!reel) throw new Error("Reel not found");
    if ((reel as any).status !== "completed") throw new Error(ONLY_FINISHED_REELS);
    const progress = ((reel as any).step_progress ?? {}) as Record<string, any>;
    if (!progress.analysis && !(progress.moments ?? []).length && !progress.transcript) {
      throw new Error("This reel has no captured analysis to build on — use Try again instead");
    }

    const regen = prepareStyleRegen(progress);
    const result = await withAiSession(
      { userId: context.userId, feature: "reel_style", relatedReelId: reel.id },
      async (session) => {
        // Only a reel that is still finished: the gate took a moment, and a run or a safety hold may have changed it.
        const { data: reset, error: upErr } = await supabaseAdmin
          .from("highlight_reels")
          .update({
            style_prefs: data.style as any,
            status: "processing",
            processing_step: regen.processing_step,
            step_progress: regen.step_progress,
            attempts: 0,
            error_message: null,
            ai_title: null,
            ai_caption: null,
            ai_hashtags: [],
            ai_overlays: null,
            ai_timeline: [],
            ai_edit_plan: null,
            ai_coaching: null,
            thumbnail_path: null,
          } as any)
          .eq("id", reel.id)
          .eq("status", "completed")
          .select("id");
        if (upErr) throw new Error(upErr.message);
        if (!reset?.length) return null;

        const run = await processReel(
          {
            ...reel,
            attempts: 0,
            processing_step: regen.processing_step,
            step_progress: regen.step_progress,
            style_prefs: data.style,
          } as Parameters<typeof processReel>[0],
          supabaseAdmin,
          apiKey,
          session,
        );

        // Fresh overlays in the new style, timed to the regenerated timeline.
        if (run.status === "completed") {
          try {
            const { REEL_COACH_COLUMNS, generateReelPackage } =
              await import("@/lib/reel-coach.server");
            const { data: fresh } = await supabaseAdmin
              .from("highlight_reels")
              .select(REEL_COACH_COLUMNS)
              .eq("id", reel.id)
              .maybeSingle();
            if (fresh) {
              const pkg = await generateReelPackage(apiKey, fresh as Record<string, any>, {
                session,
              });
              if (pkg.overlays.length > 0) {
                await supabaseAdmin
                  .from("highlight_reels")
                  .update({ ai_overlays: pkg.overlays as any })
                  .eq("id", reel.id);
              }
            }
          } catch {
            // Overlays are a bonus — the restyled reel is already saved.
          }
        }
        return run;
      },
    );
    if (!result) throw new Error(ONLY_FINISHED_REELS);

    return { ...result, style: data.style, attemptsLimit: MAX_ATTEMPTS };
  });

/** Applies a coach-suggested title/caption/hashtag rewrite to the caller's reel. */
/**
 * Safety check for copy a member writes or publishes onto a reel. Blocked copy is
 * refused outright; borderline or unverifiable copy keeps the reel owner-only.
 * Fails closed — never publishes when the checker could not decide.
 */
async function screenUserCopy(
  userId: string,
  reelId: string,
  patch: Record<string, any>,
  source: string,
): Promise<{ blocked: boolean; hidden: boolean; message: string }> {
  const text = [
    patch.ai_title ?? "",
    patch.ai_caption ?? "",
    ...((patch.ai_hashtags ?? []) as string[]),
    ...((patch.ai_overlays ?? []) as { text?: string }[]).map((o) => o?.text ?? ""),
    ...((patch.ai_coaching?.notes ?? []) as string[]),
  ]
    .filter(Boolean)
    .join("\n");
  if (!text.trim()) return { blocked: false, hidden: false, message: "" };

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { moderateAiText } = await import("@/lib/ai/moderation.server");
  const outcome = await moderateAiText(supabaseAdmin, {
    userId,
    text,
    context: "Reel copy written or published by the reel owner",
    target: { table: "highlight_reels", id: reelId, field: source },
  });
  if (outcome.verdict === "block") {
    return {
      blocked: true,
      hidden: false,
      message: "That wording didn't pass our safety check, so it wasn't saved.",
    };
  }
  return {
    blocked: false,
    hidden: outcome.verdict === "review",
    message: "",
  };
}

export const applyReelCopy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      reelId: string;
      title?: string;
      caption?: string;
      hashtags?: string[];
      overlays?: { at: string; text: string }[];
    }) => {
      if (!input?.reelId) throw new Error("reelId is required");
      return {
        reelId: input.reelId,
        title: input.title ? String(input.title).slice(0, 120) : undefined,
        caption: input.caption ? String(input.caption).slice(0, 500) : undefined,
        hashtags: Array.isArray(input.hashtags)
          ? input.hashtags
              .map((h) => String(h).replace(/^#/, "").trim())
              .filter(Boolean)
              .slice(0, 8)
          : undefined,
        overlays: Array.isArray(input.overlays)
          ? input.overlays
              .map((o) => ({
                at: String(o?.at ?? "").slice(0, 24),
                text: String(o?.text ?? "").slice(0, 60),
              }))
              .filter((o) => o.text.length > 0)
              .slice(0, 6)
          : undefined,
      };
    },
  )
  .handler(async ({ data, context }) => {
    const patch: Record<string, any> = {};
    if (data.title) patch.ai_title = data.title;
    if (data.caption) patch.ai_caption = data.caption;
    if (data.hashtags?.length) patch.ai_hashtags = data.hashtags;
    if (data.overlays?.length) patch.ai_overlays = data.overlays;
    if (Object.keys(patch).length === 0) return { updated: false };

    const held = await screenUserCopy(context.userId, data.reelId, patch, "applyReelCopy");
    if (held.blocked) throw new Error(held.message);

    const { error } = await context.supabase
      .from("highlight_reels")
      .update({ ...patch, ...(held.hidden ? { hidden_at: new Date().toISOString() } : {}) } as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { updated: true, heldForReview: held.hidden };
  });

/**
 * Posts a draft reel, saving the copy the member picked on the review card in
 * the same step. New uploads start as drafts, visible only to their owner.
 *
 * Posting only clears `is_draft`. It never touches `hidden_at`, so a safety hold
 * or moderation action keeps applying, and the audience rules (age, guardian
 * lock) are still enforced by the database when anyone else reads the reel.
 * The copy goes through the same safety screen as `applyReelCopy`: blocked copy
 * stops the post, borderline copy posts but keeps the reel owner-only for review.
 */
export const postReel = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      reelId: string;
      title?: string;
      caption?: string;
      hashtags?: string[];
      overlays?: { at: string; text: string }[];
    }) => {
      if (!input?.reelId) throw new Error("reelId is required");
      return {
        reelId: input.reelId,
        copy: sanitizePostCopy({
          title: input.title,
          caption: input.caption,
          hashtags: input.hashtags,
          overlays: input.overlays,
        }),
      };
    },
  )
  .handler(async ({ data, context }) => {
    const { data: reel, error: readErr } = await context.supabase
      .from("highlight_reels")
      .select("id,status,is_draft")
      .eq("id", data.reelId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!reel) throw new Error("Reel not found");
    if ((reel as any).status !== "completed") {
      throw new Error("This reel is still processing — post it once it's ready.");
    }

    const patch: Record<string, any> = { ...data.copy };
    const held =
      Object.keys(patch).length > 0
        ? await screenUserCopy(context.userId, data.reelId, patch, "postReel")
        : { blocked: false, hidden: false, message: "" };
    if (held.blocked) throw new Error(held.message);

    const { error } = await context.supabase
      .from("highlight_reels")
      .update({
        ...patch,
        is_draft: false,
        ...(held.hidden ? { hidden_at: new Date().toISOString() } : {}),
      } as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { posted: true, heldForReview: held.hidden };
  });

/**
 * Compare mode: builds a restyled DRAFT of a finished reel in memory and returns
 * it without changing the stored reel, so the athlete can preview the current
 * version side by side with the restyled one before publishing.
 */
export const previewReelStyle = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; style?: unknown }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    return { reelId: input.reelId, style: normalizeReelStyle(input.style) };
  })
  .handler(async ({ data, context }) => {
    const apiKey = process.env.LOVABLE_API_KEY;
    if (!apiKey) throw new Error("AI is not configured yet — please try again later");

    const { withAiSession } = await import("@/lib/ai/session.server");
    const { REEL_WORK_COLUMNS, runStyleDraft } = await import("@/lib/reels-pipeline.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: reel, error } = await supabaseAdmin
      .from("highlight_reels")
      .select(`${REEL_WORK_COLUMNS},status`)
      .eq("id", data.reelId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!reel) throw new Error("Reel not found");
    if ((reel as any).status !== "completed") {
      throw new Error("Only finished reels can be compared — let this one finish first");
    }
    const progress = ((reel as any).step_progress ?? {}) as Record<string, any>;
    if (!progress.analysis && !(progress.moments ?? []).length && !progress.transcript) {
      throw new Error("This reel has no captured analysis to build on — use Try again instead");
    }

    return withAiSession(
      { userId: context.userId, feature: "reel_style", relatedReelId: data.reelId },
      (session) => runStyleDraft(reel as any, data.style as any, supabaseAdmin, apiKey, session),
    );
  });

/**
 * Publishes a previewed restyle: writes the drafted copy, timeline, edit plan,
 * coaching, overlays, thumbnail and style onto the caller's reel. No AI re-run —
 * the athlete already saw exactly this version in compare mode.
 */
export const applyReelStyleDraft = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; draft: any }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    const d = input?.draft;
    if (!d || typeof d !== "object") throw new Error("Generate a preview first");
    return {
      reelId: input.reelId,
      style: normalizeReelStyle(d.style),
      ai_title: d.ai_title ? String(d.ai_title).slice(0, 120) : null,
      ai_caption: d.ai_caption ? String(d.ai_caption).slice(0, 500) : null,
      ai_hashtags: Array.isArray(d.ai_hashtags)
        ? d.ai_hashtags
            .map((h: unknown) => String(h).replace(/^#/, "").trim())
            .filter(Boolean)
            .slice(0, 8)
        : [],
      timeline: Array.isArray(d.timeline) ? d.timeline.slice(0, 8) : [],
      edit_plan: d.edit_plan ?? null,
      coaching: d.coaching ?? null,
      overlays: Array.isArray(d.overlays) ? d.overlays.slice(0, 6) : [],
      thumbnail_path: d.thumbnail_path ? String(d.thumbnail_path) : null,
    };
  })
  .handler(async ({ data, context }) => {
    // A drafted thumbnail must live in the caller's own storage folder — the
    // same rule the enforce_reel_media_ownership_trg trigger applies on write.
    const { assertOwnedMediaPath } = await import("@/lib/media-path-guard");
    assertOwnedMediaPath(context.userId, data.thumbnail_path);

    const patch: Record<string, any> = {
      style_prefs: data.style,
      ai_title: data.ai_title,
      ai_caption: data.ai_caption,
      ai_hashtags: data.ai_hashtags,
      ai_timeline: data.timeline,
      ai_edit_plan: data.edit_plan,
      ai_coaching: data.coaching,
    };
    if (data.overlays.length) patch.ai_overlays = data.overlays;
    if (data.thumbnail_path) patch.thumbnail_path = data.thumbnail_path;

    const held = await screenUserCopy(context.userId, data.reelId, patch, "applyReelStyleDraft");
    if (held.blocked) throw new Error(held.message);
    if (held.hidden) patch.hidden_at = new Date().toISOString();

    const { error } = await context.supabase
      .from("highlight_reels")
      .update(patch as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { published: true, style: data.style };
  });

/** Hides or re-shows one of the caller's reels on their profile card. */
export const setReelHidden = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; hidden: boolean }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    return { reelId: input.reelId, hidden: input.hidden === true };
  })
  .handler(async ({ data, context }) => {
    const { assertReelsCanBeShown, REEL_HELD_MESSAGE } =
      await import("@/lib/reel-visibility.server");
    if (!data.hidden) await assertReelsCanBeShown(context, [data.reelId]);
    const update = context.supabase
      .from("highlight_reels")
      .update({ hidden_at: data.hidden ? new Date().toISOString() : null } as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (data.hidden) {
      const { error } = await update;
      if (error) throw new Error(error.message);
      return { hidden: data.hidden };
    }
    const { data: shown, error } = await update.neq("status", "blocked").select("id");
    if (error) throw new Error(error.message);
    // Not shown again (the safety check may have held it meanwhile): it stays hidden, so this is no success.
    if (!(shown ?? []).some((r) => r.id === data.reelId)) throw new Error(REEL_HELD_MESSAGE);
    return { hidden: data.hidden };
  });

/**
 * Records the widely-playable H.264 copy for one of the caller's reels.
 * Used by the in-browser repair flow for clips uploaded before automatic
 * transcoding existed (VP9/AV1 in .mp4 that Safari/iOS can't decode).
 */
export const setReelPlaybackPath = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      reelId: string;
      playbackPath: string;
      mediaMeta?: Record<string, unknown> | null;
    }) => {
      if (!input?.reelId) throw new Error("reelId is required");
      if (!input?.playbackPath) throw new Error("playbackPath is required");
      return {
        reelId: input.reelId,
        playbackPath: input.playbackPath,
        // Optional: the repair flow measures the copy it just made. Absent for
        // older callers, which keep working unchanged.
        mediaMeta: input.mediaMeta ?? null,
      };
    },
  )
  .handler(async ({ data, context }) => {
    // Owner-folder containment first — the shared check every service-role
    // read path uses.
    const { assertOwnedMediaPath } = await import("@/lib/media-path-guard");
    assertOwnedMediaPath(context.userId, data.playbackPath);

    // Then the tighter one. Containment alone still lets a caller point one of
    // their reels at a different reel of their own; this pins the value to the
    // row being updated. The only playback copy that can exist is the H.264
    // re-encode RepairPlaybackButton writes beside the source, and all four
    // call sites send exactly `<video_path>.h264.mp4`.
    const { data: reel, error: readErr } = await context.supabase
      .from("highlight_reels")
      .select("video_path")
      .eq("id", data.reelId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!reel) throw new Error("Reel not found");

    if (data.playbackPath !== `${(reel as { video_path: string }).video_path}.h264.mp4`) {
      throw new Error("That playback path does not belong to this reel");
    }

    const patch: Record<string, unknown> = { playback_path: data.playbackPath };
    if (data.mediaMeta) patch["media_meta"] = data.mediaMeta;
    const { error } = await context.supabase
      .from("highlight_reels")
      .update(patch as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { playbackPath: data.playbackPath };
  });

/** Every column of a highlight_reels row that points at a file in highlight-videos. */
const REEL_FILE_COLUMNS = "video_path,playback_path,thumbnail_path,audio_path,frame_paths";

/** The stored files a reel row points at: the original, the H.264 playback copy, thumbnail, audio, frames. */
function reelFilePaths(row: Record<string, unknown>): string[] {
  const frames = Array.isArray(row.frame_paths) ? (row.frame_paths as unknown[]) : [];
  const paths = [row.video_path, row.playback_path, row.thumbnail_path, row.audio_path, ...frames];
  return [...new Set(paths.filter((p): p is string => typeof p === "string" && p.length > 0))];
}

/** The storage API takes at most 1000 names per remove call. */
const REMOVE_BATCH = 1000;

const DELETE_REEL_FAILED = "Couldn't delete the video. Please try again.";
const DELETE_REELS_FAILED = "Couldn't delete the videos. Please try again.";

/**
 * Removes `paths` from highlight-videos, throwing `words` if any call fails. A path that is already gone
 * is not an error, so a delete that failed after this can be retried.
 */
async function removeReelFiles(
  admin: {
    storage: { from(bucket: string): { remove(paths: string[]): PromiseLike<{ error: unknown }> } };
  },
  paths: string[],
  words: string,
) {
  for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
    const { error } = await admin.storage
      .from("highlight-videos")
      .remove(paths.slice(i, i + REMOVE_BATCH));
    if (error) throw errorInsteadOf(error, words);
  }
}

/**
 * Permanently deletes one of the caller's reels: removes the stored video, its
 * playback copy, thumbnail, audio, and captured frames, then the row itself.
 * If the files can't be removed the row is kept, so a retry still finds them.
 */
export const deleteReel = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    return { reelId: input.reelId };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // Read as a list, not maybeSingle: maybeSingle answers no row and an empty body alike (no data, status 200).
    const read = await supabaseAdmin
      .from("highlight_reels")
      .select(`id,user_id,${REEL_FILE_COLUMNS}`)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    // No list and no error is a failed read, never "already gone".
    if (read.error || !Array.isArray(read.data)) {
      throw errorInsteadOf(read.error ?? { status: read.status }, DELETE_REEL_FAILED);
    }
    const reel = (read.data as Record<string, unknown>[])[0];
    // Already gone (or never existed for this owner): deleting is a no-op, not an error.
    if (!reel) return { deleted: true, alreadyGone: true };

    const files = reelFilePaths(reel);
    await removeReelFiles(supabaseAdmin, files, DELETE_REEL_FAILED);

    const { error: delError } = await supabaseAdmin
      .from("highlight_reels")
      .delete()
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (delError) throw errorInsteadOf(delError, DELETE_REEL_FAILED);
    return { deleted: true };
  });

/** Games the caller can attach a reel to: ones they host or joined. */
export const listAttachableGames = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data: hosted } = await context.supabase
      .from("hosted_games")
      .select("id,title,sport,date")
      .eq("host_id", context.userId)
      .order("date", { ascending: false })
      .limit(60);

    const { data: joins } = await context.supabase
      .from("game_participants")
      .select("game_id")
      .eq("user_id", context.userId)
      .limit(120);

    const joinedIds = ((joins ?? []) as any[])
      .map((r) => r.game_id as string)
      .filter((id) => !((hosted ?? []) as any[]).some((g) => g.id === id));

    let joined: any[] = [];
    if (joinedIds.length > 0) {
      const { data } = await context.supabase
        .from("hosted_games")
        .select("id,title,sport,date")
        .in("id", joinedIds)
        .order("date", { ascending: false });
      joined = (data ?? []) as any[];
    }

    const seen = new Set<string>();
    return [...((hosted ?? []) as any[]), ...joined]
      .filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)))
      .map((g) => ({
        id: g.id as string,
        title: (g.title as string) ?? "Game",
        sport: (g.sport as string) ?? null,
        date: (g.date as string) ?? null,
      }));
  });

/** Links a game-less reel to a game (or clears the link when gameId is empty). */
export const attachReelToGame = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelId: string; gameId: string | null }) => {
    if (!input?.reelId) throw new Error("reelId is required");
    const gameId = typeof input.gameId === "string" && input.gameId ? input.gameId : null;
    return { reelId: input.reelId, gameId };
  })
  .handler(async ({ data, context }) => {
    let patch: Record<string, unknown> = { game_id: null, game_title: null };
    if (data.gameId) {
      const { data: game, error: gErr } = await context.supabase
        .from("hosted_games")
        .select("id,title")
        .eq("id", data.gameId)
        .maybeSingle();
      if (gErr) throw new Error(gErr.message);
      if (!game) throw new Error("That game is no longer available");
      patch = { game_id: (game as any).id, game_title: (game as any).title };
    }

    const { error } = await context.supabase
      .from("highlight_reels")
      .update(patch as any)
      .eq("id", data.reelId)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { gameId: data.gameId };
  });

/** Hides or re-shows several of the caller's reels in one request. */
export const setReelsHidden = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelIds: string[]; hidden: boolean }) => {
    const reelIds = Array.isArray(input?.reelIds) ? input.reelIds.filter(Boolean) : [];
    if (reelIds.length === 0) throw new Error("Select at least one reel");
    return { reelIds: reelIds.slice(0, 100), hidden: input.hidden === true };
  })
  .handler(async ({ data, context }) => {
    const { assertReelsCanBeShown } = await import("@/lib/reel-visibility.server");
    if (!data.hidden) {
      await assertReelsCanBeShown(context, data.reelIds, FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    }
    const update = context.supabase
      .from("highlight_reels")
      .update({ hidden_at: data.hidden ? new Date().toISOString() : null } as any)
      .in("id", data.reelIds)
      .eq("user_id", context.userId);
    if (data.hidden) {
      const { error } = await update;
      if (error) throw new Error(error.message);
      return { updated: data.reelIds.length, hidden: data.hidden };
    }
    const { data: shown, error } = await update.neq("status", "blocked").select("id");
    if (error) throw new Error(error.message);
    // A reel not shown again (the safety check may have held it meanwhile) stays hidden, so this is no success.
    const shownIds = new Set((shown ?? []).map((r) => r.id));
    if (data.reelIds.some((id) => !shownIds.has(id))) {
      throw new Error(FEATURE_ERROR_MESSAGES.reelsCantBeShown);
    }
    return { updated: data.reelIds.length, hidden: data.hidden };
  });

/**
 * Public, read-only list of a user's visible completed reels for the public
 * player card. Signed URLs are minted server-side because the storage bucket
 * only allows owners to read objects directly.
 *
 * The age-cohort audience gate is applied in SQL (`public_user_reel_ids`, which
 * uses `public.reel_audience`): reels from children and locked child accounts
 * are never returned, and reels from 16-17 year olds only for signed-in
 * viewers — matching the "Anyone can view visible completed reels" policy.
 */
export const listPublicReels = createServerFn({ method: "GET" })
  .inputValidator((input: { userId: string }) => {
    if (!input?.userId || typeof input.userId !== "string") {
      throw new Error("userId is required");
    }
    return { userId: input.userId };
  })
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { RECAP_COLUMNS } = await import("@/lib/recaps");
    const {
      eligibleUserReelIds,
      optionalSupabaseUserId,
      quarantinedMediaPaths,
      signableReelMedia,
    } = await import("@/lib/reel-visibility.server");

    const viewerId = await optionalSupabaseUserId();
    const ids = await eligibleUserReelIds(supabaseAdmin, {
      userId: data.userId,
      limit: 12,
      includeMembers: viewerId !== null,
    });
    if (ids.length === 0) return [];

    const { data: rows, error } = await supabaseAdmin
      .from("highlight_reels")
      .select(RECAP_COLUMNS)
      .in("id", ids)
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);

    const reels = (rows ?? []) as any[];

    // A reel's game name, and the host-written text that can name the game, are shown only for a
    // game that is public to everyone (the shared rule), plus the reel's owner and the game's own
    // host and players. A missing, restricted or unverifiable game, or a failed lookup, shows none.
    const { loadReelGameAccess, publicReelText } = await import("@/lib/reel-game-privacy");
    const access = await loadReelGameAccess(
      supabaseAdmin,
      reels.map((r) => r.game_id as string | null).filter((id): id is string => !!id),
      viewerId,
    );

    const quarantined = await quarantinedMediaPaths(
      supabaseAdmin,
      reels.flatMap((r) => [r.playback_path, r.video_path, r.thumbnail_path]),
    );
    return Promise.all(
      reels.map(async (r) => {
        const owner = (r.user_id as string) ?? data.userId;
        const {
          primary: primaryPath,
          original: originalPath,
          thumb: thumbPath,
        } = signableReelMedia({ ...r, user_id: owner }, quarantined);

        const [video, original, thumb] = await Promise.all([
          primaryPath
            ? supabaseAdmin.storage.from("highlight-videos").createSignedUrl(primaryPath, 3600)
            : Promise.resolve({ data: null }),
          originalPath
            ? supabaseAdmin.storage.from("highlight-videos").createSignedUrl(originalPath, 3600)
            : Promise.resolve({ data: null }),
          thumbPath
            ? supabaseAdmin.storage.from("highlight-videos").createSignedUrl(thumbPath, 3600)
            : Promise.resolve({ data: null }),
        ]);
        return {
          id: r.id as string,
          ...publicReelText({
            gameId: r.game_id as string | null,
            ownerId: r.user_id as string | null,
            viewerId,
            access,
            text: {
              title: (r.ai_title as string) || (r.title as string),
              caption: (r.ai_caption as string) ?? null,
              hashtags: (r.ai_hashtags as string[]) ?? [],
            },
          }),
          videoUrl: video.data?.signedUrl ?? null,
          /** Original upload, tried automatically if the primary copy won't decode. */
          fallbackVideoUrl: (original as any)?.data?.signedUrl ?? null,
          thumbnailUrl: (thumb as any).data?.signedUrl ?? null,
          sport: (r.ai_sport as string) ?? null,
          gameTitle: (r.game_id && access.publicGames.get(r.game_id as string)?.title) || null,
          createdAt: r.created_at as string,
        };
      }),
    );
  });

/** Permanently deletes several of the caller's reels, media included. */
export const deleteReels = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { reelIds: string[] }) => {
    const reelIds = Array.isArray(input?.reelIds) ? input.reelIds.filter(Boolean) : [];
    if (reelIds.length === 0) throw new Error("Select at least one reel");
    return { reelIds: reelIds.slice(0, 100) };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const read = await supabaseAdmin
      .from("highlight_reels")
      .select(`id,${REEL_FILE_COLUMNS}`)
      .in("id", data.reelIds)
      .eq("user_id", context.userId);
    // No rows and no error is a failed read too, never "nothing to delete".
    if (read.error || !Array.isArray(read.data)) {
      throw errorInsteadOf(read.error ?? { status: read.status }, DELETE_REELS_FAILED);
    }
    const rows = read.data as Record<string, unknown>[];

    const ids = rows.map((r) => String(r.id));
    if (ids.length === 0) return { deleted: 0 };

    // Every file goes first; if any removal fails no row is deleted, so a retry still finds them.
    await removeReelFiles(supabaseAdmin, rows.flatMap(reelFilePaths), DELETE_REELS_FAILED);

    const { error: delError } = await supabaseAdmin
      .from("highlight_reels")
      .delete()
      .in("id", ids)
      .eq("user_id", context.userId);
    if (delError) throw errorInsteadOf(delError, DELETE_REELS_FAILED);
    return { deleted: ids.length };
  });

/**
 * Best guess at the game a freshly uploaded clip belongs to.
 *
 * Uploads rarely happen from the game screen, so we pick the caller's closest
 * game in time (hosted or joined) — recently finished ones first — and hand the
 * uploader its title, sport, and kickoff so the reel is linked automatically and
 * the public player card shows the right sport and timing.
 */
export const suggestGameForReel = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { at?: string } | undefined) => ({
    at: typeof input?.at === "string" && input.at ? input.at : null,
  }))
  .handler(async ({ data, context }) => {
    const at = data.at ? new Date(data.at) : new Date();
    const anchor = Number.isNaN(at.getTime()) ? new Date() : at;

    const [{ data: hosted }, { data: joins }] = await Promise.all([
      context.supabase
        .from("hosted_games")
        .select("id,title,sport,date")
        .eq("host_id", context.userId)
        .order("date", { ascending: false })
        .limit(40),
      context.supabase
        .from("game_participants")
        .select("game_id")
        .eq("user_id", context.userId)
        .limit(120),
    ]);

    const hostedRows = ((hosted ?? []) as any[]).map((g) => ({ ...g }));
    const joinedIds = ((joins ?? []) as any[])
      .map((r) => r.game_id as string)
      .filter((id) => !hostedRows.some((g) => g.id === id));

    let joinedRows: any[] = [];
    if (joinedIds.length > 0) {
      const { data: rows } = await context.supabase
        .from("hosted_games")
        .select("id,title,sport,date")
        .in("id", joinedIds)
        .order("date", { ascending: false })
        .limit(40);
      joinedRows = (rows ?? []) as any[];
    }

    // Within 14 days before the upload (or 1 day after, for early uploads).
    const WINDOW_BEFORE = 14 * 24 * 60 * 60 * 1000;
    const WINDOW_AFTER = 24 * 60 * 60 * 1000;
    const candidates = [...hostedRows, ...joinedRows]
      .filter((g) => typeof g.date === "string")
      .map((g) => {
        const delta = anchor.getTime() - new Date(g.date as string).getTime();
        return { g, delta };
      })
      .filter(({ delta }) => delta >= -WINDOW_AFTER && delta <= WINDOW_BEFORE)
      .sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta));

    const best = candidates[0]?.g;
    if (!best) return null;
    return {
      id: best.id as string,
      title: (best.title as string) ?? "Game",
      sport: (best.sport as string) ?? null,
      date: (best.date as string) ?? null,
    };
  });

/**
 * Whether family posts (a parent's private clip of their under-13 child) are
 * switched on. Off unless `app_settings.family_posts` says {"enabled": true}; a
 * missing row or any read failure means off. The database enforces the same
 * switch, so this only decides whether the UI offers the button.
 */
export const getFamilyPostsEnabled = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async () => {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "family_posts")
        .maybeSingle();
      return { enabled: (data?.value as { enabled?: unknown } | null)?.enabled === true };
    } catch {
      return { enabled: false };
    }
  });
