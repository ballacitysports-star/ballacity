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
 *   - "Stay hidden" saves nothing to the database, and is remembered per account so the question is not repeated.
 * Rendered with the real privacy hook (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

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
  useMyProfile: () => (db.profileName === null ? null : { name: db.profileName }),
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
          return { error: db.upsertError };
        },
      };
      return q;
    },
  },
}));

import { DEFAULT_PRIVACY } from "@/lib/privacy";
import { HostSeesNameNotice, SeenAsNotice, type SeenAsContext } from "./SeenAsNotice";

const HIDDEN = { ...DEFAULT_PRIVACY, user_id: "u1", profile_visibility: "private" };
const TO_MEMBERS = { ...HIDDEN, profile_visibility: "members" };
const SHOW = "Show my name to signed-in members";
const STAY = "Stay hidden";
const STAY_KEY = (id: string) => `ballacity.stay-hidden.${id}`;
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
  window.localStorage.clear();
});
afterEach(cleanup);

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
      expect((screen.getByRole("button", { name: SHOW }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: SHOW }));
    expect(await screen.findByText(MEMBERS_SEE_IT)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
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
