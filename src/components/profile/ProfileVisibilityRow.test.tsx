// @vitest-environment jsdom
/**
 * The quick Hide / Show on your own profile. A failed or offline privacy read used to leave the
 * defaults in place ("Visible to everyone", "Hide profile"), and a tap then saved the defaults over
 * every stored privacy setting. The row now waits for an answer: "Loading…" until then (offline
 * included), an error with "Try again" on a failed read, and no button, so nothing is written.
 * Rendered with the real hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  cohort: "adult" as string,
  read: { data: null, error: null } as Answer,
  reads: 0,
  upserts: [] as Record<string, unknown>[],
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ status: { cohort: db.cohort } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } }, error: null }) },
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

import { DEFAULT_PRIVACY } from "@/lib/privacy";
import { toast } from "sonner";
import { ProfileVisibilityRow } from "./ProfileVisibilityRow";

const RAW = { message: "permission denied for table privacy_preferences", code: "42501" };
const TITLE = "Couldn't load your profile visibility.";
/** A hidden profile with other settings the member chose: none of them the defaults. */
const STORED = {
  ...DEFAULT_PRIVACY,
  user_id: "u1",
  profile_visibility: "private",
  allow_messages: "nobody",
  ai_processing: false,
};

function renderRow() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ProfileVisibilityRow />
    </QueryClientProvider>,
  );
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const toggleButton = () =>
  screen.queryByRole("button", { name: "Hide profile" }) ??
  screen.queryByRole("button", { name: "Show profile" });

beforeEach(() => {
  db.cohort = "adult";
  db.read = { data: STORED, error: null };
  db.reads = 0;
  db.upserts = [];
  window.localStorage.clear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("ProfileVisibilityRow", () => {
  it("says Loading…, with no button, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    renderRow();
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(toggleButton()).toBeNull();
    expect(screen.queryByText(/Visible to/)).toBeNull();
    expect(db.reads).toBe(0);
  });

  it("a failed read shows an error with Try again and no button; Try again shows the stored setting", async () => {
    db.read = { data: null, error: RAW };
    renderRow();
    expect(await screen.findByText(TITLE)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).not.toContain("permission denied");
    expect(toggleButton()).toBeNull();
    expect(screen.queryByText(/Visible to/)).toBeNull();
    db.read = { data: STORED, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Show profile" })).toBeTruthy();
    expect(screen.getByText("Your profile is hidden")).toBeTruthy();
    expect(db.upserts).toEqual([]);
  });

  it("shows the stored setting and saves Show onto the other stored settings", async () => {
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: "Show profile" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Your profile is visible again"),
    );
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0]).toMatchObject({
      ...STORED,
      profile_visibility: "public",
      allow_messages: "nobody",
      ai_processing: false,
    });
  });

  it("is not shown to a member who is not a confirmed adult", async () => {
    db.cohort = "teen_16_17";
    const { container } = renderRow();
    await settle();
    expect(container.textContent).toBe("");
  });
});
