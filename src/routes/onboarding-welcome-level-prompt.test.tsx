// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Setup's Sports step and the level. Posting when you're free needs a level in one sport; setup used to say nothing
 * about it and let a player walk past. Now it says what the level is for, and a player who presses Continue without
 * one is told once, with "Skip for now". Nothing is required: Continue a second time moves on too.
 *
 * The sports picker and the sports fields are the real ones; the rest of the screen is stubbed.
 */
const env = vi.hoisted(() => ({
  navigate: vi.fn(),
  user: { id: "me" },
  accountType: "player" as string,
  profile: {
    name: "Sam",
    username: "sam",
    avatar: "S",
    city: "",
    bio: "",
    birthday: "1990-01-01",
    searchRadiusMi: 10,
    sports: [] as { name: string; level?: unknown }[],
    links: [],
  },
  /** What the server holds: a new member has saved nothing yet. */
  saved: {},
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({}),
  }),
  useNavigate: () => env.navigate,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/birthday-lock", () => ({ useMyBirthdayLock: () => ({ data: null }) }));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: false, loading: false }),
}));
vi.mock("@/lib/account-type", () => ({
  useAccountType: () => ({ accountType: env.accountType, loading: false, refetch: vi.fn() }),
}));
vi.mock("@/lib/user-prefs-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-prefs-store")>()),
  // The saved profile has been read: setup shows no form before that.
  useMyProfileState: () => ({
    profile: env.profile,
    saved: env.saved,
    loaded: true,
    failed: false,
    retry: () => {},
  }),
  setProfileOverrides: vi.fn(),
}));
vi.mock("@/lib/profile-payload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/profile-payload")>()),
  saveProfileRow: vi.fn(async () => {}),
}));
vi.mock("@/hooks/use-autosave", () => ({
  useAutosave: () => ({ status: "saved", flush: vi.fn(async () => true) }),
}));
vi.mock("@/components/SaveStatus", () => ({ SaveStatus: () => null }));
vi.mock("@/components/ui/loading-state", () => ({ LoadingState: () => null }));
vi.mock("@/components/onboarding/OnboardingShell", () => ({
  OnboardingShell: ({ children, description }: { children: ReactNode; description?: string }) => (
    <div>
      <p data-testid="shell-description">{description}</p>
      {children}
    </div>
  ),
}));
vi.mock("@/components/PrimaryCTA", () => ({
  PrimaryCTA: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/profile/ProfileFormPrimitives", () => ({
  Section: ({ children, title }: { children: ReactNode; title: string }) => (
    <section aria-label={title}>{children}</section>
  ),
  validateBirthday: () => null,
}));
vi.mock("@/components/profile/ProfileBasicsFields", () => ({
  ProfileBasicsFields: () => <p>Basics fields</p>,
}));
vi.mock("@/components/profile/ProfileLocationFields", () => ({
  ProfileLocationFields: () => <p>Location fields</p>,
}));
vi.mock("@/components/profile/ProfileLinksFields", () => ({
  ProfileLinksFields: () => null,
  cleanProfileLinks: (l: unknown) => l,
  validateProfileUrl: () => null,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "me" } } }, error: null }),
    },
  },
}));

import { Route } from "@/routes/onboarding.welcome";

const OnboardingWelcome = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OnboardingWelcome />
    </QueryClientProvider>,
  );
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const onStep = (title: string) => screen.queryByRole("region", { name: title }) !== null;
const INTRO = "You need a level in one sport to post when you're free.";

