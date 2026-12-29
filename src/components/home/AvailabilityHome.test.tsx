// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * WP 1.6: the top of Home. A member with nothing listed sees a large "I'm available" card that opens the quick sheet;
 * a listed member sees where their availability stands, with "Still available" when it is running out; four shortcuts
 * follow, Invitations counting pending requests. Hidden when signed out, in parent mode, or when the switch is off.
 *
 * WP 4.1: a member who can't post yet gets a dialog saying why with the next step (never a silent redirect); a tap
 * while the check loads is answered once it settles; a placeholder holds the space while the switch loads; "My
 * availability" and "Invitations" open /availability.
 */
const env = vi.hoisted(() => ({
  user: { id: "me" } as { id: string } | null,
  parentMode: false,
  guardianAccount: false,
  setting: null as unknown,
  settingError: null as unknown,
  posts: [] as Record<string, unknown>[],
  inbox: [] as { status: string }[],
  invites: [] as unknown[],
  canPost: true,
  reason: null as null | string,
  // What an incomplete profile lacks. A missing name is the case the sheet cannot fix.
  missing: { name: false, sportLevel: false },
  gateLoading: false,
  // The stored profile has not answered: "incomplete profile" rests on this browser's copy alone.
  profilePending: false,
  settingHold: null as Promise<void> | null,
  navigate: vi.fn(),
  reconfirm: vi.fn(async () => {}),
  games: vi.fn(),
  // How often the sheet was put on the page and taken off it. It knows of a post still on its way only while it
  // stays on the page.
  sheetMounts: 0,
  sheetUnmounts: 0,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    ...rest
  }: {
    children: React.ReactNode;
    to?: string;
    hash?: string;
    "aria-label"?: string;
  }) => (
    <a
      href={`${rest.to ?? "#"}${rest.hash ? `#${rest.hash}` : ""}`}
      aria-label={rest["aria-label"]}
    >
      {children}
    </a>
  ),
  useNavigate: () => env.navigate,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock("@/hooks/use-parent-mode", () => ({
  useParentMode: () => ({ isParentMode: env.parentMode, isGuardianAccount: env.guardianAccount }),
}));
// The rule itself is tested in availability-gate.test.ts. Here the stand-in follows it: the sheet may open for a
// member who may post, and for one who lacks nothing but a sport with a level.
vi.mock("@/lib/availability-gate", async (importOriginal) => ({
  // What a tap does with the answer is the real decision, shared with Find players.
  quickPostStep: (await importOriginal<typeof import("@/lib/availability-gate")>()).quickPostStep,
  availabilityGateMessage: (reason: string | null, missing?: { name: boolean }) =>
    reason ? `Why: ${reason}${missing?.name ? ", name" : ""}` : "",
  useAvailabilityGate: () => ({
    canPost: env.canPost,
    reason: env.reason,
    missing: env.missing,
    canStartQuickPost:
      !env.gateLoading &&
      (env.canPost || (env.reason === "incomplete_profile" && !env.missing.name)),
    profilePending: env.profilePending,
    loading: env.gateLoading,
  }),
}));
// The real notice reads profiles; here it only shows which reason it was given and the next step. Its switch
// button stands in for a successful "Switch to my player profile".
vi.mock("@/components/availability/AvailabilityRequiredNotice", () => ({
  AvailabilityRequiredNotice: ({
    reason,
    missing,
    onSwitched,
  }: {
    reason: string;
    missing?: { name: boolean; sportLevel: boolean };
    onSwitched?: () => void;
  }) => (
    <div>
      <p>Reason: {reason}</p>
      <p>Missing name: {String(missing?.name)}</p>
      <a href="/profile/edit">Complete my profile</a>
      <button type="button" onClick={() => onSwitched?.()}>
        Stub: switched
      </button>
    </div>
  ),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (env.settingHold) await env.settingHold;
            return {
              data: env.setting === null ? null : { value: env.setting },
              error: env.settingError,
            };
          },
        }),
      }),
    }),
  },
}));
vi.mock("@/lib/availability", () => ({
  listMyAvailabilities: async () => env.posts,
  listMyContactRequests: async () => env.inbox,
  reconfirmAvailability: env.reconfirm,
}));
vi.mock("@/lib/game-invites", () => ({
  listMyPendingGameInvites: async () => env.invites,
  respondToGameInvite: vi.fn(),
  gameInviteErrorMessage: () => "",
}));
vi.mock("@/components/availability/QuickAvailabilitySheet", async () => {
  const { useEffect } = await import("react");
  return {
    QuickAvailabilitySheet: ({
      open,
      onOpenChange,
      onPosted,
      onMoreOptions,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      onPosted: () => void;
      onMoreOptions?: () => void;
    }) => {
      useEffect(() => {
        env.sheetMounts += 1;
        return () => {
          env.sheetUnmounts += 1;
        };
      }, []);
      return open ? (
        <div role="dialog" aria-label="I'm available sheet">
          <button type="button" onClick={() => onOpenChange(false)}>
            Close sheet
          </button>
          <button type="button" onClick={onPosted}>
            Posted
          </button>
          <button type="button" onClick={onMoreOptions}>
            More options
          </button>
        </div>
      ) : null;
    },
  };
});

