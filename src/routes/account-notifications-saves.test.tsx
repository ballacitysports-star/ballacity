// @vitest-environment jsdom
/**
 * /account/notifications. A switch used to flash "Saved" at once while its save was fired and
 * forgotten, so a member who turned game-reminder pushes off kept getting them
 * (game-reminders.server.ts reads the saved row), and after a failed read the next switch wrote this
 * device's copy or the defaults over the saved settings. Now "Saved" and the bulk actions' toasts
 * come only after the server has the change, a failed save says so and the switch goes back, and the
 * switches wait for the saved settings: "Loading…", or an error with "Try again" on a failed read.
 * Rendered with the real store (src/lib/notification-prefs.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

type Row = { user_id: string; prefs: Record<string, Record<string, boolean>> };
const db = vi.hoisted(() => ({
  read: { data: null, error: null } as { data: unknown; error: unknown },
  readHold: null as null | Promise<void>,
  writes: [] as { error: unknown; wait?: Promise<void> }[],
  upserts: [] as Row[],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({ options: opts }),
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@/components/RequireAuth", () => ({
  withRequireAuth: (component: unknown) => component,
}));
vi.mock("@/components/layout/BackHeader", () => ({
  BackHeader: ({ title, actions }: { title: string; actions?: ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          if (db.readHold) await db.readHold;
          return db.read;
        },
        upsert: async (row: Row) => {
          db.upserts.push(row);
          const next = db.writes.shift() ?? { error: null };
          if (next.wait) await next.wait;
          return { error: next.error };
        },
      };
      return q;
    },
  },
}));

const { Route } = await import("@/routes/account.notifications");
const { resetNotifPrefsHydration } = await import("@/lib/notification-prefs");
const { toast } = await import("sonner");
const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;

const RAW = { message: "permission denied for table notification_preferences" };
const SAVE_FAILED = "Couldn't save your notification settings. Please try again.";
const LOAD_FAILED = "Couldn't load your notification settings.";
const MUTED = "Notifications muted, except in-app safety alerts";
/** The member's saved settings: game-reminder pushes off, which the defaults have on. */
const SAVED = { gameReminders: { inApp: true, push: false } };

const pushSwitch = (label: string) => screen.getByRole("switch", { name: `${label} push` });
const checked = (el: HTMLElement) => el.getAttribute("aria-checked");

beforeEach(() => {
  resetNotifPrefsHydration();
  window.localStorage.clear();
  db.read = { data: { prefs: SAVED }, error: null };
  db.readHold = null;
  db.writes = [];
  db.upserts = [];
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(cleanup);

describe("/account/notifications: the read", () => {
  it("says Loading…, with no switch, until the saved settings answer", async () => {
    let answer!: () => void;
    db.readHold = new Promise<void>((r) => (answer = r));
    render(<Page />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryByText("Mute everything else")).toBeNull();
    await act(async () => {
      answer();
    });
    expect(checked(await screen.findByRole("switch", { name: "Game reminders push" }))).toBe(
      "false",
    );
  });

  it("a failed read shows an error with Try again, no switch and no write; Try again shows the saved settings", async () => {
    db.read = { data: null, error: RAW };
    render(<Page />);
    expect(await screen.findByText(LOAD_FAILED)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).not.toContain("permission denied");
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryByText("Reset defaults")).toBeNull();
    expect(db.upserts).toEqual([]);
    db.read = { data: { prefs: SAVED }, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(checked(await screen.findByRole("switch", { name: "Game reminders push" }))).toBe(
      "false",
    );
    expect(db.upserts).toEqual([]);
  });
});

describe("/account/notifications: saving a switch", () => {
  it("says Saved only once the server has it, and saves it onto the saved settings", async () => {
    let answer!: () => void;
    db.writes.push({ error: null, wait: new Promise<void>((r) => (answer = r)) });
    render(<Page />);
    fireEvent.click(await screen.findByRole("switch", { name: "Messages push" }));
    await waitFor(() => expect(db.upserts).toHaveLength(1));
    expect(screen.queryByText("Saved")).toBeNull();
    await act(async () => {
      answer();
    });
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(db.upserts[0].prefs.messages.push).toBe(false);
    expect(db.upserts[0].prefs.gameReminders.push).toBe(false);
    expect(checked(pushSwitch("Messages"))).toBe("false");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a failed save says so, never Saved, and the switch goes back to the saved value", async () => {
    db.writes.push({ error: RAW });
    render(<Page />);
    fireEvent.click(await screen.findByRole("switch", { name: "Messages push" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED));
    expect(screen.queryByText("Saved")).toBeNull();
    expect(checked(pushSwitch("Messages"))).toBe("true");
  });
});

describe("/account/notifications: the bulk actions", () => {
  it("Mute everything else is one save, and its toast comes after the server has it", async () => {
    render(<Page />);
    fireEvent.click(await screen.findByText("Mute everything else"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(MUTED));
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].prefs.messages).toEqual({ inApp: false, push: false });
    // In-app safety alerts stay on.
    expect(db.upserts[0].prefs.safety.inApp).toBe(true);
    expect(checked(pushSwitch("Messages"))).toBe("false");
  });

  it("a failed bulk save says so, with no success toast, and every switch goes back", async () => {
    db.writes.push({ error: RAW });
    render(<Page />);
    fireEvent.click(await screen.findByText("Reset defaults"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByText("Saved")).toBeNull();
    // The saved value, not the defaults' (on).
    expect(checked(pushSwitch("Game reminders"))).toBe("false");
  });
});
