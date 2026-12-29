// @vitest-environment jsdom
/**
 * /account/privacy and /account/ai-privacy when the privacy read has not answered or failed. A failed
 * or offline read used to show the defaults (profile "Everyone", messages "Everyone", AI analysis on)
 * as the member's settings, with every control enabled, and one change then saved the defaults over
 * every stored setting. The controls now wait for an answer: "Loading…" until then (offline
 * included), an error with "Try again" on a failed read, and nothing written. Rows that do not need
 * the privacy read (Followers and requests, AI & Video Privacy, the profile photo control) show
 * either way. Each control saves only its own column, and after a save the page shows what the
 * database stored. Rendered with the real hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  read: { data: null, error: null } as Answer,
  reads: 0,
  /** While set, reads wait for it: an answer that has not come back yet. */
  hold: null as Promise<void> | null,
  upserts: [] as Record<string, unknown>[],
  upsertOptions: [] as unknown[],
  /** While set, a save is refused with it. */
  upsertError: null as unknown,
  /** The member's age group by their birthday, and whether a guardian manages the account. */
  category: "adult" as string,
  managed: false,
  /**
   * The age group as it is stored, which the database's own rules go by. It can lag behind the birthday: a member
   * who has just turned 18 is still stored as a teen until the daily sweep has run. Undefined: not read.
   */
  cohort: "adult" as string | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { id: "u1", app_metadata: db.managed ? { managed: true } : {} },
    loading: false,
  }),
}));
vi.mock("@/components/RequireAuth", () => ({
  withRequireAuth: (component: unknown) => component,
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/youth-features", () => ({ useMyAgeCategory: () => ({ category: db.category }) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ status: db.cohort ? { cohort: db.cohort } : null }),
}));
vi.mock("@/lib/avatar-privacy", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAvatarVisibility: () => ({ value: "public", saving: false, update: vi.fn() }),
}));
vi.mock("@/components/account/DeleteAccountButton", () => ({ DeleteAccountButton: () => null }));
vi.mock("@/lib/ai-video-privacy.functions", () => ({
  listMyAiAnalyses: async () => [],
  deleteMyAiAnalysis: vi.fn(),
}));
vi.mock("@/lib/reels.functions", () => ({ deleteReel: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getUser: async () => ({ data: { user: { id: "u1" } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
    from: () => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          db.reads += 1;
          const answer = db.read;
          if (db.hold) await db.hold;
          return answer;
        },
        upsert: async (row: Record<string, unknown>, options: unknown) => {
          db.upserts.push(row);
          db.upsertOptions.push(options);
          return { error: db.upsertError };
        },
      };
      return q;
    },
  },
}));

const { Route: PrivacyRoute } = await import("@/routes/account.privacy");
const { Route: AiRoute } = await import("@/routes/account.ai-privacy");
const { DEFAULT_PRIVACY } = await import("@/lib/privacy");
const { toast } = await import("sonner");
const page = (route: unknown) =>
  (route as { options: { component: () => ReactNode } }).options.component;
const PrivacyPage = page(PrivacyRoute);
const AiPage = page(AiRoute);

const RAW = { message: "permission denied for table privacy_preferences", code: "42501" };
/** A member who has saved their settings: nothing on the page matches the defaults. */
const STORED = {
  ...DEFAULT_PRIVACY,
  user_id: "u1",
  profile_visibility: "private",
  allow_messages: "nobody",
  ai_processing: false,
  ai_training_opt_in: false,
};

function renderPage(Page: () => ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Page />
    </QueryClientProvider>,
  );
  return qc;
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const controls = () => [...screen.queryAllByRole("switch"), ...screen.queryAllByRole("radio")];

