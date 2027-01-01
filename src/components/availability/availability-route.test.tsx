// @vitest-environment jsdom
import type { ReactNode } from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * WP 4.1: My availability & invitations, one screen (/availability). Your posts, game invitations and requests
 * (MineView) with "I'm available" on top. `compose` opens posting once on arrival, and only if the posting check
 * passes; parent mode never shows it; the old `/players?tab=mine` links redirect here.
 */
const env = vi.hoisted(() => ({
  search: { compose: "" } as { compose: string },
  user: { id: "me" } as { id: string } | null,
  parentMode: false,
  parentLoading: false,
  parentError: false,
  askParentModeAgain: vi.fn(),
  canPost: true,
  reason: null as null | string,
  // What an incomplete profile lacks. A missing name is the case the sheet cannot fix.
  missing: { name: false, sportLevel: false },
  gateLoading: false,
  // The posting check has its answer, and the list of the member's own posts is still loading.
  postsLoading: false,
  // The stored profile has not answered: "incomplete profile" rests on this browser's copy alone.
  profilePending: false,
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => env.search,
  }),
  useNavigate: () => env.navigate,
  useLocation: () => ({ pathname: "/availability", searchStr: "" }),
  Navigate: ({ to }: { to: string }) => <p>Redirect to {to}</p>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/hooks/use-parent-mode", () => ({
  useParentMode: () => ({
    isParentMode: env.parentMode,
    loading: env.parentLoading,
    isError: env.parentError,
    refetch: env.askParentModeAgain,
  }),
}));
// The rule itself is tested in availability-gate.test.ts. Here the stand-in follows it: the sheet may open for a
// member who may post, and for one who lacks nothing but a sport with a level.
vi.mock("@/lib/availability-gate", () => ({
  useAvailabilityGate: () => ({
    canPost: env.canPost,
    reason: env.reason,
    missing: env.missing,
    canStartQuickPost:
      !env.gateLoading &&
      (env.canPost || (env.reason === "incomplete_profile" && !env.missing.name)),
    profilePending: env.profilePending,
    checking: env.gateLoading,
    loading: env.gateLoading || env.postsLoading,
  }),
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));
vi.mock("@/components/players/MineView", () => ({
  MineView: ({
    onEdit,
    refreshKey,
  }: {
    onEdit: (post: { id: string }) => void;
    refreshKey: number;
  }) => (
    <section aria-label="Your posts, invitations and requests">
      {/* How many times the page has asked for the list again. */}
      <p data-testid="mine-reloads">{refreshKey}</p>
      <button type="button" onClick={() => onEdit({ id: "a1" })}>
        Stub: edit a post
      </button>
    </section>
  ),
}));
// The notice's switch button stands in for the tap on "Switch to my player profile": the page is told at the tap.
// What the switch then does to the posting check is the test's to say (env), as the real switch writes the new
// active profile into the app's memory before it is saved.
vi.mock("@/components/availability/AvailabilityRequiredNotice", () => ({
  AvailabilityRequiredNotice: ({
    reason,
    missing,
    returnTo,
    onSwitching,
  }: {
    reason: string;
    missing?: { name: boolean; sportLevel: boolean };
    returnTo: string;
    onSwitching?: () => void;
  }) => (
    <div>
      <p>
        Notice: {reason} back to {returnTo}
      </p>
      <p>Missing name: {String(missing?.name)}</p>
      <button type="button" onClick={() => onSwitching?.()}>
        Stub: switch tapped
      </button>
    </div>
  ),
}));
vi.mock("@/components/availability/QuickAvailabilitySheet", () => ({
  QuickAvailabilitySheet: ({
    open,
    onOpenChange,
    onPosted,
    onMoreOptions,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onPosted: (stillOpen: boolean) => void;
    onMoreOptions?: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="I'm available sheet">
        <button type="button" onClick={() => onOpenChange(false)}>
          Close sheet
        </button>
        <button type="button" onClick={() => onPosted(true)}>
          Posted
        </button>
        {/* A post that stalled and ends now: it was sent from an earlier opening of the sheet. */}
        <button type="button" onClick={() => onPosted(false)}>
          An earlier post lands
        </button>
        <button type="button" onClick={onMoreOptions}>
          More options
        </button>
      </div>
    ) : null,
}));
vi.mock("@/components/availability/PostAvailabilityDialog", () => ({
  PostAvailabilityDialog: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Full availability form">
      <button type="button" onClick={onClose}>
        Close form
      </button>
    </div>
  ),
}));

import { Route } from "@/routes/availability";

const options = (
  Route as unknown as {
    options: {
      component: () => ReactNode;
      validateSearch: { parse: (s: Record<string, unknown>) => { compose: string } };
    };
  }
).options;

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Page = options.component;
  const tree = () => (
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>
  );
  const view = render(tree());
  /** The page again, as it is, after the test changed what the posting check says. */
  return { ...view, again: () => view.rerender(tree()) };
}

