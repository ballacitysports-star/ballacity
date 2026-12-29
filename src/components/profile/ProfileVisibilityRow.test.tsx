// @vitest-environment jsdom
/**
 * The quick Hide / Show on your own profile. A failed or offline privacy read used to leave the
 * defaults in place ("Visible to everyone", "Hide profile"), and a tap then saved the defaults over
 * every stored privacy setting. The row now waits for an answer: "Loading…" until then (offline
 * included), an error with "Try again" on a failed read, and no button, so nothing is written.
 * Hide and Show save profile visibility only, never the rest of the row, and a save the read
 * after it could not confirm shows the same error rather than the value sent.
 *
 * The button says what it does: "Show to signed-in members", and "Show to everyone" only for a
 * member whose own pick of Everyone was written down in this browser. That the profile was on
 * Everyone when it was hidden does not count. After the tap the member is told who can see the
 * profile now.
 *
 * The row says what is stored. The settings hook shows a change at once, before it is stored;
 * the row does not: while a save is on its way, or waiting for a connection, it keeps what it
 * said, with "Saving…" on its button.
 * Rendered with the real hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  cohort: "adult" as string,
  /** Set for an account a guardian manages. */
  managed: false,
  /** While set, a save is refused with it. */
  upsertError: null as unknown,
  read: { data: null, error: null } as Answer,
  reads: 0,
  /** While set, reads wait for it: an answer that has not come back yet. */
  hold: null as Promise<void> | null,
  upserts: [] as Record<string, unknown>[],
  /** While set, a save does not answer: the write is on its way. */
  upsertHold: null as Promise<void> | null,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { id: "u1", app_metadata: db.managed ? { managed: true } : {} },
    loading: false,
  }),
}));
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
          const answer = db.read;
          if (db.hold) await db.hold;
          return answer;
        },
        upsert: async (row: Record<string, unknown>) => {
          db.upserts.push(row);
          if (db.upsertHold) await db.upsertHold;
          return { error: db.upsertError };
        },
      };
      return q;
    },
  },
}));

import { DEFAULT_PRIVACY } from "@/lib/privacy";
import { toast } from "sonner";
import { ProfileVisibilityRow } from "./ProfileVisibilityRow";

const SHOW_TO_MEMBERS = "Show to signed-in members";
const SHOW_TO_EVERYONE = "Show to everyone";
const NOW_HIDDEN =
  "Your profile is hidden. Your availability posts show you as \u201cPlayer\u201d.";
const MEMBERS_SEE_IT =
  "Signed-in members can now see your name and profile, including your upcoming games.";
/**
 * Where a member's own pick of who to be shown to is written down (Hide never writes it), and the key the old Hide
 * used.
 */
const REMEMBERED = "ballacity.picked-shown-to.u1";
const OLD_REMEMBERED = "ballacity.visibility-before-hide.u1";
const STAY_HIDDEN = "ballacity.stay-hidden.u1";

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
  screen.queryByRole("button", { name: SHOW_TO_MEMBERS }) ??
  screen.queryByRole("button", { name: SHOW_TO_EVERYONE });