beforeEach(() => {
  db.read = { data: STORED, error: null };
  db.reads = 0;
  db.hold = null;
  db.upserts = [];
  db.upsertOptions = [];
  db.upsertError = null;
  db.category = "adult";
  db.managed = false;
  db.cohort = "adult";
  window.localStorage.clear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe.each([
  {
    name: "/account/privacy",
    Page: PrivacyPage,
    title: "Couldn't load your privacy settings.",
    aiSwitch: "AI video processing",
    saved: "Privacy settings saved",
  },
  {
    name: "/account/ai-privacy",
    Page: AiPage,
    title: "Couldn't load your AI preferences.",
    aiSwitch: "AI analysis of my clips",
    saved: "AI preferences saved",
  },
])("$name", ({ Page, title, aiSwitch, saved }) => {
  it("says Loading…, with no control, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    renderPage(Page);
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: aiSwitch })).toBeNull();
    expect(screen.queryByText(title)).toBeNull();
    expect(db.reads).toBe(0);
    expect(db.upserts).toEqual([]);
  });

  it("a failed read shows an error with Try again, no control and no write; Try again shows the stored settings", async () => {
    db.read = { data: null, error: RAW };
    renderPage(Page);
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).not.toContain("permission denied");
    expect(screen.queryByRole("switch", { name: aiSwitch })).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    db.read = { data: STORED, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    expect(ai.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(title)).toBeNull();
    expect(db.upserts).toEqual([]);
  });

  it("while the read has not answered, shows no control and no error; then the stored settings", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    renderPage(Page);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: aiSwitch })).toBeNull();
    expect(screen.queryByText(title)).toBeNull();
    await act(async () => answer());
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    expect(ai.getAttribute("aria-checked")).toBe("false");
    expect(db.upserts).toEqual([]);
  });

  it("shows the stored settings and saves a change as that column only", async () => {
    renderPage(Page);
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    expect(ai.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(ai);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(saved));
    expect(db.upserts).toEqual([{ user_id: "u1", ai_processing: true }]);
    expect(db.upsertOptions).toEqual([{ onConflict: "user_id" }]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("after a save, reads again and shows what the database stored", async () => {
    // The database keeps AI analysis off (a minor whose guardian has not allowed it).
    renderPage(Page);
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    fireEvent.click(ai);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(saved));
    await waitFor(() => expect(db.reads).toBe(2));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: aiSwitch }).getAttribute("aria-checked")).toBe(
        "false",
      ),
    );
    expect(db.upserts).toEqual([{ user_id: "u1", ai_processing: true }]);
  });

  it("a saved change the read after it could not confirm is not shown: the error with Try again, then what the database stored", async () => {
    renderPage(Page);
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    // The database keeps AI analysis off (a minor whose guardian has not allowed it), and the
    // read after the save fails: the switch must not stay on as if that were stored.
    db.read = { data: null, error: RAW };
    fireEvent.click(ai);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(saved));
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByRole("switch", { name: aiSwitch })).toBeNull();
    expect(db.reads).toBe(2);
    db.read = { data: STORED, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const after = await screen.findByRole("switch", { name: aiSwitch });
    expect(after.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(title)).toBeNull();
    expect(db.upserts).toEqual([{ user_id: "u1", ai_processing: true }]);
  });
});