beforeEach(() => {
  env.search = { compose: "" };
  env.user = { id: "me" };
  env.parentMode = false;
  env.parentLoading = false;
  env.parentError = false;
  env.canPost = true;
  env.reason = null;
  env.missing = { name: false, sportLevel: false };
  env.gateLoading = false;
  env.postsLoading = false;
  env.profilePending = false;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("/availability", () => {
  it("one screen: posts, invitations and requests, with I'm available on top", () => {
    show();
    expect(screen.getByRole("heading", { name: "My availability & invitations" })).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "Your posts, invitations and requests" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("a post closes the sheet and reloads the list; a stalled one that lands late leaves a reopened sheet alone", async () => {
    const { toast } = await import("sonner");
    show();
    fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
    // The member is filling in a second post when the first, sent from an earlier opening, lands at last.
    fireEvent.click(screen.getByRole("button", { name: "An earlier post lands" }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.getByTestId("mine-reloads").textContent).toBe("1");
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenLastCalledWith(
      "You're listed. Players near you can see when you're free.",
    );
    // A post from the sheet that is on screen closes it.
    fireEvent.click(screen.getByRole("button", { name: "Posted" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("mine-reloads").textContent).toBe("2");
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it("a member with no name sees why, with the way back to posting", () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    show();
    expect(
      screen.getByText("Notice: incomplete_profile back to /availability?compose=quick"),
    ).toBeTruthy();
    // The notice is told what is missing, so it can name it and open Edit profile at that field.
    expect(screen.getByText("Missing name: true")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /I'm available/ })).toBeNull();
  });

  it("a member who lacks only a sport and level gets the button, not the notice: the sheet asks for them", () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    show();
    expect(screen.queryByText(/Notice:/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("back from Complete my profile: opens the quick sheet once and clears the flag", () => {
    env.search = { compose: "quick" };
    show();
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
  });

  it("still no name: clears the flag and explains, without opening the sheet (no loop)", () => {
    env.search = { compose: "quick" };
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    show();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    expect(screen.getByText(/Notice: incomplete_profile/)).toBeTruthy();
  });

  it("back with a name but still no level: the sheet opens once and asks for the level", () => {
    env.search = { compose: "quick" };
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    show();
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    expect(screen.queryByText(/Notice:/)).toBeNull();
  });

  // A screen reader reads out a change to a line it already knows. A line that arrives with its words in place
  // may not be read at all: so the line joins the page empty, and its words follow.
  // The page itself comes after the Parent Mode check, in each of the three ways that check can keep it back.
  it.each([
    ["is still being decided", "parentLoading"],
    ["could not be decided", "parentError"],
    ["was on, and is off again", "parentMode"],
  ] as const)(
    "the line that says the page is waiting joins the page empty, and gets its words after (Parent Mode %s)",
    async (_what, kept) => {
      env.search = { compose: "more" };
      env.canPost = false;
      env.gateLoading = true;
      env[kept] = true;
      const view = show();
      // The page shows nothing of its own yet, this line included.
      expect(screen.queryByRole("status")).toBeNull();
      const changes: MutationRecord[] = [];
      const watcher = new MutationObserver((records) => void changes.push(...records));
      watcher.observe(view.container, { childList: true, subtree: true });
      try {
        env[kept] = false;
        view.again();
        const status = screen.getByRole("status");
        expect(status.textContent).toBe("Opening the full form…");
        await Promise.resolve();
        const arrived = changes.findIndex((c) =>
          Array.from(c.addedNodes).some((n) => n === status || n.contains(status)),
        );
        const worded = changes.findIndex((c) => c.target === status && c.addedNodes.length > 0);
        expect(arrived).toBeGreaterThanOrEqual(0);
        expect(worded).toBeGreaterThan(arrived);
      } finally {
        watcher.disconnect();
      }
    },
  );

  it("no form is on its way: the status line is on the page, empty and out of sight", () => {
    show();
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    expect(status.className).toBe("sr-only");
    // Waiting for the stored profile without having come to post says nothing either.
    cleanup();
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    env.profilePending = true;
    show();
    expect(screen.getByRole("status").textContent).toBe("");
    // Nor does the posting check itself, on a visit that did not come to post.
    cleanup();
    env.gateLoading = true;
    show();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("waits for the posting check before acting on the flag", () => {
    env.search = { compose: "quick" };
    env.canPost = false;
    env.gateLoading = true;
    show();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
    // And says that it is looking.
    expect(screen.getByRole("status").textContent).toBe("Checking whether you can post…");
  });

  it("the same wait on the way to the full form says which form is coming", () => {
    env.search = { compose: "more" };
    env.canPost = false;
    env.gateLoading = true;
    const view = show();
    expect(screen.getByRole("status").textContent).toBe("Opening the full form…");
    env.canPost = true;
    env.gateLoading = false;
    view.again();
    expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("nothing waits for the list of the member's own posts: no answer rests on it", () => {
    // That list can be slow, or fail and be tried again for seconds.
    env.postsLoading = true;
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    expect(screen.getByText(/Notice: wrong_profile/)).toBeTruthy();
    cleanup();

    env.canPost = true;
    env.reason = null;
    env.search = { compose: "quick" };
    show();
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
  });

  it("a tap on I'm available changes nothing in the address when no form is waiting to open", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("compose=more opens the full form", () => {
    env.search = { compose: "more" };
    show();
    expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
  });

  it("compose=more without a level: the sheet that asks for it, never a full form that cannot save", () => {
    env.search = { compose: "more" };
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    show();
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Full availability form" })).toBeNull();
    expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
  });

  describe("in a browser that holds no copy of the profile, before the stored profile answers", () => {
    // The check says "no level" on the copy alone. From Home, everything else is already known, so the page would
    // act on that at once.
    beforeEach(() => {
      env.canPost = false;
      env.reason = "incomplete_profile";
      env.missing = { name: false, sportLevel: true };
      env.profilePending = true;
    });
    const answers = (view: ReturnType<typeof show>, over: Partial<typeof env>) => {
      Object.assign(env, { profilePending: false }, over);
      const Page = options.component;
      view.rerender(
        <QueryClientProvider client={new QueryClient()}>
          <Page />
        </QueryClientProvider>,
      );
    };

    it("compose=more waits, then opens the full form: not the sheet the member has just left", () => {
      env.search = { compose: "more" };
      const view = show();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(env.navigate).not.toHaveBeenCalled();
      // The wait is shown and said: "More options" has not done nothing.
      const status = screen.getByRole("status");
      expect(status.textContent).toBe("Opening the full form…");
      expect(status.className).not.toContain("sr-only");
      expect(status.querySelector(".animate-spin")).toBeTruthy();
      answers(view, { canPost: true, reason: null, missing: { name: false, sportLevel: false } });
      expect(screen.getByRole("status").textContent).toBe("");
      expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
      expect(env.navigate).toHaveBeenCalledTimes(1);
      expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    });

    it("compose=more, and the stored profile has no level either: then the sheet that asks for it", () => {
      env.search = { compose: "more" };
      const view = show();
      expect(screen.getByRole("status").textContent).toBe("Opening the full form…");
      answers(view, {});
      expect(screen.getByRole("status").textContent).toBe("");
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "Full availability form" })).toBeNull();
    });

    it("compose=quick does not wait: the sheet opens and looks the level up itself", () => {
      env.search = { compose: "quick" };
      show();
      expect(screen.getByRole("status").textContent).toBe("");
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    });

    it("compose=more, and the member opens the sheet while it waits: no full form lands on top of it", () => {
      env.search = { compose: "more" };
      const view = show();
      // The page shows its usual button meanwhile, and the member uses it.
      fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      // That tap is the answer to the form that was on its way: the flag goes, as the address then shows.
      expect(env.navigate).toHaveBeenCalledTimes(1);
      expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
      env.search = { compose: "" };
      // The stored profile answers with a level: the full form could open now.
      answers(view, { canPost: true, reason: null, missing: { name: false, sportLevel: false } });
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "Full availability form" })).toBeNull();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(env.navigate).toHaveBeenCalledTimes(1);
    });

    // The rare order: the sign-in details hold a blank name, so the copy lacks one before the stored profile has
    // answered. Usually the copy has a name by then (see availability-gate-hook.test.tsx for the usual order).
    it("a copy without a name: no refusal is said and nothing opened until the stored profile answers", () => {
      env.search = { compose: "quick" };
      env.missing = { name: true, sportLevel: true };
      const view = show();
      expect(screen.queryByText(/Notice:/)).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(env.navigate).not.toHaveBeenCalled();
      // Only that the page is looking.
      expect(screen.getByRole("status").textContent).toBe("Checking whether you can post…");
      // It has a name and a level after all.
      answers(view, { canPost: true, reason: null, missing: { name: false, sportLevel: false } });
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(screen.queryByText(/Notice:/)).toBeNull();
    });

    it("and when it answers that the name really is missing, the notice says so", () => {
      env.missing = { name: true, sportLevel: true };
      const view = show();
      expect(screen.queryByText(/Notice:/)).toBeNull();
      answers(view, {});
      expect(screen.getByText(/Notice: incomplete_profile/)).toBeTruthy();
      expect(screen.getByText("Missing name: true")).toBeTruthy();
    });
  });

  it("compose=more without a name: neither opens, the notice explains", () => {
    env.search = { compose: "more" };
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: true };
    show();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/Notice: incomplete_profile/)).toBeTruthy();
  });

  it("parent mode goes back to Home instead", () => {
    env.parentMode = true;
    show();
    expect(screen.getByText("Redirect to /feed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /I'm available/ })).toBeNull();
  });

  it("parent mode with a compose link: redirects only, never clears the flag or opens posting", () => {
    env.parentMode = true;
    env.search = { compose: "quick" };
    show();
    expect(screen.getByText("Redirect to /feed")).toBeTruthy();
    expect(env.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("while parent mode is still being checked, nothing to post shows and the compose flag waits", () => {
    env.parentLoading = true;
    env.search = { compose: "quick" };
    const { rerender } = show();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /I'm available/ })).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Your posts, invitations and requests" }),
    ).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();

    // It settles as parent mode: straight to /feed, the flag untouched.
    env.parentLoading = false;
    env.parentMode = true;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <options.component />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Redirect to /feed")).toBeTruthy();
    expect(env.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("when the parent-mode check failed: an error with Try again, never the page, the redirect or posting", () => {
    env.parentError = true;
    env.search = { compose: "quick" };
    show();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't load this page.");
    // The usual sentence itself, not ErrorState's default (which contains it).
    expect(within(alert).getByText("It's usually temporary — try again in a moment.")).toBeTruthy();
    expect(alert.textContent).not.toContain("This didn't load.");
    // The page's own header stays, with its way back.
    expect(screen.getByRole("banner").textContent).toBe("My availability & invitations");
    expect(screen.queryByText("Redirect to /feed")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /I'm available/ })).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Your posts, invitations and requests" }),
    ).toBeNull();
    // The compose flag waits for an answer.
    expect(env.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(env.askParentModeAgain).toHaveBeenCalledTimes(1);
  });

  describe("Switch to my player profile", () => {
    // The member acts as their team; the notice is on the page with its switch button.
    const asTeam = () => {
      env.canPost = false;
      env.reason = "wrong_profile";
      return show();
    };
    const tapSwitch = () =>
      fireEvent.click(screen.getByRole("button", { name: "Stub: switch tapped" }));
    /** The switch shows in the app: the posting check now answers for the player profile. */
    const shows = (view: ReturnType<typeof show>, over: Partial<typeof env>) => {
      Object.assign(env, over);
      view.again();
    };
    const MAY_POST = { canPost: true, reason: null, missing: { name: false, sportLevel: false } };
    const sheet = () => screen.queryByRole("dialog", { name: "I'm available sheet" });

    it("the player profile can post: the quick sheet opens as soon as the switch shows", () => {
      const view = asTeam();
      tapSwitch();
      // Not at the tap itself: the check still answers for the team.
      expect(screen.queryByRole("dialog")).toBeNull();
      view.again();
      expect(screen.queryByRole("dialog")).toBeNull();
      shows(view, MAY_POST);
      expect(sheet()).toBeTruthy();
    });

    it("the player profile has no name: no sheet, the next step shows instead", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, { reason: "incomplete_profile", missing: { name: true, sportLevel: false } });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        screen.getByText("Notice: incomplete_profile back to /availability?compose=quick"),
      ).toBeTruthy();
      // And that was the answer to the tap: a name added later opens nothing by itself.
      shows(view, MAY_POST);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("the player profile lacks only a level: the sheet opens and asks for it", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, { reason: "incomplete_profile", missing: { name: false, sportLevel: true } });
      expect(sheet()).toBeTruthy();
      expect(screen.queryByText(/Notice:/)).toBeNull();
    });

    it("without a tap on the switch, a check that starts to pass opens nothing", () => {
      // The member switched somewhere else (the profile menu, another tab): the button shows, and that is all.
      const view = asTeam();
      shows(view, MAY_POST);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("button", { name: /I'm available/ })).toBeTruthy();
    });

    // The save of a switch ends seconds after the switch shows. Whatever the member has done by then stands.
    it("a sheet the member has posted from is not opened again when the save ends", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, MAY_POST);
      fireEvent.click(screen.getByRole("button", { name: "Posted" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      view.again();
      view.again();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("a sheet the member has closed stays closed, also when the switch is then undone and made again", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, MAY_POST);
      fireEvent.click(screen.getByRole("button", { name: "Close sheet" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      // The save failed: back to the team, with the notice. Nothing opens.
      shows(view, { canPost: false, reason: "wrong_profile" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByText(/Notice: wrong_profile/)).toBeTruthy();
      // Only a new tap on the switch asks again.
      shows(view, MAY_POST);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("More options from that sheet: the full form is not covered by a sheet that opens again", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, MAY_POST);
      fireEvent.click(screen.getByRole("button", { name: "More options" }));
      expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
      expect(sheet()).toBeNull();
      view.again();
      view.again();
      expect(sheet()).toBeNull();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
    });

    it("a post the member starts to edit before the switch shows: no sheet opens over the form", () => {
      const view = asTeam();
      tapSwitch();
      fireEvent.click(screen.getByRole("button", { name: "Stub: edit a post" }));
      expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
      shows(view, MAY_POST);
      expect(sheet()).toBeNull();
      // Nor once the form is closed: the tap on the switch was answered when the switch showed.
      fireEvent.click(screen.getByRole("button", { name: "Close form" }));
      view.again();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("a post the member edits after the switch has shown: no sheet opens over the form", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, MAY_POST);
      fireEvent.click(screen.getByRole("button", { name: "Close sheet" }));
      fireEvent.click(screen.getByRole("button", { name: "Stub: edit a post" }));
      expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
      view.again();
      view.again();
      expect(sheet()).toBeNull();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
    });

    // The posting check never goes out again by itself once it has answered; if it did, the tap is still answered
    // by what it says in the end, not by a "no" from the middle of it.
    it("a check that is out again when the switch shows is waited for", () => {
      const view = asTeam();
      tapSwitch();
      shows(view, { ...MAY_POST, gateLoading: true });
      expect(screen.queryByRole("dialog")).toBeNull();
      shows(view, { gateLoading: false });
      expect(sheet()).toBeTruthy();
    });
  });

  it("only known compose values are kept", () => {
    expect(options.validateSearch.parse({ compose: "quick" })).toEqual({ compose: "quick" });
    expect(options.validateSearch.parse({ compose: "more" })).toEqual({ compose: "more" });
    expect(options.validateSearch.parse({ compose: "https://evil.example" })).toEqual({
      compose: "",
    });
    expect(options.validateSearch.parse({})).toEqual({ compose: "" });
  });

  // The last link of the chain from the landing page's posting buttons (see index.test.tsx): the page they keep as
  // the way on, read as the router reads an address and passed through this page's own search, opens the sheet.
  it("the way on from the landing page and from Complete my profile is this page with the sheet open", async () => {
    const { defaultParseSearch } =
      await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
    const { AVAILABILITY_POST_RETURN } = await import("@/lib/profile-return");
    const url = new URL(AVAILABILITY_POST_RETURN, "https://ballacity.test");
    expect(url.pathname).toBe("/availability");
    const search = options.validateSearch.parse(defaultParseSearch(url.search));
    expect(search).toEqual({ compose: "quick" });
    env.search = search;
    show();
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("the old Mine tab links redirect here, and the Players page links to it", () => {
    const src = readFileSync("src/routes/_tabs.players.tsx", "utf8");
    expect(src).toContain(
      'if (search.tab === "mine") throw redirect({ to: "/availability", replace: true });',
    );
    expect(src).toContain('to="/availability"');
    expect(src).not.toContain("<MineView");
  });
});
