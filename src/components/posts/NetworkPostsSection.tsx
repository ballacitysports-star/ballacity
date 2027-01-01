import { useEffect, useRef, useState, type Ref } from "react";
import { flushSync } from "react-dom";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Flag, Loader2, PenLine, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { useMyAge } from "@/lib/use-my-age";
import { cohortFromAge } from "@/lib/child-policy";
import { useMyTeamMemberships } from "@/lib/team-roster";
import { formatWhen } from "@/lib/format";
import { onPersonGone } from "@/lib/per-user-state";
import { heldNotice } from "@/lib/post-moderation";
import {
  AUDIENCE_LABELS,
  FEED_PAGE_SIZE,
  audiencesForCohort,
  deletePost,
  listFeedPosts,
  listFollowingPosts,
  postErrorMessage,
  useNetworkPostsEnabled,
  type FeedPost,
  type PostAudience,
} from "@/lib/network-posts";
import { createNetworkPost } from "@/lib/network-posts.functions";
import { HighlightsStrip, useHighlights } from "@/components/reels/HighlightsStrip";
import { ReportDialog } from "@/components/ReportDialog";

const FEED_KEY = ["network-posts-feed"];

/**
 * Whether the viewer is offered Report on this item: a network post (not a team announcement merged into Following,
 * whose id is "news-…") written by someone else. Signed-out visitors see no feed at all. report_post (20261205100000)
 * still decides: it refuses the author and answers "not available" for a post the viewer cannot read.
 */
export function canReportPost(post: FeedPost, viewerId: string | null | undefined): boolean {
  return (
    !!viewerId && !!post.authorId && post.authorId !== viewerId && !post.id.startsWith("news-")
  );
}

type FeedView = "all" | "following";

function useFeedPosts(view: FeedView, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...FEED_KEY, view],
    queryFn: ({ pageParam }) =>
      view === "following" ? listFollowingPosts(pageParam) : listFeedPosts(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) =>
      last.length === FEED_PAGE_SIZE ? last[last.length - 1].createdAt : undefined,
    enabled,
  });
}

/** What this section has to show by now. Home makes room for each part once it has something (HomeInsert). */
export function useNetworkPostsHere(): { section: boolean; highlights: boolean } {
  const { user } = useAuth();
  const on = useNetworkPostsEnabled() && !!user;
  const posts = useFeedPosts("all", on);
  const highlights = useHighlights({ enabled: on });
  return {
    // Also with no post, or none that could be read: it says so, and has the line to share an update. From the first
    // answer on: a read that failed is pending again as soon as it is sent once more.
    section: on && posts.isFetched,
    highlights: on && !!highlights.data?.items.length,
  };
}

/**
 * Posts on Home (P1-2). Renders nothing unless the network_posts flag is on and someone
 * is signed in. The composer offers only the audiences this account may use; the
 * database enforces the same rules and decides who reads each post.
 *
 * `highlights`: whether there is room for the latest highlights yet.
 */
export function NetworkPostsSection({ highlights }: { highlights: boolean }) {
  const enabled = useNetworkPostsEnabled();
  const { user } = useAuth();
  if (!enabled || !user) return null;
  // By account, so a half-written post never meets the next person who signs in here.
  return <Posts key={user.id} viewerId={user.id} highlights={highlights} />;
}

const FIRST_POSTS = 3;

/**
 * Between Home's games this is short: one line to share an update, the newest posts and the latest highlights. "See all
 * posts" opens the tabs in its place. With no post to show it says nothing about that, and opens Following, which also
 * has the announcements of the member's teams.
 */
function Posts({ viewerId, highlights }: { viewerId: string; highlights: boolean }) {
  const all = useFeedPosts("all");
  const [tab, setTab] = useState<FeedView | null>(null);
  const none = all.data?.pages.every((page) => page.length === 0) ?? false;
  return (
    <section aria-labelledby="network-posts-title" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="network-posts-title" className="font-display text-lg font-bold">
          Posts
        </h2>
        <button
          type="button"
          aria-expanded={tab !== null}
          onClick={() => setTab(tab ? null : none ? "following" : "all")}
          className="-mr-2 inline-flex min-h-11 items-center px-2 text-xs font-semibold text-lime"
        >
          {tab ? "Show fewer" : none ? "Following" : "See all posts"}
        </button>
      </div>
      <ShareUpdate viewerId={viewerId} />
      {tab ? (
        <FeedTabs viewerId={viewerId} view={tab} onChange={setTab} />
      ) : (
        <>
          <PostList viewerId={viewerId} view="all" first={FIRST_POSTS} />
          {highlights && <HighlightsStrip heading="Latest highlights" />}
        </>
      )}
    </section>
  );
}

/** Accounts found here not to be allowed to post: no room is kept for "Share an update" while their age is read again. */
const cannotPost = new Set<string>();
onPersonGone(() => cannotPost.clear());