beforeEach(() => {
  db.cohort = "adult";
  db.managed = false;
  db.upsertError = null;
  db.read = { data: STORED, error: null };
  db.reads = 0;
  db.hold = null;
  db.upserts = [];
  db.upsertHold = null;
  window.localStorage.clear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

/** A save that stays out until `release` is called. */
function holdSaves() {
  let release = () => {};
  db.upsertHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => release();
}

const VISIBLE_TO_MEMBERS = { ...STORED, profile_visibility: "members" };
const HIDDEN_TITLE = "Your profile is hidden";
const MEMBERS_TITLE = "Visible to signed-in members";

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

  it("says Loading…, with no button, while the read has not answered, then the stored setting", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    renderRow();
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(toggleButton()).toBeNull();
    await act(async () => answer());
    expect(await screen.findByRole("button", { name: SHOW_TO_MEMBERS })).toBeTruthy();
    expect(db.upserts).toEqual([]);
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
    expect(await screen.findByRole("button", { name: SHOW_TO_MEMBERS })).toBeTruthy();
    expect(screen.getByText("Your profile is hidden")).toBeTruthy();
    expect(db.upserts).toEqual([]);
  });

  it("shows the stored setting and saves Show as profile visibility only: signed-in members, never Everyone unasked", async () => {
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    // After the tap: exactly who can see the profile now, upcoming games included.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(MEMBERS_SEE_IT));
    expect(toast.success).toHaveBeenCalledTimes(1);
    // Nothing else is sent: the other stored settings stay as the database has them.
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
  });

  it("offers Show to everyone only to a member whose own pick of Everyone was written down, and goes back to it", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    window.localStorage.setItem(STAY_HIDDEN, "1");
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_EVERYONE }));
    // The card that needs no account lists upcoming public games, so the sentence says so.
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Anyone can now see your name and profile, even without an account, including your upcoming public games.",
      ),
    );
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "public" }]);
    // Shown: still their pick, for the next Hide, and the member is no longer counted as staying hidden.
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
  });

  it("does not take the old Show's stored value as a choice: it made profiles public unasked", async () => {
    window.localStorage.setItem(OLD_REMEMBERED, "public");
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(MEMBERS_SEE_IT));
    expect(screen.queryByRole("button", { name: SHOW_TO_EVERYONE })).toBeNull();
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
    expect(window.localStorage.getItem(OLD_REMEMBERED)).toBeNull();
    // The tap was a pick of signed-in members: that is what is written down.
    expect(window.localStorage.getItem(REMEMBERED)).toBe("members");
  });

  it("leaves upcoming games out of what it says when the member does not share their games", async () => {
    db.read = { data: { ...STORED, show_games_played: false }, error: null };
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Signed-in members can now see your name and profile.",
      ),
    );
  });

  // Only availability posts read "Player". A reel the member posts and a game they host carry their name, so the
  // row and the toast must not say "your posts".
  it("a hidden profile says what hiding means for availability posts and for hosts, with a way to Privacy", async () => {
    renderRow();
    await screen.findByRole("button", { name: SHOW_TO_MEMBERS });
    expect(
      screen.getByText(
        /Only you can open it, and your availability posts show you as \u201cPlayer\u201d\. Hosts of games you join still see your name\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/and your posts show you/)).toBeNull();
    const link = screen.getByRole("link", { name: "Change who can see it" });
    expect(link.getAttribute("href")).toBe("/account/privacy");
    // A link inside small text is one 16 px line high. Measured on a 320 px phone it was 33 px over two lines: the
    // padding above and below brings it to 44 px for a thumb, and an inline box's padding moves no line.
    expect(link.className.split(" ")).toContain("py-3.5");
  });

  // The text keeps 12rem beside the button, so the button drops under it on a narrow phone. A rem grows with the
  // reader's text size and the card does not: at 320 px with text at 150% the card has 234 px and 12rem is 288.
  // The text must never be held wider than the card.
  it("the text block never asks for more room than the card has", async () => {
    renderRow();
    await screen.findByRole("button", { name: SHOW_TO_MEMBERS });
    const text = screen.getByText("Your profile is hidden").parentElement!;
    const classes = text.className.split(" ");
    expect(classes).toContain("min-w-[min(12rem,100%)]");
    expect(classes).toContain("flex-1");
    expect(classes.filter((c) => c.startsWith("min-w-"))).toHaveLength(1);
    // The row it sits in lets the button drop under it.
    expect(text.parentElement!.className.split(" ")).toContain("flex-wrap");
  });

  it("a visible profile says who sees it, with Hide profile and the way to Privacy", async () => {
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    renderRow();
    expect(await screen.findByText("Visible to everyone")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide profile" })).toBeTruthy();
    const link = screen.getByRole("link", { name: "Privacy settings" });
    expect(link.getAttribute("href")).toBe("/account/privacy");
    expect(link.className.split(" ")).toContain("py-3.5");
    expect(screen.queryByText(/Player/)).toBeNull();
  });

  it("a save that fails says so, changes nothing remembered, and keeps the button", async () => {
    db.upsertError = RAW;
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't change your profile visibility. Try again.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(await screen.findByRole("button", { name: SHOW_TO_MEMBERS })).toBeTruthy();
  });

  it("Hide saves Only me as profile visibility only and counts as staying hidden; Show then shows to signed-in members", async () => {
    db.read = { data: { ...STORED, profile_visibility: "members" }, error: null };
    renderRow();
    expect(await screen.findByText("Visible to signed-in members")).toBeTruthy();
    db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Hide profile" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN));
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "private" }]);
    // Hiding is a choice to stay hidden: the notices on posts do not ask about it again. It writes nothing down
    // about who the profile was shown to.
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
    // The row reads again after the save.
    await waitFor(() => expect(db.reads).toBe(2));
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(MEMBERS_SEE_IT));
    expect(db.upserts[1]).toEqual({ user_id: "u1", profile_visibility: "members" });
    expect(window.localStorage.getItem(REMEMBERED)).toBe("members");
    expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
  });

  // A profile can be visible to everyone without the member ever choosing it: the old Show made profiles public
  // unasked, and an account with no saved setting counts as public. Hiding such a profile must not lead to a button
  // that puts it back on the open web in one tap.
  it("a profile that was visible to everyone without a pick of Everyone is offered signed-in members after Hide", async () => {
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    renderRow();
    const hide = await screen.findByRole("button", { name: "Hide profile" });
    db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
    fireEvent.click(hide);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN));
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_MEMBERS }));
    expect(screen.queryByRole("button", { name: SHOW_TO_EVERYONE })).toBeNull();
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    expect(db.upserts[1]).toEqual({ user_id: "u1", profile_visibility: "members" });
  });

  it("a member who picked Everyone themselves keeps Show to everyone through a Hide", async () => {
    window.localStorage.setItem(REMEMBERED, "public");
    db.read = { data: { ...STORED, profile_visibility: "public" }, error: null };
    renderRow();
    const hide = await screen.findByRole("button", { name: "Hide profile" });
    db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
    fireEvent.click(hide);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN));
    expect(window.localStorage.getItem(REMEMBERED)).toBe("public");
    fireEvent.click(await screen.findByRole("button", { name: SHOW_TO_EVERYONE }));
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    expect(db.upserts[1]).toEqual({ user_id: "u1", profile_visibility: "public" });
  });

  it("a save the read after it could not confirm shows the error with Try again, not the value sent; Try again shows what is stored", async () => {
    db.read = { data: { ...STORED, profile_visibility: "members" }, error: null };
    renderRow();
    const hide = await screen.findByRole("button", { name: "Hide profile" });
    db.read = { data: null, error: RAW };
    fireEvent.click(hide);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN));
    await waitFor(() => expect(db.reads).toBe(2));
    expect(await screen.findByText(TITLE)).toBeTruthy();
    expect(toggleButton()).toBeNull();
    expect(screen.queryByText("Your profile is hidden")).toBeNull();
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "private" }]);
    db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: SHOW_TO_MEMBERS })).toBeTruthy();
    expect(screen.getByText("Your profile is hidden")).toBeTruthy();
    expect(db.upserts).toHaveLength(1);
  });

  // "Your profile is hidden. Only you can open it" is a promise. Until the save has answered, the profile is as
  // open as it was, and the row must not say otherwise.
  describe("while a change is being saved", () => {
    it("Hide: the row keeps what it said, with Saving… on a button that keeps the keyboard", async () => {
      const release = holdSaves();
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      renderRow();
      const button = await screen.findByRole("button", { name: "Hide profile" });
      button.focus();
      db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
      fireEvent.click(button);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      // Sent, not stored: still visible, and nothing says hidden or "Player".
      expect(screen.getByText(MEMBERS_TITLE)).toBeTruthy();
      expect(screen.queryByText(HIDDEN_TITLE)).toBeNull();
      expect(screen.queryByText(/Player/)).toBeNull();
      expect(toast.success).not.toHaveBeenCalled();
      // The same button, saying that it is saving. Not `disabled`: that would drop the keyboard from it.
      expect(button.isConnected).toBe(true);
      expect(button.textContent).toBe("Saving\u2026");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect((button as HTMLButtonElement).disabled).toBe(false);
      expect(document.activeElement).toBe(button);
      expect(screen.queryByRole("button", { name: SHOW_TO_MEMBERS })).toBeNull();
      // A second press sends nothing more.
      fireEvent.click(button);
      await settle();
      expect(db.upserts).toHaveLength(1);

      release();
      expect(await screen.findByText(HIDDEN_TITLE)).toBeTruthy();
      expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN);
      expect(button.isConnected).toBe(true);
      await waitFor(() => expect(button.textContent).toBe(SHOW_TO_MEMBERS));
      expect(button.getAttribute("aria-disabled")).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it("Show: a hidden profile is not said to be visible before that is stored", async () => {
      const release = holdSaves();
      renderRow();
      const button = await screen.findByRole("button", { name: SHOW_TO_MEMBERS });
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      fireEvent.click(button);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      expect(screen.getByText(HIDDEN_TITLE)).toBeTruthy();
      expect(screen.queryByText(MEMBERS_TITLE)).toBeNull();
      expect(button.textContent).toBe("Saving\u2026");
      release();
      expect(await screen.findByText(MEMBERS_TITLE)).toBeTruthy();
      expect(toast.success).toHaveBeenCalledWith(MEMBERS_SEE_IT);
    });

    it("a Hide that is then refused: the row never said hidden, and the button is ready again", async () => {
      const release = holdSaves();
      db.upsertError = RAW;
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      renderRow();
      const button = await screen.findByRole("button", { name: "Hide profile" });
      fireEvent.click(button);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      expect(screen.queryByText(HIDDEN_TITLE)).toBeNull();
      release();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          "Couldn't change your profile visibility. Try again.",
        ),
      );
      expect(screen.getByText(MEMBERS_TITLE)).toBeTruthy();
      expect(screen.queryByText(HIDDEN_TITLE)).toBeNull();
      await waitFor(() => expect(button.textContent).toBe("Hide profile"));
      expect(button.getAttribute("aria-disabled")).toBeNull();
      expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
    });

    // No connection: the save waits, for as long as there is none. A tab closed meanwhile loses it. The member
    // must not have been told that the profile is hidden.
    it("with no connection a Hide waits, and the row goes on saying who can see the profile", async () => {
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      renderRow();
      const button = await screen.findByRole("button", { name: "Hide profile" });
      onlineManager.setOnline(false);
      db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
      fireEvent.click(button);
      await settle();
      await settle();
      expect(db.upserts).toEqual([]);
      expect(screen.getByText(MEMBERS_TITLE)).toBeTruthy();
      expect(screen.queryByText(HIDDEN_TITLE)).toBeNull();
      expect(screen.queryByText(/Player/)).toBeNull();
      expect(button.textContent).toBe("Saving\u2026");
      expect(toast.success).not.toHaveBeenCalled();
      expect(window.localStorage.getItem(STAY_HIDDEN)).toBeNull();
      onlineManager.setOnline(true);
      expect(await screen.findByText(HIDDEN_TITLE)).toBeTruthy();
      expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "private" }]);
      expect(toast.success).toHaveBeenCalledWith(NOW_HIDDEN);
      expect(window.localStorage.getItem(STAY_HIDDEN)).toBe("1");
    });

    it("with no connection a Show waits, and the row goes on saying hidden", async () => {
      renderRow();
      const button = await screen.findByRole("button", { name: SHOW_TO_MEMBERS });
      onlineManager.setOnline(false);
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      fireEvent.click(button);
      await settle();
      await settle();
      expect(db.upserts).toEqual([]);
      expect(screen.getByText(HIDDEN_TITLE)).toBeTruthy();
      expect(screen.queryByText(MEMBERS_TITLE)).toBeNull();
      expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
      onlineManager.setOnline(true);
      expect(await screen.findByText(MEMBERS_TITLE)).toBeTruthy();
      expect(window.localStorage.getItem(REMEMBERED)).toBe("members");
    });

    it("a row that first shows while a save is on its way says Loading… until the save has answered", async () => {
      const release = holdSaves();
      db.read = { data: VISIBLE_TO_MEMBERS, error: null };
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = render(
        <QueryClientProvider client={qc}>
          <ProfileVisibilityRow />
        </QueryClientProvider>,
      );
      const hide = await screen.findByRole("button", { name: "Hide profile" });
      db.read = { data: { ...STORED, profile_visibility: "private" }, error: null };
      fireEvent.click(hide);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      // Me is left and opened again while the save is still out: a new row, which was not there before the tap.
      view.rerender(<QueryClientProvider client={qc}>{null}</QueryClientProvider>);
      view.rerender(
        <QueryClientProvider client={qc}>
          <ProfileVisibilityRow />
        </QueryClientProvider>,
      );
      await settle();
      // What was sent is "Only me"; what is stored is not known to this row.
      expect(screen.getByText("Loading…")).toBeTruthy();
      expect(screen.queryByText(HIDDEN_TITLE)).toBeNull();
      expect(screen.queryByText(MEMBERS_TITLE)).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      release();
      expect(await screen.findByText(HIDDEN_TITLE)).toBeTruthy();
      expect(screen.getByRole("button", { name: SHOW_TO_MEMBERS })).toBeTruthy();
    });
  });

  it("is not shown to a member who is not a confirmed adult", async () => {
    db.cohort = "teen_16_17";
    const { container } = renderRow();
    await settle();
    expect(container.textContent).toBe("");
  });

  it("is not shown on an account a guardian manages, whatever its stored age group", async () => {
    db.managed = true;
    const { container } = renderRow();
    await settle();
    expect(container.textContent).toBe("");
    expect(db.upserts).toEqual([]);
  });
});
