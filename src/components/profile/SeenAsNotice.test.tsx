// @vitest-environment jsdom
/**
 * How others see a member, said where they are about to be seen. A new account starts hidden, and a hidden member's
 * posts and chats read "Player": the notice says so and offers "Show my name to signed-in members" or "Stay hidden".
 *
 * What these pin:
 *   - who is offered the choice: a confirmed adult, never a younger member, an account a guardian manages, or an
 *     account whose age group is not known yet;
 *   - nothing is shown, and nothing can be saved, before the stored setting has been read;
 *   - Show saves profile visibility only, as "signed-in members", and then says who can see the profile now;
 *   - nothing says a name is shown before that is stored: while the save is out (or waiting for a connection) the
 *     choice stays where it is, and after a failed save the keyboard is still on the button that was pressed;
 *   - a notice the member has just used never vanishes with what it was saying: when the settings cannot be read
 *     after a Show, it says that it cannot tell who sees the profile, and offers the read again;
 *   - "Stay hidden" saves nothing to the database, and is remembered per account so the question is not repeated;
 *   - except while what is stored is in doubt (a Show that got no answer, and the settings not read again yet):
 *     then it also saves "Only me", so that the member's last answer holds whatever became of that Show.
 * Rendered with the real privacy hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  user: { id: "u1", app_metadata: {} } as { id: string; app_metadata: object } | null,
  cohort: "adult" as string | undefined,
  profileName: "Dana Lee" as string | null,
  read: { data: null, error: null } as Answer,
  reads: 0,
  hold: null as Promise<void> | null,
  upserts: [] as Record<string, unknown>[],
  upsertError: null as unknown,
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
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: db.user, loading: false }) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({ status: db.cohort ? { cohort: db.cohort } : undefined }),
}));
vi.mock("@/lib/user-prefs-store", () => ({
  // `profile.name` is never null: with no saved name it is a stand-in made from the sign-in details, which nobody
  // else sees. The notice must take the saved name (`ownName`) and never that one.
  useMyProfileState: () => ({
    profile: { name: "dana.lee83" },
    loaded: true,
    rowRead: db.profileName !== null,
    ownName: db.profileName,
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: db.user }, error: null }) },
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

import { DEFAULT_PRIVACY, useMyPrivacy } from "@/lib/privacy";
import {
  HostSeesNameNotice,
  SeenAsNotice,
  SeenAsPointer,
  type SeenAsContext,
} from "./SeenAsNotice";

const HIDDEN = { ...DEFAULT_PRIVACY, user_id: "u1", profile_visibility: "private" };
const TO_MEMBERS = { ...HIDDEN, profile_visibility: "members" };
const SHOW = "Show my name to signed-in members";
const STAY = "Stay hidden";
const STAY_KEY = (id: string) => `ballacity.stay-hidden.${id}`;
const REMEMBERED_KEY = (id: string) => `ballacity.picked-shown-to.${id}`;
const POST_LINE = "Others see this post as \u201cPlayer\u201d.";
const POSTS_LINE = "Others see your posts as \u201cPlayer\u201d.";
const CHAT_LINE = "This chat shows you as \u201cPlayer\u201d, but message alerts show your name.";
const MEMBERS_SEE_IT =
  "Signed-in members can now see your name and profile, including your upcoming games.";

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}
const renderNotice = (context: SeenAsContext, name?: string | null) =>
  renderWith(
    name === undefined ? (
      <SeenAsNotice context={context} />
    ) : (
      <SeenAsNotice context={context} name={name} />
    ),
  );

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  db.user = { id: "u1", app_metadata: {} };
  db.cohort = "adult";
  db.profileName = "Dana Lee";
  db.read = { data: HIDDEN, error: null };
  db.reads = 0;
  db.hold = null;
  db.upserts = [];
  db.upsertError = null;
  db.upsertHold = null;
  window.localStorage.clear();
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

describe("SeenAsNotice: who is offered the choice", () => {
  it("nothing for a visitor who is not signed in, and no setting is read", async () => {
    db.user = null;
    const { container } = renderNotice("post", "Dana");
    await settle();
    expect(container.textContent).toBe("");
    expect(db.reads).toBe(0);
  });

  it.each(["teen_13_15", "teen_16_17", "child_under_13"])(
    "nothing for a younger member (%s): their visibility stays with their guardian's controls",
    async (cohort) => {
      db.cohort = cohort;
      const { container } = renderNotice("post", "Dana");
      await settle();
      expect(container.textContent).toBe("");
      expect(screen.queryByRole("button")).toBeNull();
    },
  );

  it("nothing while the age group is not known: the choice is never offered on a guess", async () => {
    db.cohort = undefined;
    const { container } = renderNotice("message", "Dana");
    await settle();
    expect(container.textContent).toBe("");
  });

  it("nothing on an account a guardian manages, even one stored as an adult", async () => {
    db.user = { id: "u1", app_metadata: { managed: true } };
    const { container } = renderNotice("post", "Dana");
    await settle();
    expect(container.textContent).toBe("");
    expect(db.upserts).toEqual([]);
  });
});

describe("SeenAsNotice: before the stored setting is known", () => {
  it("shows nothing while the read has not answered, then the choice", async () => {
    let answer = () => {};
    db.hold = new Promise<void>((r) => (answer = r));
    const { container } = renderNotice("post", "Dana");
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
    await act(async () => answer());
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
  });

  it("shows nothing when the read failed: no default is shown or saved", async () => {
    db.read = { data: null, error: { message: "permission denied", code: "42501" } };
    const { container } = renderNotice("post", "Dana");
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
    expect(db.upserts).toEqual([]);
  });

  it("an account with no stored row is an adult's default, visible: no choice, one quiet line", async () => {
    db.read = { data: null, error: null };
    renderNotice("post", "Dana");
    expect(await screen.findByText("Others see this post as \u201cDana\u201d.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("SeenAsNotice: a hidden member about to post", () => {
  it("says others see Player, what showing opens, and offers the two answers", async () => {
    renderNotice("post", "Dana Lee");
    const group = await screen.findByRole("group", {
      name: `Your profile is hidden. ${POST_LINE}`,
    });
    expect(group.textContent).toContain(
      "If you show it, signed-in members see \u201cDana Lee\u201d and can open your profile: your age, teams and upcoming games included.",
    );
    const buttons = screen.getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual([SHOW, STAY]);
    // Nothing is written by being shown.
    expect(db.upserts).toEqual([]);
  });

  it("both answers are full-size tap targets", async () => {
    renderNotice("post", "Dana");
    for (const name of [SHOW, STAY]) {
      const button = await screen.findByRole("button", { name });
      expect(button.className).toContain("min-h-11");
      expect(button.className).toContain("w-full");
      expect(button.getAttribute("type")).toBe("button");
    }
  });

  it("leaves upcoming games out when the member does not share their games", async () => {
    db.read = { data: { ...HIDDEN, show_games_played: false }, error: null };
    renderNotice("post", "Dana");
    const group = await screen.findByRole("group");
    expect(group.textContent).toContain("your age and teams included.");
    expect(group.textContent).not.toContain("upcoming games");
  });

  it("says your name when the caller has no name to give", async () => {
    renderNotice("post", null);
    const group = await screen.findByRole("group");
    expect(group.textContent).toContain("signed-in members see your name and can open");
  });

  it("reads the member's own name when the caller leaves it out", async () => {
    db.profileName = "Sam Okafor";
    renderNotice("post");
    const group = await screen.findByRole("group");
    expect(group.textContent).toContain("signed-in members see \u201cSam Okafor\u201d and");
  });

  it("left to read the name itself, it says your name while the saved one is not known: never a guess", async () => {
    // The profile could not be read: its name is the stand-in made from the email address.
    db.profileName = null;
    renderNotice("post");
    const group = await screen.findByRole("group");
    expect(group.textContent).toContain("signed-in members see your name and can open");
    expect(group.textContent).not.toContain("dana.lee83");
  });

  it("Show saves profile visibility only, as signed-in members, then says who can see the profile now", async () => {
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    // Only the one column: every other stored setting stays as the database has it.
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
    expect(screen.queryByRole("button", { name: SHOW })).toBeNull();
    expect(screen.queryByRole("button", { name: STAY })).toBeNull();
    expect(screen.getByRole("link", { name: "Change who can see it" }).getAttribute("href")).toBe(
      "/account/privacy",
    );
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
  });

  it("after Show, focus moves to what replaced the button", async () => {
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    const said = await screen.findByText(MEMBERS_SEE_IT);
    await waitFor(() => expect(document.activeElement).toBe(said.parentElement));
    expect(said.parentElement?.getAttribute("tabindex")).toBe("-1");
  });

  // A save takes two round trips, and with no connection it waits for as long as there is none.
  it("a Show stored after the member has gone on to type: the keyboard stays with them", async () => {
    const release = holdSaves();
    renderWith(
      <>
        <SeenAsNotice context="message" name="Dana" />
        <input aria-label="Message" />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    await waitFor(() => expect(db.upserts).toHaveLength(1));
    const message = screen.getByRole("textbox", { name: "Message" });
    message.focus();
    release();
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    await settle();
    expect(document.activeElement).toBe(message);
  });

  // In a sheet, a tap that does not put the keyboard on the button leaves it on the sheet's own frame.
  it("a Show stored with the keyboard on what holds the notice: it goes to what replaced the button", async () => {
    const release = holdSaves();
    const { container } = renderWith(
      <div tabIndex={-1} data-testid="frame">
        <SeenAsNotice context="post" name="Dana" />
      </div>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    container.querySelector<HTMLElement>("[data-testid=frame]")!.focus();
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    await waitFor(() => expect(db.upserts).toHaveLength(1));
    release();
    const said = await screen.findByText(MEMBERS_SEE_IT);
    await waitFor(() => expect(document.activeElement).toBe(said.parentElement));
  });

  it("after Show, the sentence leaves out upcoming games when they are not shared", async () => {
    db.read = { data: { ...HIDDEN, show_games_played: false }, error: null };
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = { data: { ...TO_MEMBERS, show_games_played: false }, error: null };
    fireEvent.click(show);
    expect(
      await screen.findByText("Signed-in members can now see your name and profile."),
    ).toBeTruthy();
  });

  it("does not go on saying the profile is visible if the database kept it hidden", async () => {
    renderNotice("post", "Dana");
    // The read after the save still answers Only me (db.read is unchanged).
    fireEvent.click(await screen.findByRole("button", { name: SHOW }));
    await waitFor(() => expect(db.upserts).toHaveLength(1));
    await waitFor(() => expect(db.reads).toBe(2));
    await settle();
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    expect(screen.getByRole("group").textContent).toContain(POST_LINE);
  });

  it("a save that fails says so beside the buttons, keeps them, and remembers nothing", async () => {
    db.upsertError = { message: "permission denied", code: "42501" };
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: SHOW }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't change your profile visibility. Try again.");
    expect(alert.textContent).not.toContain("permission denied");
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
    expect(screen.getByRole("button", { name: STAY })).toBeTruthy();
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
  });

  it("a second try after a failed save can succeed, and the error goes", async () => {
    db.upsertError = { message: "permission denied", code: "42501" };
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: SHOW }));
    await screen.findByRole("alert");
    db.upsertError = null;
    db.read = { data: TO_MEMBERS, error: null };
    await waitFor(() =>
      expect(screen.getByRole("button", { name: SHOW }).getAttribute("aria-disabled")).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: SHOW }));
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // The settings hook shows a change at once, before it is stored. The notice must not: until the save has
  // answered, others still read "Player", so the choice stays and nothing says the name is shown.
  describe("while Show is being saved", () => {
    it("keeps the choice where it is, says it is saving, and says nothing about the name being shown", async () => {
      const release = holdSaves();
      renderNotice("post", "Dana");
      const show = await screen.findByRole("button", { name: SHOW });
      show.focus();
      db.read = { data: TO_MEMBERS, error: null };
      fireEvent.click(show);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      // The box, with its own words, is still there.
      expect(screen.getByRole("group").textContent).toContain(POST_LINE);
      expect(screen.queryByText("Others see this post as \u201cDana\u201d.")).toBeNull();
      expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
      // The pressed button is the same node, still holds the keyboard, and says what is happening.
      expect(show.isConnected).toBe(true);
      expect(show.textContent).toBe("Saving\u2026");
      expect(document.activeElement).toBe(show);
      expect(show.getAttribute("aria-disabled")).toBe("true");
      expect((show as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByRole("button", { name: STAY }).getAttribute("aria-disabled")).toBe("true");
      release();
      expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
      expect(screen.queryByRole("group")).toBeNull();
    });

    it("a second press while it is saving sends nothing more, and Stay hidden does nothing", async () => {
      const release = holdSaves();
      renderNotice("post", "Dana");
      const show = await screen.findByRole("button", { name: SHOW });
      db.read = { data: TO_MEMBERS, error: null };
      fireEvent.click(show);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      fireEvent.click(show);
      fireEvent.click(screen.getByRole("button", { name: STAY }));
      await settle();
      expect(db.upserts).toHaveLength(1);
      expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
      expect(screen.getByRole("group")).toBeTruthy();
      release();
      expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    });

    it.each(["message", "posted", "posts"] as const)(
      "the same where the notice is in a chat or on posts that are up (%s): it neither vanishes nor names the member",
      async (context) => {
        const release = holdSaves();
        renderNotice(context, "Dana");
        // On what is already up the choice opens from Change.
        if (context !== "message") {
          fireEvent.click(await screen.findByRole("button", { name: "Change" }));
        }
        const show = await screen.findByRole("button", { name: SHOW });
        db.read = { data: TO_MEMBERS, error: null };
        fireEvent.click(show);
        await waitFor(() => expect(db.upserts).toHaveLength(1));
        await settle();
        expect(screen.getByRole("group")).toBeTruthy();
        expect(screen.queryByText("This chat shows you as \u201cDana\u201d.")).toBeNull();
        release();
        expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
      },
    );

    it("a save that then fails leaves the box, shows the error, and the keyboard is still on the button", async () => {
      const release = holdSaves();
      db.upsertError = { message: "permission denied", code: "42501" };
      renderNotice("post", "Dana");
      const show = await screen.findByRole("button", { name: SHOW });
      show.focus();
      fireEvent.click(show);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      expect(screen.getByRole("group").textContent).toContain(POST_LINE);
      release();
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe("Couldn't change your profile visibility. Try again.");
      // The same button, never taken away: a keyboard or screen-reader user is where they were.
      expect(show.isConnected).toBe(true);
      expect(document.activeElement).toBe(show);
      expect(screen.getByRole("group").contains(document.activeElement)).toBe(true);
      await waitFor(() => expect(show.textContent).toBe(SHOW));
      await waitFor(() => expect(show.getAttribute("aria-disabled")).toBeNull());
      expect(screen.queryByText("Others see this post as \u201cDana\u201d.")).toBeNull();
    });

    // No connection: the save waits, for as long as there is none. Nothing is stored, so nothing may say otherwise.
    it("with no connection the save waits, and the notice goes on saying Player until it is stored", async () => {
      renderNotice("post", "Dana");
      const show = await screen.findByRole("button", { name: SHOW });
      onlineManager.setOnline(false);
      db.read = { data: TO_MEMBERS, error: null };
      fireEvent.click(show);
      await settle();
      await settle();
      expect(db.upserts).toEqual([]);
      expect(screen.getByRole("group").textContent).toContain(POST_LINE);
      expect(show.textContent).toBe("Saving\u2026");
      expect(screen.queryByText("Others see this post as \u201cDana\u201d.")).toBeNull();
      expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
      expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
      onlineManager.setOnline(true);
      expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
      expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
      expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
    });

    it("the line beside the posting button and the host line follow what is stored, not what was sent", async () => {
      const release = holdSaves();
      renderWith(
        <>
          <SeenAsNotice context="post" name="Dana" />
          <SeenAsPointer onChoose={() => {}} />
          <HostSeesNameNotice />
        </>,
      );
      const show = await screen.findByRole("button", { name: SHOW });
      const hostLine = /The host will see your name on this request/;
      expect(screen.getByText(hostLine)).toBeTruthy();
      db.read = { data: TO_MEMBERS, error: null };
      fireEvent.click(show);
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      await settle();
      // Still hidden as far as anyone else can tell: both lines stay.
      expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(1);
      expect(screen.getByText(hostLine)).toBeTruthy();
      release();
      expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
      await waitFor(() => expect(screen.queryByText(hostLine)).toBeNull());
      expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    });

    it("a notice that first appears while a save is out says nothing until the save has answered", async () => {
      const release = holdSaves();
      db.upsertError = { message: "permission denied", code: "42501" };
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const hostLine = /The host will see your name on this request/;
      const view = render(
        <QueryClientProvider client={qc}>
          <SeenAsNotice context="post" name="Dana" />
        </QueryClientProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: SHOW }));
      await waitFor(() => expect(db.upserts).toHaveLength(1));
      view.rerender(
        <QueryClientProvider client={qc}>
          <SeenAsNotice context="post" name="Dana" />
          <HostSeesNameNotice />
        </QueryClientProvider>,
      );
      await settle();
      // What was sent is "signed-in members"; what is stored is not known to this new line yet.
      expect(screen.queryByText(hostLine)).toBeNull();
      release();
      // Refused: the profile is still hidden, and now the line says so.
      expect(await screen.findByText(hostLine)).toBeTruthy();
    });
  });

  it("Stay hidden saves nothing to the database, is remembered, and leaves one line with Change", async () => {
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: STAY }));
    expect(await screen.findByText(POST_LINE)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.queryByRole("button", { name: SHOW })).toBeNull();
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
    expect(db.upserts).toEqual([]);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
  });

  it("after Stay hidden, focus moves to the line that replaced the choice", async () => {
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: STAY }));
    const line = await screen.findByText(POST_LINE);
    await waitFor(() => expect(document.activeElement).toBe(line.parentElement));
  });

  it("Change opens the choice again, and Stay hidden closes it again", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    renderNotice("post", "Dana");
    const change = await screen.findByRole("button", { name: "Change" });
    expect(change.className).toContain("min-h-11");
    expect(screen.queryByRole("group")).toBeNull();
    fireEvent.click(change);
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group")));
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(db.upserts).toEqual([]);
  });

  it("the answer is kept per account: another member on this browser is still asked", async () => {
    window.localStorage.setItem(STAY_KEY("someone-else"), "1");
    renderNotice("post", "Dana");
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
  });

  // Show is the member's new answer to "who should see me": signed-in members. "Stay hidden" is forgotten, and the
  // answer is written down as their pick, in place of an Everyone picked earlier, so the Me row's button goes back
  // to signed-in members after a later Hide.
  it("Show after an earlier Stay hidden forgets that answer, and is written down as the member's pick", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    window.localStorage.setItem(REMEMBERED_KEY("u1"), "public");
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(await screen.findByRole("button", { name: SHOW }));
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
  });

  it("Show with nothing written down before writes signed-in members down", async () => {
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
  });

  // Show is a pick of signed-in members. An Everyone picked earlier is taken back at the tap, as on the Privacy
  // page: the save may be stored without an answer, and Show on Me must not then go back to Everyone.
  it.each([
    ["the database refused", { message: "permission denied", code: "42501" }],
    ["got no answer", { message: "Failed to fetch" }],
  ])(
    "a Show that %s keeps the stay-hidden answer, and takes back an older pick of Everyone",
    async (_how, error) => {
      window.localStorage.setItem(STAY_KEY("u1"), "1");
      window.localStorage.setItem(REMEMBERED_KEY("u1"), "public");
      db.upsertError = error;
      renderNotice("post", "Dana");
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      fireEvent.click(await screen.findByRole("button", { name: SHOW }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
      expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
    },
  );

  it("a Show that got no answer, and the notice gone before the settings are read again: no pick of Everyone is left behind", async () => {
    window.localStorage.setItem(REMEMBERED_KEY("u1"), "public");
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    db.upsertError = { message: "Failed to fetch" };
    // The Show was stored all the same; the read that would say so has not answered when the member leaves.
    db.read = { data: TO_MEMBERS, error: null };
    let answerRead = () => {};
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    fireEvent.click(show);
    await screen.findByRole("alert");
    cleanup();
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
    answerRead();
  });
});

/**
 * A Show that got no answer may have been stored. Until the settings have been read again the notice does not
 * know, and it goes on offering both answers. "Stay hidden", tapped then, used to save nothing, like any other
 * time: if the Show had been stored, the member's last answer was to stay hidden while signed-in members could read
 * their name, and the notice said "Player", then nothing. In that window it now also saves "Only me".
 */
