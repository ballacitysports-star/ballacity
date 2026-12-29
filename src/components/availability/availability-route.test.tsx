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
    loading: env.gateLoading,
  }),
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));
vi.mock("@/components/players/MineView", () => ({
  MineView: () => <section aria-label="Your posts, invitations and requests" />,
}));
vi.mock("@/components/availability/AvailabilityRequiredNotice", () => ({
  AvailabilityRequiredNotice: ({
    reason,
    missing,
    returnTo,
    onSwitched,
  }: {
    reason: string;
    missing?: { name: boolean; sportLevel: boolean };
    returnTo: string;
    onSwitched?: () => void;
  }) => (
    <div>
      <p>
        Notice: {reason} back to {returnTo}
      </p>
      <p>Missing name: {String(missing?.name)}</p>
      <button type="button" onClick={() => onSwitched?.()}>
        Stub: switched
      </button>
    </div>
  ),
}));
vi.mock("@/components/availability/QuickAvailabilitySheet", () => ({
  QuickAvailabilitySheet: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="I'm available sheet" /> : null,
}));
vi.mock("@/components/availability/PostAvailabilityDialog", () => ({
  PostAvailabilityDialog: () => <div role="dialog" aria-label="Full availability form" />,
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
  return render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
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

  it("waits for the posting check before acting on the flag", () => {
    env.search = { compose: "quick" };
    env.canPost = false;
    env.gateLoading = true;
    show();
    expect(screen.queryByRole("dialog")).toBeNull();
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
      answers(view, { canPost: true, reason: null, missing: { name: false, sportLevel: false } });
      expect(screen.getByRole("dialog", { name: "Full availability form" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "I'm available sheet" })).toBeNull();
      expect(env.navigate).toHaveBeenCalledTimes(1);
      expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    });

    it("compose=more, and the stored profile has no level either: then the sheet that asks for it", () => {
      env.search = { compose: "more" };
      const view = show();
      answers(view, {});
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "Full availability form" })).toBeNull();
    });

    it("compose=quick does not wait: the sheet opens and looks the level up itself", () => {
      env.search = { compose: "quick" };
      show();
      expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
      expect(env.navigate).toHaveBeenCalledWith({ search: { compose: "" }, replace: true });
    });

    it("a copy without a name: nothing is said or opened until the stored profile answers", () => {
      env.search = { compose: "quick" };
      env.missing = { name: true, sportLevel: true };
      const view = show();
      expect(screen.queryByText(/Notice:/)).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(env.navigate).not.toHaveBeenCalled();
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

  it("switched to the player profile and it can post: the quick sheet opens", () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    // The switch writes the new active profile before it reports success, so the check already passes.
    env.canPost = true;
    env.reason = null;
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
  });

  it("switched, but the player profile has no name: no sheet, the next step shows instead", () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    env.reason = "incomplete_profile";
    env.missing = { name: true, sportLevel: false };
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText("Notice: incomplete_profile back to /availability?compose=quick"),
    ).toBeTruthy();
  });

  it("switched, and the player profile lacks only a level: the sheet opens and asks for it", () => {
    env.canPost = false;
    env.reason = "wrong_profile";
    show();
    env.reason = "incomplete_profile";
    env.missing = { name: false, sportLevel: true };
    fireEvent.click(screen.getByRole("button", { name: "Stub: switched" }));
    expect(screen.getByRole("dialog", { name: "I'm available sheet" })).toBeTruthy();
    expect(screen.queryByText(/Notice:/)).toBeNull();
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
