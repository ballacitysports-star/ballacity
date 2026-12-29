// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => <span /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const person = (id: string, name: string) => ({
  id,
  display_name: name,
  username: null,
  avatar_url: null,
  avatar_initials: null,
});
const listFollowRequests = vi.fn();
const listFollows = vi.fn();
const respondToFollowRequest = vi.fn();
const removeFollower = vi.fn();
vi.mock("@/lib/follows", () => ({
  listFollowRequests: (...a: unknown[]) => listFollowRequests(...a),
  listFollows: (...a: unknown[]) => listFollows(...a),
  respondToFollowRequest: (...a: unknown[]) => respondToFollowRequest(...a),
  removeFollower: (...a: unknown[]) => removeFollower(...a),
}));

import { toast } from "sonner";
import { FollowRequestsPanel } from "./FollowRequestsPanel";

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
});

function renderPanel(
  props: Partial<Parameters<typeof FollowRequestsPanel>[0]> = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <FollowRequestsPanel targetUserId="owner" {...props} />
    </QueryClientProvider>,
  );
}

describe("FollowRequestsPanel", () => {
  it("lists waiting requests and approves one for the account", async () => {
    listFollowRequests.mockResolvedValue([
      { ...person("r1", "Riley Fan"), requestedAt: "2026-10-20T00:00:00Z" },
    ]);
    respondToFollowRequest.mockResolvedValue(undefined);
    renderPanel();
    await screen.findByText("Riley Fan");
    expect(listFollowRequests).toHaveBeenCalledWith("owner");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(respondToFollowRequest).toHaveBeenCalledWith("r1", "owner", true));
  });

  it("declines, and the guardian view names the child it is for", async () => {
    listFollowRequests.mockResolvedValue([
      { ...person("r2", "Sam Coach"), requestedAt: "2026-10-20T00:00:00Z" },
    ]);
    respondToFollowRequest.mockResolvedValue(undefined);
    renderPanel({ targetUserId: "child", who: "Alex" });
    await screen.findByText("Sam Coach");
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(respondToFollowRequest).toHaveBeenCalledWith("r2", "child", false));
  });

  it("says so when nobody is waiting, naming whose account it is", async () => {
    listFollowRequests.mockResolvedValue([]);
    renderPanel({ targetUserId: "child", who: "Alex" });
    await screen.findByText(/No one is waiting to follow Alex/);
  });

  it("shows the database's refusal instead of failing silently", async () => {
    listFollowRequests.mockResolvedValue([
      { ...person("r1", "Riley Fan"), requestedAt: "2026-10-20T00:00:00Z" },
    ]);
    respondToFollowRequest.mockRejectedValue(
      new Error("You can't change this account's followers."),
    );
    renderPanel();
    await screen.findByText("Riley Fan");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("You can't change this account's followers."),
    );
  });

  it("lists followers with Remove only when asked, and removes one", async () => {
    listFollowRequests.mockResolvedValue([]);
    listFollows.mockResolvedValue({
      users: [{ ...person("f1", "Fran Follower"), viewerFollows: false }],
      nextCursor: null,
    });
    removeFollower.mockResolvedValue(undefined);
    const { unmount } = renderPanel();
    await screen.findByText(/No one is waiting/);
    expect(listFollows).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    unmount();

    renderPanel({ showFollowers: true });
    await screen.findByText("Fran Follower");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removeFollower).toHaveBeenCalledWith("owner", "f1"));
  });
});

describe("FollowRequestsPanel when a list can't be loaded", () => {
  const LISTS = [
    {
      list: "requests",
      read: listFollowRequests,
      other: listFollows,
      answer: [{ ...person("p1", "Riley Fan"), requestedAt: "2026-10-20T00:00:00Z" }],
      none: [] as unknown,
      failed: "Couldn't load follow requests.",
      empty: /No one is waiting/,
    },
    {
      list: "followers",
      read: listFollows,
      other: listFollowRequests,
      answer: { users: [{ ...person("p1", "Riley Fan"), viewerFollows: false }], nextCursor: null },
      none: { users: [], nextCursor: null } as unknown,
      failed: "Couldn't load followers.",
      empty: /No followers yet/,
    },
  ];
  const otherAnswersNone = (other: typeof listFollows) =>
    other.mockResolvedValue(other === listFollows ? { users: [], nextCursor: null } : []);

  it.each(LISTS)("$list: says so with Try again, never that there are none", async (t) => {
    otherAnswersNone(t.other);
    t.read.mockRejectedValue(new Error("fetch xyz"));
    renderPanel({ showFollowers: true });
    expect((await screen.findByRole("alert")).textContent).toContain(t.failed);
    expect(document.body.textContent).not.toContain("xyz");
    expect(screen.queryByText(t.empty)).toBeNull();
    t.read.mockResolvedValue(t.answer);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Riley Fan");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(LISTS)("$list: a failed refresh keeps the people on screen", async (t) => {
    otherAnswersNone(t.other);
    t.read.mockResolvedValue(t.answer);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPanel({ showFollowers: true }, client);
    await screen.findByText("Riley Fan");
    t.read.mockRejectedValue(new Error("fetch xyz"));
    void client.invalidateQueries();
    // One line above the list, not the full error.
    expect((await screen.findByRole("alert")).textContent).toBe(`${t.failed}Try again`);
    expect(screen.getByText("Riley Fan")).toBeTruthy();
    t.read.mockResolvedValue(t.none);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(t.empty);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(LISTS)("$list: says so without a connection, and loads when it is back", async (t) => {
    otherAnswersNone(t.other);
    onlineManager.setOnline(false);
    t.read.mockRejectedValue(new Error("offline"));
    renderPanel({ showFollowers: true });
    expect((await screen.findByRole("alert")).textContent).toContain(t.failed);
    t.read.mockResolvedValue(t.answer);
    onlineManager.setOnline(true);
    await screen.findByText("Riley Fan");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