/**
 * "Share an update" on one line; the form, with the choice of who sees it, opens in its place. Closed, the form keeps
 * what was typed. Not there for an account that may not post.
 */
function ShareUpdate({ viewerId }: { viewerId: string }) {
  const { age, loading, error } = useMyAge();
  const allowed = audiencesForCohort(cohortFromAge(age));
  const may = allowed.length > 0;
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (loading || error) return;
    if (may) cannotPost.delete(viewerId);
    else cannotPost.add(viewerId);
  }, [viewerId, loading, error, may]);

  // At once, not in an effect: a phone opens its keyboard only for a field focused by the tap itself.
  const show = (next: boolean) => {
    const at = document.activeElement;
    const inForm = !at || at === document.body || !!form.current?.contains(at);
    flushSync(() => setOpen(next));
    if (next) form.current?.querySelector("textarea")?.focus();
    // Someone who went on to another part of the page while the post was sent stays there.
    else if (inForm) row.current?.focus({ preventScroll: true });
  };

  if (loading) return cannotPost.has(viewerId) ? null : <div className="h-11" aria-hidden />;
  if (!may) return null;
  return (
    <>
      <button
        ref={row}
        type="button"
        hidden={open}
        onClick={() => show(true)}
        className="flex min-h-11 w-full items-center gap-2 rounded-full border border-border bg-surface px-4 text-left text-sm text-muted-foreground hover:text-foreground"
      >
        <PenLine className="h-4 w-4 shrink-0" aria-hidden /> Share an update
      </button>
      <PostComposer ref={form} hidden={!open} allowed={allowed} onClose={() => show(false)} />
    </>
  );
}

function PostComposer({
  ref,
  hidden,
  allowed,
  onClose,
}: {
  ref: Ref<HTMLFormElement>;
  hidden: boolean;
  allowed: PostAudience[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const teams = useMyTeamMemberships();
  const create = useServerFn(createNetworkPost);
  const [body, setBody] = useState("");
  const [audience, setAudience] = useState<PostAudience | null>(null);
  const [teamId, setTeamId] = useState<string>("");

  const myTeams = teams.data ?? [];
  const options = allowed.filter((a) => a !== "team" || myTeams.length > 0);
  const chosen = audience && options.includes(audience) ? audience : (options[0] ?? null);
  const chosenTeam = teamId || myTeams[0]?.teamId || "";

  const post = useMutation({
    mutationFn: () =>
      create({
        data: {
          audience: chosen as PostAudience,
          body: body.trim(),
          teamId: chosen === "team" ? chosenTeam : null,
        },
      }),
    onSuccess: (res) => {
      setBody("");
      const held = heldNotice(res);
      if (held) toast.message(held);
      else toast.success("Posted");
      qc.invalidateQueries({ queryKey: FEED_KEY });
      onClose();
    },
    onError: (e) => toast.error(postErrorMessage(e instanceof Error ? e.message : String(e))),
    // Offline it fails at once. By default it would wait, and go out later, long after the member gave up on it.
    networkMode: "always",
  });

  return (
    <form
      ref={ref}
      hidden={hidden}
      className="space-y-2 rounded-xl border border-border bg-surface p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (body.trim() && chosen) post.mutate();
      }}
    >
      <label htmlFor="new-post-body" className="sr-only">
        Write a post
      </label>
      <textarea
        id="new-post-body"
        value={body}
        // What is on its way can't be changed or called back any more; the form is empty once it is out.
        readOnly={post.isPending}
        onChange={(e) => setBody(e.target.value)}
        maxLength={2000}
        rows={3}
        placeholder="Share an update"
        className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="new-post-audience" className="text-xs text-muted-foreground">
          Who sees it
        </label>
        <select
          id="new-post-audience"
          value={chosen ?? ""}
          onChange={(e) => setAudience(e.target.value as PostAudience)}
          className="min-h-11 rounded-lg border border-border bg-background px-2 text-sm"
        >
          {options.map((a) => (
            <option key={a} value={a}>
              {AUDIENCE_LABELS[a].label}
            </option>
          ))}
        </select>
        {chosen === "team" && (
          <>
            <label htmlFor="new-post-team" className="sr-only">
              Team
            </label>
            <select
              id="new-post-team"
              value={chosenTeam}
              onChange={(e) => setTeamId(e.target.value)}
              className="min-h-11 rounded-lg border border-border bg-background px-2 text-sm"
            >
              {myTeams.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name}
                </option>
              ))}
            </select>
          </>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={onClose}
            disabled={post.isPending}
            className="min-h-11 rounded-full px-3 text-sm font-semibold text-muted-foreground hover:text-foreground disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!body.trim() || post.isPending}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-lime-gradient px-5 text-sm font-bold text-primary-foreground disabled:opacity-60"
          >
            {post.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Post
          </button>
        </div>
      </div>
      {chosen && (
        <p className="text-[13px] text-muted-foreground">{AUDIENCE_LABELS[chosen].description}</p>
      )}
    </form>
  );
}