// What the notice says and saves is tested in SeenAsNotice.test.tsx. Here: when the card shows it.
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: ({ context, name }: { context: string; name?: string | null }) => (
    <div
      data-testid="seen-as"
      data-context={context}
      data-name={name === undefined ? "(left out)" : String(name)}
    />
  ),
}));

import { AvailabilityHome } from "./AvailabilityHome";

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const weekly = (id: string, confirmedDaysAgo: number) => ({
  id,
  user_id: "me",
  status: "open",
  sports: ["Basketball"],
  time_slots: [{ weekday: 2, start: "18:00", end: "20:00" }],
  timezone: "America/New_York",
  last_confirmed_at: ago(confirmedDaysAgo),
});

function tree(qc: QueryClient) {
  return (
    <QueryClientProvider client={qc}>
      <AvailabilityHome onFindGames={env.games} />
    </QueryClientProvider>
  );
}

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(tree(qc));
  return { ...view, again: () => view.rerender(tree(qc)) };
}

beforeEach(() => {
  env.user = { id: "me" };
  env.parentMode = false;
  env.guardianAccount = false;
  env.setting = null;
  env.settingError = null;
  env.posts = [];
  env.inbox = [];
  env.invites = [];
  env.canPost = true;
  env.reason = null;
  env.missing = { name: false, sportLevel: false };
  env.gateLoading = false;
  env.profilePending = false;
  env.settingHold = null;
  env.sheetMounts = 0;
  env.sheetUnmounts = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AvailabilityHome", () => {
  it("nothing listed: a large I'm available card that opens the quick sheet, then four shortcuts", async () => {
    show();
    const card = await screen.findByRole("button", { name: /I'm available/ });
    for (const name of ["Find players", "Invitations"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    // /discover only redirects to Home, so "Find games" uses Home's own list.
    fireEvent.click(screen.getByRole("button", { name: "Find games" }));
    expect(env.games).toHaveBeenCalledTimes(1);
    // "My games" is a place, not a filter: a link to the Upcoming list on Me that leaves Home's list alone.
    expect(screen.getByRole("link", { name: "My games" }).getAttribute("href")).toBe(
      "/profile#my-games",
    );
    expect(screen.queryByRole("button", { name: "My games" })).toBeNull();
    fireEvent.click(card);
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("leaves My games out for a guardian's account acting as a team: its Profile tab is the Parent Center", async () => {
    // Parent mode is off with a team, trainer or gym profile active, so the section still shows. /profile would
    // send this account on to the Parent Center, which has no Upcoming list.
    env.guardianAccount = true;
    show();
    await screen.findByRole("button", { name: /I'm available/ });
    expect(screen.queryByRole("link", { name: "My games" })).toBeNull();
    const shortcuts = screen.getByRole("navigation", { name: "Shortcuts" });
    expect(shortcuts.className).toContain("grid-cols-3");
    expect(shortcuts.className).not.toContain("grid-cols-4");
    for (const name of ["Find players", "Invitations"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Find games" })).toBeTruthy();
  });

  it("a member with no name gets a dialog saying why, with the next step, and stays on Home", async () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    const dialog = await screen.findByRole("dialog", { name: "Post your availability" });
    expect(dialog.textContent).toContain("Reason: incomplete_profile");
    // The notice is told what is missing, so it can name it and open Edit profile at that field.
    expect(dialog.textContent).toContain("Missing name: true");
    expect(screen.getByRole("link", { name: "Complete my profile" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("a member who lacks only a sport and level gets the sheet, which asks for them: no trip to Edit profile", async () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Complete my profile" })).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("no name and no sport: the name comes first, in the dialog", async () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: true };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    expect(await screen.findByRole("dialog", { name: "Post your availability" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
  });

  it("a tap while the check loads, for a member who then lacks only a level, opens the sheet", async () => {
    env.canPost = false;
    env.gateLoading = true;
    const view = show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    env.gateLoading = false;
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    view.again();
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull();
  });

  it("a tap while the posting check loads waits for it, then opens the sheet", async () => {
    env.canPost = false;
    env.gateLoading = true;
    const view = show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
    env.gateLoading = false;
    env.canPost = true;
    view.again();
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("a tap while the check loads, for a member who then can't post, explains instead", async () => {
    env.canPost = false;
    env.gateLoading = true;
    const view = show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    env.gateLoading = false;
    env.reason = "wrong_profile";
    view.again();
    expect(await screen.findByRole("dialog", { name: "Post your availability" })).toBeTruthy();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it("a no that rests on this browser's copy of the profile alone waits for the stored profile", async () => {
    // A browser the member never saved their profile in: the copy has no name, the stored profile may.
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: true };
    env.profilePending = true;
    const view = show();
    const button = await screen.findByRole("button", { name: /I'm available/ });
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button.getAttribute("aria-busy")).toBe("true");
    // It answers: a name and a level after all.
    env.profilePending = false;
    env.canPost = true;
    env.reason = null;
    env.missing = { name: false, sportLevel: false };
    view.again();
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull();
  });

  it("and explains when the stored profile answers that the name really is missing", async () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: true };
    env.profilePending = true;
    const view = show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    env.profilePending = false;
    view.again();
    expect(await screen.findByRole("dialog", { name: "Post your availability" })).toBeTruthy();
  });

  it("the dialog's description is the reason, so it is read with the title", async () => {
    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    const dialog = await screen.findByRole("dialog", { name: "Post your availability" });
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    // It names what is missing, as the notice under it does.
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      "Why: incomplete_profile, name",
    );
  });

  it("wrong profile: after switching to the player profile, the dialog closes and the quick sheet opens", async () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    await screen.findByRole("dialog", { name: "Post your availability" });
    // The switch writes the new active profile before it reports success, so the check already passes.
    env.canPost = true;
    env.reason = null;
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull(),
    );
  });

  it("switched, but the player profile has no name: the dialog shows that next step, not the sheet", async () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    await screen.findByRole("dialog", { name: "Post your availability" });
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    const dialog = await screen.findByRole("dialog", { name: "Post your availability" });
    await waitFor(() => expect(dialog.textContent).toContain("Reason: incomplete_profile"));
    expect(screen.getByRole("link", { name: "Complete my profile" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
  });

  it("switched, and the player profile lacks only a level: the dialog closes and the sheet asks for it", async () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    await screen.findByRole("dialog", { name: "Post your availability" });
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull(),
    );
  });

  it("the sheet joins the page at its first opening and stays: a post still on its way is not forgotten", async () => {
    show();
    const card = await screen.findByRole("button", { name: /I'm available/ });
    // Most visits to Home never post: nothing is mounted, and no profile is read for it, until the first tap.
    expect(env.sheetMounts).toBe(0);
    fireEvent.click(card);
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.sheetMounts).toBe(1);
    // Closed, by the member or after a post that stalled: the sheet is only hidden. Taken off the page it would
    // start from nothing at the next opening, and the same post could be sent a second time.
    fireEvent.click(screen.getByRole("button", { name: "Close sheet" }));
    expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
    expect(env.sheetUnmounts).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /I'm available/ }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(env.sheetMounts).toBe(1);
    expect(env.sheetUnmounts).toBe(0);
    // A post that lands closes it, and it is still the same sheet afterwards.
    fireEvent.click(screen.getByRole("button", { name: "Posted" }));
    expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
    expect(env.sheetUnmounts).toBe(0);
  });

  it("More options in the sheet opens the full form on My availability & invitations", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: /I'm available/ }));
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(env.navigate).toHaveBeenCalledWith({
      to: "/availability",
      search: { compose: "more" },
    });
  });

  it("listed: says so, links to My availability, offers another time", async () => {
    env.posts = [weekly("a", 1)];
    show();
    expect(await screen.findByText("You're available")).toBeTruthy();
    expect(screen.getByText(/Basketball · Listed until /)).toBeTruthy();
    expect(screen.getByRole("link", { name: "My availability" }).getAttribute("href")).toBe(
      "/availability",
    );
    expect(screen.getByRole("button", { name: /Add a time/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Still available" })).toBeNull();
  });

  it("Add a time follows the same posting check: the sheet, or the explanation", async () => {
    env.posts = [weekly("a", 1)];
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Add a time/ }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    cleanup();

    env.canPost = false;
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Add a time/ }));
    expect(await screen.findByRole("dialog", { name: "Post your availability" })).toBeTruthy();
    expect(env.navigate).not.toHaveBeenCalled();
    cleanup();

    // Every level was taken off the profile after posting: the sheet opens and asks again.
    env.missing = { name: false, sportLevel: true };
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Add a time/ }));
    expect(await screen.findByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Post your availability" })).toBeNull();
  });

  it("listed: the card says how others see the member on that post", async () => {
    env.posts = [weekly("a", 1)];
    show();
    const title = await screen.findByText("You're available");
    const notice = screen.getByTestId("seen-as");
    expect(notice.getAttribute("data-context")).toBe("posted");
    // No name is passed: the card has none to give, and the notice then says "your name".
    expect(notice.getAttribute("data-name")).toBe("null");
    // In the card, under its summary line.
    expect(title.parentElement?.contains(notice)).toBe(true);
    expect(screen.getAllByTestId("seen-as")).toHaveLength(1);
  });

  it("running out but still listed: others still see the post, so the card still says how", async () => {
    env.posts = [weekly("soon", 12)];
    show();
    expect(await screen.findByText("Still available to play?")).toBeTruthy();
    expect(screen.getByTestId("seen-as").getAttribute("data-context")).toBe("posted");
  });

  it("not listed any more, or nothing posted: nobody sees a post, and nothing is said about how", async () => {
    env.posts = [weekly("gone", 40)];
    show();
    expect(await screen.findByText("Still available to play?")).toBeTruthy();
    expect(screen.getByText(/Not listed/)).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
    cleanup();

    env.posts = [];
    show();
    expect(await screen.findByRole("button", { name: /I'm available/ })).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("running out: Still available in one tap", async () => {
    env.posts = [weekly("soon", 12)];
    show();
    expect(await screen.findByText("Still available to play?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Still available" }));
    await waitFor(() => expect(env.reconfirm).toHaveBeenCalledWith("soon", "open"));
  });

  it("counts pending requests and game invitations", async () => {
    env.inbox = [{ status: "pending" }, { status: "pending" }, { status: "accepted" }];
    env.invites = [{ id: "i1" }];
    show();
    const link = await screen.findByRole("link", { name: "Invitations, 3 waiting" });
    expect(link.getAttribute("href")).toBe("/availability");
  });

  it("holds the space with a placeholder while the switch loads, then shows the card", async () => {
    let release = () => {};
    env.settingHold = new Promise<void>((r) => (release = r));
    const { container } = show();
    const skeleton = screen.getByTestId("home-availability-skeleton");
    expect(skeleton.getAttribute("aria-hidden")).toBe("true");
    // The card (112px) and the shortcuts row (76px), so Home doesn't jump when it arrives.
    expect(skeleton.innerHTML).toContain("h-[112px]");
    expect(skeleton.innerHTML).toContain("h-[76px]");
    expect(screen.queryByRole("button", { name: /I'm available/ })).toBeNull();
    release();
    expect(await screen.findByRole("button", { name: /I'm available/ })).toBeTruthy();
    expect(container.querySelector('[data-testid="home-availability-skeleton"]')).toBeNull();
  });

  it("no placeholder in parent mode or signed out, even while the switch loads", () => {
    env.settingHold = new Promise<void>(() => {});
    env.parentMode = true;
    expect(show().container.innerHTML).toBe("");
    cleanup();
    env.parentMode = false;
    env.user = null;
    expect(show().container.innerHTML).toBe("");
  });

  it("hidden when the switch is off, in parent mode, or signed out; a failed read keeps it", async () => {
    env.setting = { enabled: false };
    const off = show();
    await new Promise((r) => setTimeout(r, 20));
    expect(off.container.innerHTML).toBe("");
    cleanup();

    env.setting = null;
    env.parentMode = true;
    expect(show().container.innerHTML).toBe("");
    cleanup();

    env.parentMode = false;
    env.user = null;
    expect(show().container.innerHTML).toBe("");
    cleanup();

    env.user = { id: "me" };
    env.settingError = { message: "boom" };
    show();
    expect(await screen.findByRole("button", { name: /I'm available/ })).toBeTruthy();
  });
});