describe("/account/privacy: each control saves only its own column", () => {
  const switches: Array<[string, Record<string, unknown>]> = [
    ["Show sports and skill levels", { show_sports: false }],
    ["Show games played", { show_games_played: false }],
    ["Show online status", { show_online_status: false }],
    ["Private account", { require_follow_approval: true }],
    ["Hosts you've played with can invite you again", { allow_regular_invites: false }],
    ["Marketing communications", { marketing_emails: true }],
    ["AI video processing", { ai_processing: true }],
  ];
  it.each(switches)("%s", async (name, change) => {
    renderPage(PrivacyPage);
    fireEvent.click(await screen.findByRole("switch", { name }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", ...change }]);
  });

  const choices: Array<[string, string, Record<string, unknown>]> = [
    ["Profile visibility", "Signed-in members", { profile_visibility: "members" }],
    ["Location precision", "City only", { location_precision: "city" }],
    ["Who can message you", "Shared games or chats", { allow_messages: "shared" }],
    ["Who can invite you to games", "No one", { allow_invites: "nobody" }],
  ];
  it.each(choices)("%s: %s", async (group, option, change) => {
    renderPage(PrivacyPage);
    const radios = await screen.findByRole("radiogroup", { name: group });
    fireEvent.click(within(radios).getByText(option));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", ...change }]);
  });
});

describe("/account/ai-privacy: each switch saves only its own column", () => {
  it.each([
    ["AI analysis of my clips", { ai_processing: true }],
    ["Allow my uploaded videos to be used to improve/train AI", { ai_training_opt_in: true }],
  ])("%s", async (name, change) => {
    renderPage(AiPage);
    fireEvent.click(await screen.findByRole("switch", { name }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("AI preferences saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", ...change }]);
  });

  it("shows no AI preference after a failed read, only the error with Try again", async () => {
    db.read = { data: null, error: RAW };
    renderPage(AiPage);
    await screen.findByText("Couldn't load your AI preferences.");
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryByText("AI analysis of my clips")).toBeNull();
    expect(
      screen.queryByText("Allow my uploaded videos to be used to improve/train AI"),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("/account/privacy: the stored settings", () => {
  it("shows the member's own visibility and who can message them, not the defaults", async () => {
    renderPage(PrivacyPage);
    await screen.findByRole("switch", { name: "AI video processing" });
    const checked = (group: string) =>
      screen.getByRole("radiogroup", { name: group }).querySelector('[aria-checked="true"]')
        ?.textContent;
    expect(checked("Profile visibility")).toContain("Only me");
    expect(checked("Who can message you")).toContain("No one");
    expect(controls().length).toBeGreaterThan(0);
  });

  it("keeps Your data on screen while the settings read failed", async () => {
    db.read = { data: null, error: RAW };
    renderPage(PrivacyPage);
    await screen.findByText("Couldn't load your privacy settings.");
    expect(screen.getByText("Download my data")).toBeTruthy();
    // The only control left is the profile photo's, which has its own read.
    const photo = screen.getByRole("radiogroup", { name: "Photo visibility" });
    expect(controls().filter((c) => !photo.contains(c))).toEqual([]);
  });
});

describe("/account/privacy: rows that do not need the privacy read", () => {
  const linkTo = (text: string) => screen.getByText(text).closest("a")?.getAttribute("href");
  const expectIndependentRows = () => {
    expect(linkTo("Followers and requests")).toBe("/account/follow-requests");
    expect(linkTo("AI & Video Privacy")).toBe("/account/ai-privacy");
    const photo = screen.getByRole("radiogroup", { name: "Photo visibility" });
    expect(photo.querySelector('[aria-checked="true"]')?.textContent).toContain("Everyone");
  };
  const expectNoPrivacyControls = () => {
    const photo = screen.getByRole("radiogroup", { name: "Photo visibility" });
    expect(controls().filter((c) => !photo.contains(c))).toEqual([]);
    expect(screen.queryByText("Who can see your profile")).toBeNull();
    expect(screen.queryByText("Private account")).toBeNull();
    expect(screen.queryByText("AI video & highlight processing")).toBeNull();
    // No value that was never read: none of the privacy choices is on screen at all.
    for (const text of [
      "Only me",
      "Approximate area",
      "City only",
      "Shared games or chats",
      "No one",
      "Show sports & skill levels",
      "Show games played",
      "Show online status",
      "Marketing communications",
      "Hosts you've played with can invite you again",
    ]) {
      expect(screen.queryByText(text)).toBeNull();
    }
  };

  it("show when the privacy read failed, and the privacy controls stay hidden", async () => {
    db.read = { data: null, error: RAW };
    renderPage(PrivacyPage);
    await screen.findByText("Couldn't load your privacy settings.");
    expectIndependentRows();
    expectNoPrivacyControls();
    expect(db.upserts).toEqual([]);
  });

  it("show while the privacy read has not answered (offline)", async () => {
    onlineManager.setOnline(false);
    renderPage(PrivacyPage);
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectIndependentRows();
    expectNoPrivacyControls();
  });

  it("show alongside the settings once they have loaded", async () => {
    renderPage(PrivacyPage);
    await screen.findByRole("switch", { name: "Private account" });
    expectIndependentRows();
    expect(screen.getByRole("radiogroup", { name: "Profile visibility" })).toBeTruthy();
  });
});

/**
 * The quick Hide / Show on Me and the "how others see you" notices keep two notes on this browser: who the member
 * picked to be shown to, and that they chose to stay hidden. A choice made here, on the page that owns the setting,
 * keeps them in step, for the members who have that quick control: confirmed adults, told as Me tells them, by the
 * stored age group.
 *
 * Only writing a note down is kept to those members. Taking the first note back is not: a pick of signed-in members
 * removes an earlier pick of Everyone for anyone, and whatever the save then does, so Show never goes back to
 * Everyone after it.
 *
 * The first note is only ever a pick the member made themselves. This page is where Everyone can be picked, so it is
 * the one way to "Show to everyone" on Me: that a profile was visible to everyone when it was hidden does not count
 * (the old Show made profiles public unasked, and an account with no saved setting counts as public).
 */
describe("/account/privacy: a visibility chosen here is remembered like one chosen on Me", () => {
  const REMEMBERED = "ballacity.picked-shown-to.u1";
  const STAY_HIDDEN = "ballacity.stay-hidden.u1";
  const choose = async (option: string) => {
    const radios = await screen.findByRole("radiogroup", { name: "Profile visibility" });
    fireEvent.click(within(radios).getByText(option));
  };

  it("Only me, from a profile that was on Everyone: counts as choosing to stay hidden, and Everyone is not written down", async () => {
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    renderPage(PrivacyPage);
    await choose("Only me");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "private" }]);
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
  });

  it("Everyone picked here is written down, and ends Stay hidden: it is what Show on Me goes back to", async () => {
    window.localStorage.setItem(STAY_HIDDEN, "1");
    renderPage(PrivacyPage);
    await choose("Everyone");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "public" }]);
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
  });

  it("Only me after a pick of Everyone keeps that pick for Show", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    renderPage(PrivacyPage);
    await choose("Only me");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
  });

  it("Signed-in members picked by a hidden member replaces an earlier pick of Everyone, and ends Stay hidden", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    window.localStorage.setItem(STAY_HIDDEN, "1");
    renderPage(PrivacyPage);
    await choose("Signed-in members");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(window.localStorage.getItem(REMEMBERED)).toBe("members");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
  });

  it("a save of another setting touches neither note", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    window.localStorage.setItem(STAY_HIDDEN, "1");
    renderPage(PrivacyPage);
    fireEvent.click(await screen.findByRole("switch", { name: "Show online status" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
  });

  it("a pick of Everyone that could not be saved is not written down", async () => {
    db.upsertError = RAW;
    renderPage(PrivacyPage);
    await choose("Everyone");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
  });

  it("a save that fails records nothing", async () => {
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    db.upsertError = RAW;
    renderPage(PrivacyPage);
    await choose("Only me");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
  });

  // The database turns a teen's Everyone into signed-in members without a word, and it goes by the stored age
  // group. So does what is written down here: a pick the database did not store is not one Show may go back to.
  it("Everyone picked by a member whose stored age group is still a teen's is not written down, though their birthday says adult", async () => {
    db.category = "adult";
    db.cohort = "teen_16_17";
    window.localStorage.setItem(STAY_HIDDEN, "1");
    renderPage(PrivacyPage);
    await choose("Everyone");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "public" }]);
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    // Nor is anything else about the quick control changed for a member who does not have it.
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
  });

  it.each([
    ["the stored age group is not known", { category: "adult", cohort: undefined }],
    ["the stored age group is a teen's", { category: "adult", cohort: "teen_16_17" }],
    ["the age group by birthday is not known", { category: "unknown", cohort: undefined }],
  ])(
    "Signed-in members takes an earlier pick of Everyone back even when %s",
    async (_when, who) => {
      db.category = who.category;
      db.cohort = who.cohort;
      window.localStorage.setItem(REMEMBERED, "public");
      renderPage(PrivacyPage);
      await choose("Signed-in members");
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
      // Taken back, and nothing written in its place: this member has no pick on record.
      expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    },
  );

  it("Signed-in members takes an earlier pick of Everyone back even when the save fails: it may have been stored", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    db.upsertError = { message: "Failed to fetch" };
    renderPage(PrivacyPage);
    await choose("Signed-in members");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
  });

  it("no other pick takes it back: a failed Only me, or another setting, leaves Everyone on record", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    db.upsertError = RAW;
    renderPage(PrivacyPage);
    await choose("Only me");
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("switch", { name: "Show online status" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
  });

  it.each([
    ["a teen", { category: "teen", cohort: "teen_16_17", managed: false }],
    [
      "a member whose age group is not known",
      { category: "unknown", cohort: undefined, managed: false },
    ],
    ["an account a guardian manages", { category: "adult", cohort: "adult", managed: true }],
  ])("nothing is recorded for %s: they have no quick Show", async (_who, who) => {
    db.category = who.category;
    db.cohort = who.cohort;
    db.managed = who.managed;
    db.read = { data: { ...STORED, profile_visibility: "members" }, error: null };
    renderPage(PrivacyPage);
    await choose("Only me");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Privacy settings saved"));
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "private" }]);
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
    // Nor a pick of who to be shown to: the database decides what a younger member may choose, and this browser
    // keeps no note that a later quick Show could go back to.
    db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
    await choose("Signed-in members");
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
  });
});
