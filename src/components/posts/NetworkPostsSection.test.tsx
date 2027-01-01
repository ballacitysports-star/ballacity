// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cloneElement, type ReactElement } from "react";

const state = vi.hoisted(() => ({
  enabled: true,
  user: { id: "me" } as { id: string } | null,
  age: 30 as number | null,
  ageLoading: false,
  /** How many highlights there are; null while that is still being read. */
  highlights: 0 as number | null,
  teams: [] as Array<{ teamId: string; name: string }>,
  create: vi.fn(),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/use-my-age", () => ({
  useMyAge: () => ({ age: state.ageLoading ? null : state.age, loading: state.ageLoading }),
}));
vi.mock("@/lib/team-roster", () => ({ useMyTeamMemberships: () => ({ data: state.teams }) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: () => state.create }));
vi.mock("@/lib/network-posts.functions", () => ({ createNetworkPost: vi.fn() }));
vi.mock("@/components/feed/FeedEvents", () => ({
  FeedEventsList: () => null,
  useFeedEvents: () => ({ data: [] }),
}));
vi.mock("@/components/reels/HighlightsStrip", () => ({
  HighlightsStrip: ({ heading }: { heading: string }) => <p>{heading}</p>,
  useHighlights: ({ enabled = true }) => ({
    data: enabled && state.highlights !== null ? { items: Array(state.highlights) } : undefined,
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }));
const report = vi.hoisted(() => ({ post: vi.fn(), submit: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/lib/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/moderation")>()),
  reportPost: report.post,
  submitReport: report.submit,
}));
vi.mock("@/lib/network-posts", async () => {
  const rules = await vi.importActual<typeof import("@/lib/network-posts-rules")>(
    "@/lib/network-posts-rules",
  );
  return {
    ...rules,
    FEED_PAGE_SIZE: 20,
    useNetworkPostsEnabled: () => state.enabled,
    listFeedPosts: vi.fn().mockResolvedValue([]),
    listFollowingPosts: vi.fn().mockResolvedValue([]),
    deletePost: vi.fn(),
  };
});

import { NetworkPostsSection, canReportPost, useNetworkPostsHere } from "./NetworkPostsSection";
import { HomeInsert } from "@/components/home/HomeInsert";
import { forgetLoadedData } from "@/lib/per-user-state";
import type { FeedPost } from "@/lib/network-posts";

function wrap(node: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A copy each time: the same element would not render again.
  const tree = () => <QueryClientProvider client={qc}>{cloneElement(node)}</QueryClientProvider>;
  const view = render(tree());
  return { ...view, again: () => view.rerender(tree()) };
}
const share = () => screen.queryByRole("button", { name: "Share an update" });
/** Opens the form, and reads who the post can be for. */
const options = () => {
  fireEvent.click(share()!);
  return Array.from(
    (screen.getByRole("combobox", { name: "Who sees it" }) as HTMLSelectElement).options,
  ).map((o) => o.textContent);
};

beforeEach(() => {
  forgetLoadedData();
  state.enabled = true;
  state.user = { id: "me" };
  state.age = 30;
  state.ageLoading = false;
  state.highlights = 0;
  state.teams = [];
  state.create.mockReset().mockResolvedValue({ id: "new" });
  report.post.mockReset().mockResolvedValue({ reportId: "report-1", filed: true });
  report.submit.mockReset();
});

const feedPost = (over: Partial<FeedPost>): FeedPost => ({
  id: "post-1",
  authorId: "someone",
  postedAs: "person",
  teamId: null,
  orgId: null,
  audience: "public",
  body: "Open run Saturday",
  moderationStatus: "approved",
  createdAt: "2026-11-27T10:00:00Z",
  authorName: "Jordan",
  authorAvatar: null,
  ...over,
});

async function showFeed(posts: FeedPost[]) {
  const mod = await import("@/lib/network-posts");
  vi.mocked(mod.listFeedPosts).mockResolvedValueOnce(posts);
  wrap(<NetworkPostsSection highlights />);
  await screen.findByText(posts[0].body);
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("NetworkPostsSection", () => {
  it("renders nothing while the flag is off", () => {
    state.enabled = false;
    expect(wrap(<NetworkPostsSection highlights />).container.textContent).toBe("");
  });

  it("renders nothing for a signed-out visitor", () => {
    state.user = null;
    expect(wrap(<NetworkPostsSection highlights />).container.textContent).toBe("");
  });

  it("is short between Home's games: one line to share, the newest three posts, the highlights", async () => {
    await showFeed([1, 2, 3, 4].map((n) => feedPost({ id: `p${n}`, body: `Post ${n}` })));
    expect(screen.getByRole("heading", { name: "Posts" })).toBeTruthy();
    expect(share()).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByText(/^Post \d$/).map((p) => p.textContent)).toEqual([
      "Post 1",
      "Post 2",
      "Post 3",
    ]);
    expect(screen.getByText("Latest highlights")).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("opens the tabs and every post in its place, and closes again", async () => {
    await showFeed([1, 2, 3, 4].map((n) => feedPost({ id: `p${n}`, body: `Post ${n}` })));
    const toggle = screen.getByRole("button", { name: "See all posts" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Post 4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText("Post 4")).toBeNull();
  });

  it("says nothing about having no posts, and opens Following then, which has more than posts", async () => {
    const mod = await import("@/lib/network-posts");
    wrap(<NetworkPostsSection highlights />);
    fireEvent.click(await screen.findByRole("button", { name: "Following" }));
    expect(screen.queryByText(/No posts/)).toBeNull();
    expect(
      await screen.findByText("Nothing yet from people, teams or venues you follow."),
    ).toBeTruthy();
    expect(mod.listFollowingPosts).toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "Following" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    expect(await screen.findByText("No posts yet.")).toBeTruthy();
  });

  it("says on one line that the posts couldn't load, and reads them again", async () => {
    const mod = await import("@/lib/network-posts");
    vi.mocked(mod.listFeedPosts).mockRejectedValueOnce(new Error("down"));
    wrap(<NetworkPostsSection highlights />);
    expect(await screen.findByText("Posts couldn't load.")).toBeTruthy();
    // Nothing is known of the posts, so the way to all of them stays.
    expect(screen.getByRole("button", { name: "See all posts" })).toBeTruthy();
    vi.mocked(mod.listFeedPosts).mockResolvedValueOnce([feedPost({ body: "Here it is" })]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Here it is")).toBeTruthy();
  });
});

describe("useNetworkPostsHere", () => {
  function Here() {
    const { section, highlights } = useNetworkPostsHere();
    return (
      <p>{[section && "section", highlights && "highlights"].filter(Boolean).join() || "none"}</p>
    );
  }

  it("names the posts once they have answered, also with none, and highlights once there are some", async () => {
    state.highlights = null;
    const { again } = wrap(<Here />);
    expect(screen.getByText("none")).toBeTruthy();
    expect(await screen.findByText("section")).toBeTruthy();
    state.highlights = 0;
    again();
    expect(screen.getByText("section")).toBeTruthy();
    state.highlights = 2;
    again();
    expect(screen.getByText("section,highlights")).toBeTruthy();
  });

  it("names the posts too when they could not be read: the section says so", async () => {
    const mod = await import("@/lib/network-posts");
    vi.mocked(mod.listFeedPosts).mockRejectedValueOnce(new Error("down"));
    wrap(<Here />);
    expect(await screen.findByText("section")).toBeTruthy();
  });

  // Home takes a part away that has nothing to show, and lets it in again only where it pushes nothing down.
  it("keeps them, and a post half written, on a page read further down while a failed read is sent again", async () => {
    const mod = await import("@/lib/network-posts");
    vi.mocked(mod.listFeedPosts).mockRejectedValueOnce(new Error("down"));
    wrap(
      <HomeInsert
        type="all"
        eventsOn={false}
        venueEventsOn={false}
        switchesWaiting={false}
        sports={[]}
        dayPicked={false}
        gamesBelow
        findingPlace={false}
      />,
    );
    await screen.findByText("Posts couldn't load.");
    vi.spyOn(window, "scrollY", "get").mockReturnValue(600);
    fireEvent.click(share()!);
    const box = screen.getByRole("textbox", { name: "Write a post" });
    fireEvent.change(box, { target: { value: "Anyone for Sunday?" } });
    let answer = (_posts: FeedPost[]) => {};
    vi.mocked(mod.listFeedPosts).mockReturnValueOnce(new Promise((sent) => (answer = sent)));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Posts couldn't load.")).toBeNull());
    expect(box.closest("[hidden]")).toBeNull();
    answer([feedPost({ body: "Here it is" })]);
    expect((await screen.findByText("Here it is")).closest("[hidden]")).toBeNull();
    expect((box as HTMLTextAreaElement).value).toBe("Anyone for Sunday?");
  });

  it("names no posts while there is no connection to send for them", async () => {
    act(() => onlineManager.setOnline(false));
    wrap(<Here />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByText("none")).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText("section")).toBeTruthy();
  });

  it("names nothing, and reads no posts, while they are switched off or nobody is signed in", async () => {
    const mod = await import("@/lib/network-posts");
    vi.mocked(mod.listFeedPosts).mockClear();
    state.highlights = 2;
    state.enabled = false;
    wrap(<Here />);
    expect(screen.getByText("none")).toBeTruthy();
    cleanup();
    state.enabled = true;
    state.user = null;
    wrap(<Here />);
    expect(screen.getByText("none")).toBeTruthy();
    expect(mod.listFeedPosts).not.toHaveBeenCalled();
  });
});

describe('"Share an update"', () => {
  const box = () => screen.queryByRole("textbox", { name: "Write a post" }) as HTMLTextAreaElement;
  const open = () => fireEvent.click(share()!);

  it("opens the form in its place, ready to type in", () => {
    wrap(<NetworkPostsSection highlights />);
    open();
    expect(document.activeElement).toBe(box());
    expect(share()).toBeNull();
  });

  it("keeps what was typed when it is closed, and gives the focus back", () => {
    wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(box()).toBeNull();
    expect(document.activeElement).toBe(share());
    open();
    expect(box().value).toBe("Anyone for Sunday?");
  });

  it("closes, empty, once the post is out", async () => {
    wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: " Anyone for Sunday? " } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(share()).toBeTruthy());
    expect(state.create).toHaveBeenCalledWith({
      data: { audience: "public", body: "Anyone for Sunday?", teamId: null },
    });
    open();
    expect(box().value).toBe("");
  });

  it("stays open with the text when the post fails", async () => {
    state.create.mockRejectedValue(new Error("down"));
    const { toast } = await import("sonner");
    vi.mocked(toast.error).mockClear();
    wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(box().value).toBe("Anyone for Sunday?");
  });

  it("can't be cancelled or changed while the post is on its way: it goes out as it was", async () => {
    let sent = (_: unknown) => {};
    state.create.mockReturnValue(new Promise((resolve) => (sent = resolve)));
    wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    const cancel = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect([cancel.disabled, box().readOnly]).toEqual([false, false]);
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(cancel.disabled).toBe(true));
    expect(box().readOnly).toBe(true);
    await act(async () => sent({ id: "new" }));
    await waitFor(() => expect(share()).toBeTruthy());
  });

  it("tells at once that a post can't go out offline, instead of sending it later", async () => {
    state.create.mockRejectedValue(new TypeError("Failed to fetch"));
    const { toast } = await import("sonner");
    vi.mocked(toast.error).mockClear();
    act(() => onlineManager.setOnline(false));
    wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/couldn't connect/);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(box().value).toBe("Anyone for Sunday?");
    act(() => onlineManager.setOnline(true));
    expect(state.create).toHaveBeenCalledTimes(1);
  });

  it("leaves the focus with someone who went on to another part of the page", async () => {
    let sent = (_: unknown) => {};
    state.create.mockReturnValue(new Promise((resolve) => (sent = resolve)));
    wrap(
      <>
        <NetworkPostsSection highlights />
        <input aria-label="Search" />
      </>,
    );
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    const search = screen.getByRole("textbox", { name: "Search" });
    act(() => search.focus());
    await act(async () => sent({ id: "new" }));
    await waitFor(() => expect(share()).toBeTruthy());
    expect(document.activeElement).toBe(search);
  });

  it("starts empty for the next person who signs in here", () => {
    const view = wrap(<NetworkPostsSection highlights />);
    open();
    fireEvent.change(box(), { target: { value: "Anyone for Sunday?" } });
    state.user = { id: "next" };
    view.again();
    expect(box()).toBeNull();
    open();
    expect(box().value).toBe("");
  });

  it("offers an adult everyone, followers and family, and team only with a team", () => {
    wrap(<NetworkPostsSection highlights />);
    expect(options()).toEqual(["Everyone", "Followers", "Family"]);
    cleanup();
    state.teams = [{ teamId: "t1", name: "Harbor FC" }];
    wrap(<NetworkPostsSection highlights />);
    expect(options()).toEqual(["Everyone", "Followers", "My team", "Family"]);
  });

  it("offers a 16-17 year old no public audience", () => {
    state.age = 17;
    wrap(<NetworkPostsSection highlights />);
    expect(options()).toEqual(["Followers", "Family"]);
  });

  it("offers a 13-15 year old team and family only", () => {
    state.age = 14;
    state.teams = [{ teamId: "t1", name: "Harbor FC" }];
    wrap(<NetworkPostsSection highlights />);
    expect(options()).toEqual(["My team", "Family"]);
  });

  it("is not there under 13 or without a date of birth, and no form either", () => {
    for (const age of [11, null]) {
      state.age = age;
      const { container } = wrap(<NetworkPostsSection highlights />);
      expect(share()).toBeNull();
      expect(container.querySelector("form")).toBeNull();
      cleanup();
    }
  });

  it("has its room kept while the age is read, but not for an account found not to be allowed to post", () => {
    const room = () => document.querySelector('[aria-hidden="true"].h-11');
    const reading = () => {
      cleanup();
      state.ageLoading = true;
      wrap(<NetworkPostsSection highlights />);
      expect(share()).toBeNull();
      return room();
    };
    expect(reading()).toBeTruthy();
    cleanup();
    state.ageLoading = false;
    state.age = 11;
    wrap(<NetworkPostsSection highlights />);
    expect(reading()).toBeNull();
    // Nothing is remembered of someone who is gone.
    forgetLoadedData();
    expect(reading()).toBeTruthy();
  });
});

describe("Reporting a post (20261205100000)", () => {
  it("offers Report on someone else's post, not on your own", async () => {
    await showFeed([
      feedPost({ id: "theirs", authorId: "someone", authorName: "Jordan", body: "Their post" }),
      feedPost({ id: "mine", authorId: "me", authorName: "Me", body: "My post" }),
    ]);
    expect(screen.getByRole("button", { name: "Report post by Jordan" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Report post by Me" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Report post/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Delete post" })).toBeTruthy();
  });

  it("reports the post by its id through report_post, with the reason picked", async () => {
    await showFeed([feedPost({ id: "post-42", authorId: "someone", authorName: "Jordan" })]);
    fireEvent.click(screen.getByRole("button", { name: "Report post by Jordan" }));
    expect(await screen.findByText("Report post")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Harassment" }));
    fireEvent.change(screen.getByLabelText("Additional details (optional)"), {
      target: { value: "Keeps posting about me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));
    await waitFor(() => expect(report.post).toHaveBeenCalledTimes(1));
    expect(report.post).toHaveBeenCalledWith("post-42", "harassment", "Keeps posting about me");
    expect(report.submit).not.toHaveBeenCalled();
    const { toast } = await import("sonner");
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Report submitted. Our moderators will review it.",
      ),
    );
  });

  it("says so when the member's open report already says the same, never that a report was submitted", async () => {
    report.post.mockResolvedValueOnce({ reportId: "report-0", filed: false });
    const { toast } = await import("sonner");
    vi.mocked(toast.success).mockClear();
    await showFeed([feedPost({ authorName: "Jordan" })]);
    fireEvent.click(screen.getByRole("button", { name: "Report post by Jordan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "You already reported this post for that reason. Our moderators will review it.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalledWith(
      "Report submitted. Our moderators will review it.",
    );
  });

  it("shows report_post's refusal as the sentence it already is", async () => {
    report.post.mockRejectedValueOnce(new Error("That post isn't available."));
    await showFeed([feedPost({ authorName: "Jordan" })]);
    fireEvent.click(screen.getByRole("button", { name: "Report post by Jordan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));
    const { toast } = await import("sonner");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That post isn't available."));
  });

  it("is shown only for a network post by someone else, to someone signed in", () => {
    expect(canReportPost(feedPost({ authorId: "someone" }), "me")).toBe(true);
    expect(canReportPost(feedPost({ authorId: "me" }), "me")).toBe(false);
    expect(canReportPost(feedPost({ authorId: "someone" }), null)).toBe(false);
    // A team announcement merged into Following is a team post, not a network post.
    expect(canReportPost(feedPost({ id: "news-7", authorId: "" }), "me")).toBe(false);
    expect(canReportPost(feedPost({ id: "news-7", authorId: "someone" }), "me")).toBe(false);
  });

  it("is not there for a signed-out visitor, who sees no feed", () => {
    state.user = null;
    wrap(<NetworkPostsSection highlights />);
    expect(screen.queryByRole("button", { name: /^Report post/ })).toBeNull();
  });
});