describe("SeenAsNotice: Stay hidden while what is stored is in doubt", () => {
  const NO_ANSWER = { message: "Failed to fetch" };
  const REFUSED = { message: "permission denied", code: "42501" };
  const READ_FAILS = { data: null, error: { message: "Bad Gateway" } };
  const CANNOT_TELL = "Couldn't check who can see your profile.";
  const NOT_CHANGED = "Couldn't change your profile visibility. Try again.";
  const NOT_SURE_HIDDEN = "Couldn't make sure your profile is still hidden. Try again.";
  const ONLY_ME = { user_id: "u1", profile_visibility: "private" };
  const NAMED_LINE = "Others see this post as \u201cDana\u201d.";

  /** Whether the settings shown are in doubt, as the privacy hook tells it. */
  function InDoubt() {
    return <output data-testid="in-doubt">{String(useMyPrivacy().unconfirmed)}</output>;
  }
  const inDoubt = () => screen.getByTestId("in-doubt").textContent;

  /**
   * Show is pressed and its save ends as `error` says; the read after it is on its way and has not answered. It
   * answers with `stored` once the function returned is called. Reads and saves after this answer at once.
   */
  const showThenWait = async (stored: Answer, error: unknown = NO_ANSWER) => {
    const show = await screen.findByRole("button", { name: SHOW });
    db.upsertError = error;
    db.read = stored;
    let answerRead = () => {};
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    fireEvent.click(show);
    expect((await screen.findByRole("alert")).textContent).toBe(NOT_CHANGED);
    await waitFor(() => expect(db.reads).toBe(2));
    db.hold = null;
    db.upsertError = null;
    return () => act(async () => answerRead());
  };

  it("it also saves Only me, so the profile is hidden whatever became of the Show", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <InDoubt />
      </>,
    );
    // The Show was in fact stored: the read on its way would say "signed-in members".
    const answerRead = await showThenWait({ data: TO_MEMBERS, error: null });
    expect(inDoubt()).toBe("true");
    // What is stored once Only me has been saved.
    db.read = { data: HIDDEN, error: null };
    const stayButton = screen.getByRole("button", { name: STAY });
    stayButton.focus();
    fireEvent.click(stayButton);
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    expect(db.upserts[1]).toEqual(ONLY_ME);
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    const line = screen.getByText(POST_LINE);
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
    // The button went with the choice: the keyboard is on the line that replaced it.
    await waitFor(() => expect(document.activeElement).toBe(line.parentElement));
    // The read that was out when they answered no longer counts: it was from before the save.
    await answerRead();
    await waitFor(() => expect(inDoubt()).toBe("false"));
    await settle();
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    expect(screen.queryByText(NAMED_LINE)).toBeNull();
    expect(screen.getByText(POST_LINE)).toBeTruthy();
    expect(db.upserts).toHaveLength(2);
    // The member's last answer in this browser is to stay hidden; no pick of who to be shown to is on record.
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
  });

  it("while that save is out, the pressed button says so and keeps the keyboard; nothing is noted down yet", async () => {
    renderNotice("post", "Dana");
    const answerRead = await showThenWait({ data: HIDDEN, error: null });
    const release = holdSaves();
    const stayButton = screen.getByRole("button", { name: STAY });
    const show = screen.getByRole("button", { name: SHOW });
    stayButton.focus();
    fireEvent.click(stayButton);
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    await settle();
    expect(stayButton.isConnected).toBe(true);
    expect(stayButton.textContent).toBe("Saving\u2026");
    expect(document.activeElement).toBe(stayButton);
    expect(stayButton.getAttribute("aria-disabled")).toBe("true");
    expect((stayButton as HTMLButtonElement).disabled).toBe(false);
    expect(show.textContent).toBe(SHOW);
    expect(show.getAttribute("aria-disabled")).toBe("true");
    // The Show's failure has nothing more to say while this is tried.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("group").textContent).toContain(POST_LINE);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
    // Neither button sends anything more.
    fireEvent.click(stayButton);
    fireEvent.click(show);
    await settle();
    expect(db.upserts).toHaveLength(2);
    release();
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
    await answerRead();
  });

  describe.each([
    ["got no answer", NO_ANSWER],
    ["was refused", REFUSED],
  ])("and that save %s", (_how, error) => {
    /** Stay hidden is pressed with the keyboard on it; its save fails, and the read after it waits. */
    const stayFails = async (stored: Answer) => {
      const answerFirst = await showThenWait({ data: HIDDEN, error: null });
      db.upsertError = error;
      db.read = stored;
      let answerRead = () => {};
      db.hold = new Promise<void>((resolve) => {
        answerRead = resolve;
      });
      const stayButton = screen.getByRole("button", { name: STAY });
      stayButton.focus();
      fireEvent.click(stayButton);
      await waitFor(() => expect(db.upserts).toHaveLength(2));
      expect((await screen.findByRole("alert")).textContent).toBe(NOT_SURE_HIDDEN);
      await waitFor(() => expect(db.reads).toBe(3));
      db.hold = null;
      db.upsertError = null;
      // The first read was given up when the save began.
      await answerFirst();
      return { stayButton, answerRead: () => act(async () => answerRead()) };
    };

    it("the choice stays and says so; nothing is noted down, and the keyboard is still on the button", async () => {
      renderNotice("post", "Dana");
      const { stayButton, answerRead } = await stayFails({ data: HIDDEN, error: null });
      expect(db.upserts[1]).toEqual(ONLY_ME);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByRole("group").textContent).toContain(POST_LINE);
      expect(screen.getByRole("button", { name: SHOW })).toBeTruthy();
      expect(stayButton.isConnected).toBe(true);
      expect(stayButton.textContent).toBe(STAY);
      await waitFor(() => expect(stayButton.getAttribute("aria-disabled")).toBeNull());
      expect(document.activeElement).toBe(stayButton);
      expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
      await answerRead();
    });

    it("then the settings say hidden: it is finished as the answer it was, with no second tap", async () => {
      renderNotice("posted", "Dana");
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      const { stayButton, answerRead } = await stayFails({ data: HIDDEN, error: null });
      await answerRead();
      expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
      const line = screen.getByText(POST_LINE);
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(stayButton.isConnected).toBe(false);
      expect(document.activeElement).toBe(line.parentElement);
      await waitFor(() => expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1"));
      // An answer given here stays in view on a post that is up, and no third save was needed.
      await settle();
      expect(screen.getByText(POST_LINE)).toBeTruthy();
      expect(db.upserts).toHaveLength(2);
      // It is an answer like any other: Change opens the choice again, with nothing left of the failure.
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
      expect(screen.getByRole("button", { name: STAY })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      // Known to be hidden now: staying hidden saves nothing more.
      fireEvent.click(screen.getByRole("button", { name: STAY }));
      expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
      await settle();
      expect(db.upserts).toHaveLength(2);
    });

    it("then the settings say the Show was stored: it says who can see the profile, never Player", async () => {
      renderNotice("posts", "Dana");
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      const { stayButton, answerRead } = await stayFails({ data: TO_MEMBERS, error: null });
      await answerRead();
      const said = await screen.findByText(MEMBERS_SEE_IT);
      expect(screen.getByRole("link", { name: "Change who can see it" })).toBeTruthy();
      expect(screen.queryByText(POSTS_LINE)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(stayButton.isConnected).toBe(false);
      expect(document.activeElement).toBe(said.parentElement);
      expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
      expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
    });

    it("then the settings cannot be read: it says it cannot tell, and the read again finishes it", async () => {
      renderNotice("post", "Dana");
      const { answerRead } = await stayFails(READ_FAILS);
      await answerRead();
      expect(await screen.findByText(CANNOT_TELL)).toBeTruthy();
      const box = screen.getByRole("group");
      expect(box.textContent).not.toContain("Player");
      expect(screen.queryByRole("button", { name: STAY })).toBeNull();
      expect(document.activeElement).toBe(box);
      db.read = { data: HIDDEN, error: null };
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
      expect(screen.getByText(POST_LINE)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      await waitFor(() => expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1"));
    });
  });

  it("the save is stored and then the settings cannot be read: the notice stays, and says it cannot tell", async () => {
    renderNotice("posts", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    const answerRead = await showThenWait({ data: HIDDEN, error: null });
    db.read = READ_FAILS;
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    expect(await screen.findByText(CANNOT_TELL)).toBeTruthy();
    expect(db.upserts[1]).toEqual(ONLY_ME);
    expect(screen.getByRole("group").textContent).not.toContain("Player");
    // The save answered: the member's answer is on record whatever the read says.
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
    db.read = { data: HIDDEN, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(POSTS_LINE)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
    expect(db.upserts).toHaveLength(2);
    await answerRead();
  });

  // Whichever notice the Show came from: the doubt is the account's, not one notice's.
  it("another notice on the page saves it too", async () => {
    renderWith(
      <>
        <div data-testid="sheet">
          <SeenAsNotice context="post" name="Dana" />
        </div>
        <div data-testid="card">
          <SeenAsNotice context="posted" name={null} />
        </div>
      </>,
    );
    const answerRead = await showThenWait({ data: TO_MEMBERS, error: null });
    db.read = { data: HIDDEN, error: null };
    const card = within(screen.getByTestId("card"));
    fireEvent.click(card.getByRole("button", { name: "Change" }));
    fireEvent.click(await card.findByRole("button", { name: STAY }));
    await waitFor(() => expect(db.upserts).toHaveLength(2));
    expect(db.upserts[1]).toEqual(ONLY_ME);
    await waitFor(() => expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1"));
    await answerRead();
    await settle();
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    expect(screen.queryByText(NAMED_LINE)).toBeNull();
  });

  it("a Show the database refused changed nothing: Stay hidden saves nothing, even before the settings are read again", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <InDoubt />
      </>,
    );
    const answerRead = await showThenWait({ data: HIDDEN, error: null }, REFUSED);
    expect(inDoubt()).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    await settle();
    expect(db.upserts).toHaveLength(1);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
    await answerRead();
  });

  it("once the settings have been read again and say hidden, Stay hidden saves nothing", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <InDoubt />
      </>,
    );
    const answerRead = await showThenWait({ data: HIDDEN, error: null });
    expect(inDoubt()).toBe("true");
    await answerRead();
    await waitFor(() => expect(inDoubt()).toBe("false"));
    // The Show did not go through, and the choice says so.
    expect(screen.getByRole("alert").textContent).toBe(NOT_CHANGED);
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    await settle();
    expect(db.upserts).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/**
 * A save that gets no answer at all (a dropped request, a gateway's own error page) may or may not have been
 * stored. The settings are read again to find out, and that read can fail too: then nothing is known. The notice
 * used to return nothing in that state, as it does for a read that fails before the member has done anything. The
 * error line and the button the member had just pressed went with it, a few seconds after the tap.
 */
describe("SeenAsNotice: after a Show, when the settings cannot be read", () => {
  const NO_ANSWER = { message: "Failed to fetch" };
  const READ_FAILS = { data: null, error: { message: "Bad Gateway" } };
  const CANNOT_TELL = "Couldn't check who can see your profile.";
  const NOT_CHANGED = "Couldn't change your profile visibility. Try again.";

  /** Show is pressed with the keyboard on it; the save gets no answer and the read after it fails. */
  const showWithNoAnswer = async () => {
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.upsertError = NO_ANSWER;
    db.read = READ_FAILS;
    fireEvent.click(show);
    await screen.findByText(CANNOT_TELL);
    return show;
  };

  it("the notice stays: it says it cannot tell, offers the read again, and claims nothing", async () => {
    renderNotice("post", "Dana");
    const show = await showWithNoAnswer();
    expect(screen.getByRole("alert").textContent).toBe(CANNOT_TELL);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // Neither "Player" nor the name: which of them others read is exactly what is not known.
    const box = screen.getByRole("group");
    expect(box.textContent).not.toContain("Player");
    expect(box.textContent).not.toContain("Dana");
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    // The choice is not offered on settings that could not be read.
    expect(show.isConnected).toBe(false);
    expect(screen.queryByRole("button", { name: SHOW })).toBeNull();
    expect(screen.queryByRole("button", { name: STAY })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    // Nothing is written down about a change that may not have happened.
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
  });

  it("the keyboard goes from the button that went to the notice, without scrolling the page", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      renderNotice("post", "Dana");
      await showWithNoAnswer();
      const box = screen.getByRole("group");
      expect(document.activeElement).toBe(box);
      expect(focus.mock.contexts.at(-1)).toBe(box);
      expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
      expect(box.getAttribute("tabindex")).toBe("-1");
      // The box is named by what it says.
      expect(document.getElementById(box.getAttribute("aria-labelledby")!)?.textContent).toBe(
        CANNOT_TELL,
      );
    } finally {
      focus.mockRestore();
    }
  });

  it("a member who has moved on meanwhile is left where they are", async () => {
    let answerRead = () => {};
    renderWith(
      <>
        <SeenAsNotice context="message" name="Dana" />
        <input aria-label="Message" />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.upsertError = NO_ANSWER;
    db.read = READ_FAILS;
    // The read after the save is slow to fail.
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    fireEvent.click(show);
    expect((await screen.findByRole("alert")).textContent).toBe(NOT_CHANGED);
    // They start typing their message.
    const message = screen.getByRole("textbox", { name: "Message" });
    message.focus();
    answerRead();
    await screen.findByText(CANNOT_TELL);
    expect(document.activeElement).toBe(message);
  });

  it("a member who put the keyboard down (a click on the page) is not handed it back", async () => {
    let answerRead = () => {};
    renderNotice("post", "Dana");
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.upsertError = NO_ANSWER;
    db.read = READ_FAILS;
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    fireEvent.click(show);
    await screen.findByRole("alert");
    show.blur();
    expect(document.activeElement).toBe(document.body);
    answerRead();
    await screen.findByText(CANNOT_TELL);
    expect(document.activeElement).toBe(document.body);
  });

  // The keyboard can leave the notice with no event that reaches it. What the notice had noted about it must not
  // bring the keyboard back later, when it is nowhere for another reason. (A click in Safari does not move the
  // keyboard to the button, so "Try again" here is pressed with the keyboard still elsewhere.)
  it("a keyboard that left unnoticed is not brought back later", async () => {
    let answerRead = () => {};
    renderWith(
      <>
        <SeenAsNotice context="message" name="Dana" />
        <input aria-label="Message" />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.upsertError = NO_ANSWER;
    db.read = READ_FAILS;
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    fireEvent.click(show);
    await screen.findByRole("alert");
    // The keyboard goes to the message field, and the notice is told nothing.
    const unheard = (e: Event) => e.stopPropagation();
    const message = screen.getByRole("textbox", { name: "Message" });
    for (const type of ["focusout", "blur", "focusin", "focus"]) {
      window.addEventListener(type, unheard, true);
    }
    try {
      message.focus();
    } finally {
      for (const type of ["focusout", "blur", "focusin", "focus"]) {
        window.removeEventListener(type, unheard, true);
      }
    }
    answerRead();
    await screen.findByText(CANNOT_TELL);
    expect(document.activeElement).toBe(message);
    // Later the keyboard is nowhere, and the notice draws again.
    message.blur();
    expect(document.activeElement).toBe(document.body);
    db.hold = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(db.reads).toBe(3));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  // In the "I'm available" sheet the notice sits inside a frame that watches for exactly this: something taken
  // off the page with the keyboard left nowhere, which it then takes itself. The notice has to be first.
  it("the keyboard is on the notice before anything else that watches the page can take it", async () => {
    const { container } = renderWith(
      <div tabIndex={-1} data-testid="frame">
        <SeenAsNotice context="post" name="Dana" />
      </div>,
    );
    const frame = container.querySelector<HTMLElement>("[data-testid=frame]")!;
    const seen: (Element | null)[] = [];
    const watcher = new MutationObserver((changes) => {
      if (!changes.some((c) => c.removedNodes.length > 0)) return;
      seen.push(document.activeElement);
      if (document.activeElement === document.body) frame.focus();
    });
    watcher.observe(frame, { childList: true, subtree: true });
    try {
      await showWithNoAnswer();
      await settle();
      const box = screen.getByRole("group");
      expect(document.activeElement).toBe(box);
      // Whenever the watcher looked after something was removed, the keyboard was not nowhere.
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).not.toContain(document.body);
    } finally {
      watcher.disconnect();
    }
  });

  it("Try again, and the profile is still hidden: the choice is back, saying the change did not go through", async () => {
    renderNotice("post", "Dana");
    await showWithNoAnswer();
    db.read = { data: HIDDEN, error: null };
    db.upsertError = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
    expect(screen.getByRole("button", { name: STAY })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(NOT_CHANGED);
    expect(screen.getByRole("group").textContent).toContain(POST_LINE);
    expect(screen.queryByText(CANNOT_TELL)).toBeNull();
    // "Try again" went; the keyboard is still on the notice.
    expect(document.activeElement).toBe(screen.getByRole("group"));
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
  });

  it("Try again, and the Show was stored after all: it says who can see the profile, and counts as the member's pick", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    renderNotice("post", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    await showWithNoAnswer();
    db.read = { data: TO_MEMBERS, error: null };
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    fireEvent.click(again);
    const said = await screen.findByText(MEMBERS_SEE_IT);
    expect(screen.getByRole("link", { name: "Change who can see it" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(db.upserts).toHaveLength(1);
    // Their own tap, and now known to be stored.
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
    // What replaced "Try again" has the keyboard: the sentence's own box, not the page.
    expect(again.isConnected).toBe(false);
    expect(document.activeElement).toBe(said.parentElement);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("Try again shows that it is checking, and a second press reads nothing more", async () => {
    let answerRead = () => {};
    renderNotice("post", "Dana");
    await showWithNoAnswer();
    const readsBefore = db.reads;
    db.hold = new Promise<void>((resolve) => {
      answerRead = resolve;
    });
    db.read = { data: HIDDEN, error: null };
    const again = screen.getByRole("button", { name: "Try again" });
    const alert = screen.getByRole("alert");
    fireEvent.click(again);
    await waitFor(() => expect(again.textContent).toBe("Checking\u2026"));
    expect(again.getAttribute("aria-disabled")).toBe("true");
    expect((again as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(again);
    await settle();
    expect(db.reads).toBe(readsBefore + 1);
    // Nothing has failed again yet: the alert is not said a second time for the checking alone.
    expect(screen.getByRole("alert")).toBe(alert);
    answerRead();
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
  });

  it("a read that fails again leaves the box, ready for another try", async () => {
    renderNotice("post", "Dana");
    await showWithNoAnswer();
    const again = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(again);
    await waitFor(() => expect(db.reads).toBe(3));
    await waitFor(() => expect(again.getAttribute("aria-disabled")).toBeNull());
    expect(again.textContent).toBe("Try again");
    expect(screen.getByRole("alert").textContent).toBe(CANNOT_TELL);
  });

  // The words are the same each time, and a screen reader says nothing about an alert that did not change: only
  // the button's label went to "Checking…" and back. Each failure draws the alert anew, which is said.
  it("a read that fails again is said again, each time, and the keyboard stays on Try again", async () => {
    renderNotice("post", "Dana");
    await showWithNoAnswer();
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    let before = screen.getByRole("alert");
    for (const reads of [3, 4]) {
      fireEvent.click(again);
      await waitFor(() => expect(db.reads).toBe(reads));
      await waitFor(() => expect(again.getAttribute("aria-disabled")).toBeNull());
      const after = screen.getByRole("alert");
      expect(after).not.toBe(before);
      expect(before.isConnected).toBe(false);
      expect(after.textContent).toBe(CANNOT_TELL);
      // Still what the box is named by, and still one alert.
      expect(screen.getByRole("group").getAttribute("aria-labelledby")).toBe(after.id);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(again.isConnected).toBe(true);
      expect(document.activeElement).toBe(again);
      before = after;
    }
  });

  it("a Show that was stored, then a read that fails: the same box, and the read again says who sees the profile", async () => {
    renderNotice("posted", "Dana");
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = READ_FAILS;
    fireEvent.click(show);
    expect((await screen.findByRole("alert")).textContent).toBe(CANNOT_TELL);
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    // The save answered, so the pick is on record whatever the read says.
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["post", "message", "posts", "posted"] as const)(
    "a Show that got no answer but was stored, with a read that answers (%s): it says so at once, with the keyboard on it",
    async (context) => {
      renderNotice(context, "Dana");
      if (context === "posts" || context === "posted") {
        fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      }
      const show = await screen.findByRole("button", { name: SHOW });
      show.focus();
      db.upsertError = NO_ANSWER;
      db.read = { data: TO_MEMBERS, error: null };
      fireEvent.click(show);
      const said = await screen.findByText(MEMBERS_SEE_IT);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText(CANNOT_TELL)).toBeNull();
      expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBe("members");
      // The button that was pressed went with the choice: the keyboard is on what replaced it, not on the page.
      expect(show.isConnected).toBe(false);
      expect(document.activeElement).toBe(said.parentElement);
      expect(document.activeElement).not.toBe(document.body);
    },
  );

  /** Something else on the page that reads the settings again, as the app does when the connection is back. */
  function ReadAgainElsewhere() {
    const { refetch } = useMyPrivacy();
    return (
      <button type="button" onClick={() => void refetch()}>
        Read again elsewhere
      </button>
    );
  }

  it("the settings come back by themselves while the keyboard is on Try again: it goes to the notice", async () => {
    renderWith(
      <>
        <SeenAsNotice context="message" name="Dana" />
        <input aria-label="Message" />
        <ReadAgainElsewhere />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    db.upsertError = NO_ANSWER;
    db.read = READ_FAILS;
    // Pressed with the keyboard in the message field, so the notice has no note of it yet.
    screen.getByRole("textbox", { name: "Message" }).focus();
    fireEvent.click(show);
    await screen.findByText(CANNOT_TELL);
    // The member tabs to "Try again"; nothing is drawn anew for that.
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    db.read = { data: HIDDEN, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Read again elsewhere" }));
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
    expect(again.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("group"));
  });

  it("stored as Everyone from somewhere else meanwhile: nothing is written down, and no failure waits for later", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <ReadAgainElsewhere />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    db.upsertError = NO_ANSWER;
    db.read = { data: { ...HIDDEN, profile_visibility: "public" }, error: null };
    fireEvent.click(show);
    // Not hidden any more: the quiet line of a visible member, and no word of this notice having shown anything.
    expect(await screen.findByText("Others see this post as \u201cDana\u201d.")).toBeTruthy();
    expect(screen.queryByText(MEMBERS_SEE_IT)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_KEY("u1"))).toBeNull();
    // Hidden again later, from the row on Me say: the choice comes back clean.
    db.read = { data: HIDDEN, error: null };
    fireEvent.click(screen.getByRole("button", { name: "Read again elsewhere" }));
    expect(await screen.findByRole("button", { name: SHOW })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a member who has not used the notice still sees nothing when the read fails", async () => {
    db.read = READ_FAILS;
    const { container } = renderNotice("post", "Dana");
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it("the box takes the caller's spacing, like every other form of the notice", async () => {
    renderWith(<SeenAsNotice context="post" name="Dana" className="mt-4" />);
    await showWithNoAnswer();
    expect(screen.getByRole("group").className).toContain("mt-4");
  });
});

describe("SeenAsNotice: a member who is not hidden", () => {
  it("about to post: one quiet line with the name others will read, and no button", async () => {
    db.read = { data: TO_MEMBERS, error: null };
    renderNotice("post", "Dana Lee");
    expect(await screen.findByText("Others see this post as \u201cDana Lee\u201d.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/Player/)).toBeNull();
  });

  it("about to send a first message: the same, for the chat", async () => {
    db.read = { data: { ...HIDDEN, profile_visibility: "public" }, error: null };
    renderNotice("message", "Dana Lee");
    expect(await screen.findByText("This chat shows you as \u201cDana Lee\u201d.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("nothing when the name is not known: it never guesses what others read", async () => {
    db.read = { data: TO_MEMBERS, error: null };
    const { container } = renderNotice("post", null);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it.each(["posted", "posts"] as const)("nothing on what is already up (%s)", async (context) => {
    db.read = { data: TO_MEMBERS, error: null };
    const { container } = renderNotice(context, "Dana");
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });
});

describe("SeenAsNotice: a hidden member's posts that are already up", () => {
  it("one post: says it reads Player, with Change, and no choice box until asked", async () => {
    renderNotice("posted", null);
    expect(await screen.findByText(POST_LINE)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const group = await screen.findByRole("group", {
      name: `Your profile is hidden. ${POST_LINE}`,
    });
    expect(group.textContent).toContain("signed-in members see your name and can open");
  });

  it("the list of posts speaks of all of them", async () => {
    renderNotice("posts", null);
    expect(await screen.findByText(POSTS_LINE)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(
      await screen.findByRole("group", { name: `Your profile is hidden. ${POSTS_LINE}` }),
    ).toBeTruthy();
  });

  it.each(["posted", "posts"] as const)(
    "a member who chose to stay hidden is not told again on %s",
    async (context) => {
      window.localStorage.setItem(STAY_KEY("u1"), "1");
      const { container } = renderNotice(context, null);
      await waitFor(() => expect(db.reads).toBe(1));
      await settle();
      expect(container.textContent).toBe("");
    },
  );

  it("Stay hidden chosen here stays in view, so the tap is seen to have landed", async () => {
    renderNotice("posted", null);
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    fireEvent.click(await screen.findByRole("button", { name: STAY }));
    expect(await screen.findByText(POST_LINE)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBe("1");
  });

  it("Show from a post that is up says who can see the profile now", async () => {
    renderNotice("posted", null);
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    const show = await screen.findByRole("button", { name: SHOW });
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(db.upserts).toEqual([{ user_id: "u1", profile_visibility: "members" }]);
  });

  it("every notice on screen follows one answer: Stay hidden where they post quiets the posted card", async () => {
    renderWith(
      <>
        <div data-testid="sheet">
          <SeenAsNotice context="post" name="Dana" />
        </div>
        <div data-testid="card">
          <SeenAsNotice context="posted" name={null} />
        </div>
      </>,
    );
    await screen.findByRole("button", { name: STAY });
    expect(screen.getByTestId("card").textContent).toContain(POST_LINE);
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    await waitFor(() => expect(screen.getByTestId("card").textContent).toBe(""));
    expect(screen.getByTestId("sheet").textContent).toContain(POST_LINE);
  });
});

describe("SeenAsNotice: a hidden member about to send a first message", () => {
  it("says the chat reads Player but message alerts carry the name, and offers the two answers", async () => {
    renderNotice("message");
    const group = await screen.findByRole("group", {
      name: `Your profile is hidden. ${CHAT_LINE}`,
    });
    expect(group.textContent).toContain("signed-in members see \u201cDana Lee\u201d and");
    expect(screen.getByRole("button", { name: SHOW })).toBeTruthy();
    expect(screen.getByRole("button", { name: STAY })).toBeTruthy();
  });

  it("a member who chose to stay hidden is still told in passing, with Change", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    renderNotice("message");
    expect(await screen.findByText(CHAT_LINE)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
  });

  it("takes the caller's spacing on every form it has", async () => {
    const { container } = renderWith(<SeenAsNotice context="message" className="mt-4" />);
    await screen.findByRole("group");
    expect((container.firstElementChild as HTMLElement).className).toContain("mt-4");
    fireEvent.click(screen.getByRole("button", { name: STAY }));
    await screen.findByRole("button", { name: "Change" });
    expect((container.firstElementChild as HTMLElement).className).toContain("mt-4");
  });
});

describe("SeenAsPointer: the line beside a posting button that stays in reach", () => {
  it("tells a hidden member who has not answered, and Change asks for the notice", async () => {
    const onChoose = vi.fn();
    renderWith(<SeenAsPointer onChoose={onChoose} className="mb-1" />);
    const change = await screen.findByRole("button", { name: "Change" });
    expect(screen.getByText(POST_LINE)).toBeTruthy();
    expect(change.className).toContain("min-h-11");
    expect(change.getAttribute("type")).toBe("button");
    expect(change.parentElement!.className).toContain("mb-1");
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(change);
    expect(onChoose).toHaveBeenCalledTimes(1);
    // It leads to the choice; it saves nothing itself.
    expect(db.upserts).toEqual([]);
    expect(window.localStorage.getItem(STAY_KEY("u1"))).toBeNull();
  });

  it("is gone once the member chose to stay hidden: the notice alone says it then", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    const { container } = renderWith(<SeenAsPointer onChoose={() => {}} />);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it("says nothing to a member whose profile is shown", async () => {
    db.read = { data: TO_MEMBERS, error: null };
    const { container } = renderWith(<SeenAsPointer onChoose={() => {}} />);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it("says nothing before the stored setting is known, or when it could not be read", async () => {
    let release = () => {};
    db.hold = new Promise<void>((r) => (release = r));
    const { container } = renderWith(<SeenAsPointer onChoose={() => {}} />);
    await settle();
    expect(container.textContent).toBe("");
    release();
    expect(await screen.findByRole("button", { name: "Change" })).toBeTruthy();
    cleanup();

    db.hold = null;
    db.read = { data: null, error: { message: "boom", code: "500" } };
    const failed = renderWith(<SeenAsPointer onChoose={() => {}} />);
    await settle();
    await settle();
    expect(failed.container.textContent).toBe("");
  });

  it.each([
    ["a younger member", { cohort: "teen_16_17", managed: false, signedIn: true }],
    ["an unknown age group", { cohort: undefined, managed: false, signedIn: true }],
    ["a managed account", { cohort: "adult", managed: true, signedIn: true }],
    ["a visitor", { cohort: "adult", managed: false, signedIn: false }],
  ])("says nothing to %s", async (_who, who) => {
    db.cohort = who.cohort;
    db.user = who.signedIn
      ? { id: "u1", app_metadata: who.managed ? { managed: true } : {} }
      : null;
    const { container } = renderWith(<SeenAsPointer onChoose={() => {}} />);
    await settle();
    expect(container.textContent).toBe("");
    expect(db.reads).toBe(0);
  });

  it("follows the answer given in the notice: Stay hidden takes the line away at once", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <SeenAsPointer onChoose={() => {}} />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: STAY }));
    // One line with Change is left, and it is the notice's own.
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(1));
    expect(screen.getAllByText(POST_LINE)).toHaveLength(1);
  });

  it("follows the answer given in the notice: after Show nothing says Player any more", async () => {
    renderWith(
      <>
        <SeenAsNotice context="post" name="Dana" />
        <SeenAsPointer onChoose={() => {}} />
      </>,
    );
    const show = await screen.findByRole("button", { name: SHOW });
    expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(1);
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expect(screen.queryByText(POST_LINE)).toBeNull();
  });
});

describe("SeenAsNotice: called into view from beside the posting button", () => {
  const scrolled = vi.fn();
  const realScroll = Element.prototype.scrollIntoView;
  beforeEach(() => {
    scrolled.mockReset();
    Element.prototype.scrollIntoView = scrolled;
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = realScroll;
  });

  function Harness({ attention }: { attention: number }) {
    return (
      <>
        <button type="button">elsewhere</button>
        <SeenAsNotice context="post" name="Dana" attention={attention} />
      </>
    );
  }
  const tree = (attention: number) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (n: number) => (
      <QueryClientProvider client={qc}>
        <Harness attention={n} />
      </QueryClientProvider>
    );
    const view = render(wrap(attention));
    return { ...view, raise: (n: number) => view.rerender(wrap(n)) };
  };

  it("is left alone when it first appears: the keyboard stays where it was and nothing scrolls", async () => {
    const view = tree(0);
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    elsewhere.focus();
    await screen.findByRole("group");
    expect(document.activeElement).toBe(elsewhere);
    expect(scrolled).not.toHaveBeenCalled();
    view.unmount();
  });

  // A second opening of the sheet: the setting is already held, so the box is there in the first render.
  it("is left alone when it appears with the setting already known", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const once = () =>
      render(
        <QueryClientProvider client={qc}>
          <Harness attention={0} />
        </QueryClientProvider>,
      );
    const first = once();
    await screen.findByRole("group");
    first.unmount();
    scrolled.mockReset();

    once();
    const box = screen.getByRole("group");
    expect(document.activeElement).not.toBe(box);
    await settle();
    expect(document.activeElement).not.toBe(box);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("comes into view and takes the keyboard each time it is asked for", async () => {
    const view = tree(0);
    const box = await screen.findByRole("group");
    view.raise(1);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest", behavior: "smooth" });
    screen.getByRole("button", { name: "elsewhere" }).focus();
    view.raise(2);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it("does not glide for a member who asked for less motion", async () => {
    const realMatch = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const view = tree(0);
      await screen.findByRole("group");
      view.raise(1);
      await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest", behavior: "auto" });
    } finally {
      window.matchMedia = realMatch;
    }
  });

  it("asked for while nothing is shown (the setting is not read yet): nothing happens, and nothing breaks", async () => {
    let release = () => {};
    db.hold = new Promise<void>((r) => (release = r));
    const view = tree(0);
    view.raise(1);
    await settle();
    expect(scrolled).not.toHaveBeenCalled();
    release();
    await screen.findByRole("group");
  });
});

describe("HostSeesNameNotice", () => {
  const NOTE =
    "Your profile is hidden. The host will see your name on this request, even if you stay hidden.";

  it("tells a hidden adult that the host will see their name on the request", async () => {
    renderWith(<HostSeesNameNotice className="mb-2" />);
    const note = await screen.findByRole("note");
    expect(note.textContent).toBe(NOTE);
    expect(note.className).toContain("mb-2");
    // Said, not asked: asking a host for a spot offers no choice here.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says nothing to a member whose profile is shown", async () => {
    db.read = { data: TO_MEMBERS, error: null };
    const { container } = renderWith(<HostSeesNameNotice />);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it("says nothing before the stored setting is known, or when it could not be read", async () => {
    db.read = { data: null, error: { message: "boom", code: "500" } };
    const { container } = renderWith(<HostSeesNameNotice />);
    await waitFor(() => expect(db.reads).toBe(1));
    await settle();
    expect(container.textContent).toBe("");
  });

  it.each([
    ["a younger member", { cohort: "teen_16_17", managed: false, signedIn: true }],
    ["an unknown age group", { cohort: undefined, managed: false, signedIn: true }],
    ["a managed account", { cohort: "adult", managed: true, signedIn: true }],
    ["a visitor", { cohort: "adult", managed: false, signedIn: false }],
  ])("says nothing to %s", async (_who, who) => {
    db.cohort = who.cohort;
    db.user = who.signedIn
      ? { id: "u1", app_metadata: who.managed ? { managed: true } : {} }
      : null;
    const { container } = renderWith(<HostSeesNameNotice />);
    await settle();
    expect(container.textContent).toBe("");
    expect(db.reads).toBe(0);
  });
});