function FeedTabs({
  viewerId,
  view,
  onChange,
}: {
  viewerId: string;
  view: FeedView;
  onChange: (view: FeedView) => void;
}) {
  const tabs: Array<{ key: FeedView; label: string }> = [
    { key: "all", label: "All" },
    { key: "following", label: "Following" },
  ];
  return (
    <div className="space-y-2">
      <div role="tablist" aria-label="Which posts" className="flex gap-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={view === t.key}
            onClick={() => onChange(t.key)}
            className={`min-h-11 rounded-full px-4 text-sm font-semibold ${
              view === t.key ? "bg-foreground text-background" : "border border-border"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {/* P3-2: reels in Home and Following, gated exactly as the public highlight feed. */}
      <HighlightsStrip
        key={view}
        following={view === "following"}
        heading={view === "following" ? "Highlights from people you follow" : "Latest highlights"}
      />
      <PostList viewerId={viewerId} view={view} />
    </div>
  );
}

function PostList({
  viewerId,
  view,
  first,
}: {
  viewerId: string;
  view: FeedView;
  /** Only this many, with nothing said when there is none. */
  first?: number;
}) {
  const qc = useQueryClient();
  const feed = useFeedPosts(view);
  const remove = useMutation({
    mutationFn: (id: string) => deletePost(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: FEED_KEY }),
    onError: (e) => toast.error(postErrorMessage(e instanceof Error ? e.message : String(e))),
  });

  const [reporting, setReporting] = useState<FeedPost | null>(null);

  const posts = (feed.data?.pages ?? []).flat();
  if (feed.isLoading)
    return <Loader2 className="mx-auto h-5 w-5 animate-spin" aria-label="Loading posts" />;
  if (feed.isLoadingError)
    return (
      <p className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
        Posts couldn't load.
        <button
          type="button"
          onClick={() => void feed.refetch()}
          className="min-h-11 shrink-0 font-semibold text-foreground underline"
        >
          Try again
        </button>
      </p>
    );
  if (posts.length === 0)
    return first ? null : (
      <p className="text-sm text-muted-foreground">
        {view === "following"
          ? "Nothing yet from people, teams or venues you follow."
          : "No posts yet."}
      </p>
    );

  return (
    <>
      <ul className="space-y-2">
        {posts.slice(0, first).map((p) => (
          <PostItem
            key={p.id}
            post={p}
            mine={p.authorId === viewerId}
            onDelete={() => remove.mutate(p.id)}
            onReport={canReportPost(p, viewerId) ? () => setReporting(p) : undefined}
          />
        ))}
        {!first && feed.hasNextPage && (
          <li>
            <button
              type="button"
              onClick={() => feed.fetchNextPage()}
              disabled={feed.isFetchingNextPage}
              className="min-h-11 w-full rounded-lg border border-border text-sm font-semibold"
            >
              {feed.isFetchingNextPage ? "Loading…" : "Show more"}
            </button>
          </li>
        )}
      </ul>
      {reporting && (
        <ReportDialog
          open
          onOpenChange={(open) => {
            if (!open) setReporting(null);
          }}
          subjectType="post"
          postId={reporting.id}
          reportedId={reporting.authorId}
          subjectLabel={reporting.authorName}
        />
      )}
    </>
  );
}

export function PostItem({
  post,
  mine,
  onDelete,
  onReport,
}: {
  post: FeedPost;
  mine: boolean;
  onDelete: () => void;
  /** Offered only for someone else's network post (canReportPost); never on the viewer's own. */
  onReport?: () => void;
}) {
  return (
    <li className="rounded-xl border border-border bg-background p-3">
      <div className="flex items-center gap-2">
        <span className="truncate text-sm font-semibold">{post.authorName}</span>
        <span className="text-[11px] text-muted-foreground">
          {formatWhen(post.createdAt)} · {AUDIENCE_LABELS[post.audience].label}
        </span>
        {mine && (
          <button
            type="button"
            onClick={onDelete}
            aria-label="Delete post"
            className="ml-auto grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:text-coral"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        )}
        {!mine && onReport && (
          <button
            type="button"
            onClick={onReport}
            aria-label={`Report post by ${post.authorName}`}
            className="ml-auto grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:text-coral"
          >
            <Flag className="h-4 w-4" aria-hidden />
          </button>
        )}
      </div>
      {mine && post.moderationStatus !== "approved" && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          Only you can see this until it's reviewed.
        </p>
      )}
      <p className="mt-1 whitespace-pre-wrap text-sm">{post.body}</p>
    </li>
  );
}
