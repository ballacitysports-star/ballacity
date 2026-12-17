// @vitest-environment jsdom
/**
 * /account/privacy and /account/ai-privacy when the privacy read has not answered or failed. A failed
 * or offline read used to show the defaults (profile "Everyone", messages "Everyone", AI analysis on)
 * as the member's settings, with every control enabled, and one change then saved the defaults over
 * every stored setting. The controls now wait for an answer: "Loading…" until then (offline
 * included), an error with "Try again" on a failed read, and nothing written. Rows that do not need
 * the privacy read (Followers and requests, AI & Video Privacy, the profile photo control) show
 * either way. Rendered with the real hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  read: { data: null, error: null } as Answer,
  reads: 0,
  upserts: [] as Record<string, unknown>[],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => (
    <a href={to ?? "#"}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@/components/RequireAuth", () => ({
  withRequireAuth: (component: unknown) => component,
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/youth-features", () => ({ useMyAgeCategory: () => ({ category: "adult" }) }));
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
          return db.read;
        },
        upsert: async (row: Record<string, unknown>) => {
          db.upserts.push(row);
          return { error: null };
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
  db.upserts = [];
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

  it("shows the stored settings and saves a change onto them", async () => {
    renderPage(Page);
    const ai = await screen.findByRole("switch", { name: aiSwitch });
    expect(ai.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(ai);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(saved));
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0]).toMatchObject({ ...STORED, ai_processing: true });
    expect(toast.error).not.toHaveBeenCalled();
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