beforeEach(() => {
  env.accountType = "player";
  env.profile = { ...env.profile, birthday: "1990-01-01", sports: [] };
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("setup: the Sports step and the level", () => {
  it("says what the level is for, once, above the sports", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }, { name: "Soccer" }] };
    open();
    press("Continue");
    expect(onStep("Sports")).toBe(true);
    expect(screen.getAllByText(`Hosts use your level to invite you. ${INTRO}`)).toHaveLength(1);
    // The level is asked as a question under each sport.
    expect(screen.getAllByText("What's your level?")).toHaveLength(2);
  });

  it("a younger player is not told that hosts will invite them", () => {
    const year = new Date().getFullYear() - 15;
    env.profile = { ...env.profile, birthday: `${year}-01-01`, sports: [{ name: "Basketball" }] };
    open();
    press("Continue");
    expect(screen.getByText(INTRO)).toBeTruthy();
    expect(screen.queryByText(/Hosts use your level/)).toBeNull();
  });

  it("Continue without a level stops once and says what is missing, by the sport's name", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
    open();
    press("Continue");
    expect(screen.queryByRole("alert")).toBeNull();
    press("Continue");
    expect(onStep("Sports")).toBe(true);
    const prompt = screen.getByRole("alert");
    expect(prompt.textContent).toContain("Add your basketball level to post when you're free.");
    expect(prompt.textContent).toContain("You can also add it later, when you post.");
    // Continue again moves on: the prompt never blocks.
    press("Continue");
    expect(onStep("Location")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Skip for now moves on, and the prompt does not come back", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
    open();
    press("Continue");
    press("Continue");
    const skip = screen.getByRole("button", { name: "Skip for now" });
    expect(skip.className).toContain("min-h-11");
    fireEvent.click(skip);
    expect(onStep("Location")).toBe(true);
    // Back to Sports and on again: said once already, so Continue goes straight through.
    press("Back");
    expect(onStep("Sports")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    press("Continue");
    expect(onStep("Location")).toBe(true);
  });

  // "Skip for now" is part of the step it leaves, so pressing it took the pressed button away and the keyboard fell
  // back to the page. It now goes to the name of the step that replaced it.
  it("Skip for now leaves the keyboard on the name of the next step, not on the page", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
    open();
    press("Continue");
    press("Continue");
    const skip = screen.getByRole("button", { name: "Skip for now" });
    skip.focus();
    expect(document.activeElement).toBe(skip);
    fireEvent.click(skip);
    expect(skip.isConnected).toBe(false);
    const now = document.activeElement as HTMLElement;
    expect(now).not.toBe(document.body);
    expect(now.textContent).toBe("Location");
    expect(now.tabIndex).toBe(-1);
    expect(now.className.split(/\s+/)).toContain("focus-visible:ring-2");
  });

  it("Continue takes the keyboard nowhere: it stays on Continue, which is still there", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
    open();
    const next = screen.getByRole("button", { name: "Continue" });
    next.focus();
    fireEvent.click(next);
    expect(onStep("Sports")).toBe(true);
    expect(document.activeElement).toBe(next);
    fireEvent.click(next);
    fireEvent.click(next);
    expect(onStep("Location")).toBe(true);
    expect(document.activeElement).toBe(next);
  });

  it("picking a level answers the prompt: it goes away, and Continue moves on", () => {
    env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
    open();
    press("Continue");
    press("Continue");
    expect(screen.getByRole("alert")).toBeTruthy();
    press("Basketball Rec League");
    expect(screen.queryByRole("alert")).toBeNull();
    press("Continue");
    expect(onStep("Location")).toBe(true);
  });

  it("with no sport picked it asks for both, and picking a sport keeps the prompt until a level is added", () => {
    open();
    press("Continue");
    press("Continue");
    expect(screen.getByRole("alert").textContent).toContain(
      "Pick a sport and your level to post when you're free.",
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /Tennis/ }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Add your tennis level to post when you're free.",
    );
  });

  it("a player who already has a level is never stopped", () => {
    env.profile = {
      ...env.profile,
      sports: [{ name: "Basketball", level: { system: "Level", tier: "Rec League" } }],
    };
    open();
    press("Continue");
    press("Continue");
    expect(onStep("Location")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a team, gym or trainer is not asked for a level and sees no line about posting", () => {
    for (const type of ["team", "gym", "trainer"]) {
      env.accountType = type;
      env.profile = { ...env.profile, sports: [{ name: "Basketball" }] };
      open();
      press("Continue");
      expect(onStep("Sports")).toBe(true);
      expect(screen.queryByText(new RegExp(INTRO))).toBeNull();
      press("Continue");
      expect(onStep("Location")).toBe(true);
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
  });
});

/**
 * A player's profile starts hidden, so "people can find you" was not true of what they were setting up. What is
 * true: a host sees who is asking to join. A team, gym or trainer is set up to be found, and keeps the sentence.
 */
describe("setup: what the basics are for", () => {
  it("a player is told hosts will know who is asking, not that people can find them", () => {
    open();
    expect(screen.getByTestId("shell-description").textContent).toBe(
      "Add the basics so hosts know who's asking to join. You can change any of it later.",
    );
  });

  it("a team, gym or trainer keeps the sentence about being found", () => {
    for (const type of ["team", "gym", "trainer"]) {
      env.accountType = type;
      open();
      expect(screen.getByTestId("shell-description").textContent).toBe(
        "Add the basics so people can find and trust you. You can change any of it later.",
      );
      cleanup();
    }
  });
});
