// @vitest-environment jsdom
/**
 * The parts of "how others see you" that sit away from the notice itself: the line beside a posting button that
 * stays in reach (SeenAsPointer), the notice called into view from that line, and the line a hidden member reads
 * when asking a host for a spot (HostSeesNameNotice).
 *
 * What the notice says and saves is in SeenAsNotice.test.tsx. Rendered the same way here: the real privacy hook
 * (src/lib/privacy.ts) over a faked table.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const db = vi.hoisted(() => ({
  user: { id: "u1", app_metadata: {} } as { id: string; app_metadata: object } | null,
  cohort: "adult" as string | undefined,
  read: { data: null, error: null } as Answer,
  reads: 0,
  hold: null as Promise<void> | null,
  upserts: [] as Record<string, unknown>[],
  /** What a save answers with: null when it is stored. */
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
  useMyProfileState: () => ({
    profile: { name: "dana.lee83" },
    loaded: true,
    rowRead: true,
    ownName: "Dana Lee",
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
          return { error: db.upsertError };
        },
      };
      return q;
    },
  },
}));

import { DEFAULT_PRIVACY } from "@/lib/privacy";
import { HostSeesNameNotice, SeenAsNotice, SeenAsPointer } from "./SeenAsNotice";

const HIDDEN = { ...DEFAULT_PRIVACY, user_id: "u1", profile_visibility: "private" };
const TO_MEMBERS = { ...HIDDEN, profile_visibility: "members" };
const SHOW = "Show my name to signed-in members";
const STAY = "Stay hidden";
const STAY_KEY = (id: string) => `ballacity.stay-hidden.${id}`;
const POST_LINE = "Others see this post as \u201cPlayer\u201d.";
const MEMBERS_SEE_IT =
  "Signed-in members can now see your name and profile, including your upcoming games.";

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  db.user = { id: "u1", app_metadata: {} };
  db.cohort = "adult";
  db.read = { data: HIDDEN, error: null };
  db.reads = 0;
  db.hold = null;
  db.upserts = [];
  db.upsertError = null;
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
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

  // In a sheet the one line is the last thing above the posting button, and the choice that replaces it is taller.
  it("opened again by its own Change: the choice comes into view and takes the keyboard", async () => {
    window.localStorage.setItem(STAY_KEY("u1"), "1");
    tree(0);
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    const box = await screen.findByRole("group");
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest", behavior: "smooth" });
    // The notice itself, with both buttons in it.
    expect(scrolled.mock.contexts[0]).toBe(box);
    expect(box.contains(screen.getByRole("button", { name: SHOW }))).toBe(true);
    expect(box.contains(screen.getByRole("button", { name: STAY }))).toBe(true);
  });

  it("an answer moves the keyboard to what replaced the buttons, and scrolls nothing", async () => {
    tree(0);
    const show = await screen.findByRole("button", { name: SHOW });
    show.focus();
    db.read = { data: TO_MEMBERS, error: null };
    fireEvent.click(show);
    const said = await screen.findByText(MEMBERS_SEE_IT);
    await waitFor(() => expect(document.activeElement?.contains(said)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
    await settle();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("the same for Stay hidden: the one line takes the keyboard where it is", async () => {
    tree(0);
    const stay = await screen.findByRole("button", { name: STAY });
    stay.focus();
    fireEvent.click(stay);
    const change = await screen.findByRole("button", { name: "Change" });
    await waitFor(() => expect(document.activeElement?.contains(change)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
    await settle();
    expect(scrolled).not.toHaveBeenCalled();
  });

  // The other tap that ends with a short box replaced by the whole choice: "Try again" in "Couldn't check…".
  describe("Try again, after a Show that got no answer and a read that failed", () => {
    const CANNOT_TELL = "Couldn't check who can see your profile.";
    const READ_FAILS = { data: null, error: { message: "Bad Gateway" } };

    /** The member had stayed hidden, opened the choice again and pressed Show; then nothing could be read. */
    const cannotTell = async () => {
      window.localStorage.setItem(STAY_KEY("u1"), "1");
      tree(0);
      fireEvent.click(await screen.findByRole("button", { name: "Change" }));
      const show = await screen.findByRole("button", { name: SHOW });
      db.upsertError = { message: "Failed to fetch" };
      db.read = READ_FAILS;
      fireEvent.click(show);
      await screen.findByText(CANNOT_TELL);
      db.upsertError = null;
      scrolled.mockReset();
      return screen.getByRole("button", { name: "Try again" });
    };

    it("the profile is hidden after all: the choice is back, and comes into view", async () => {
      const again = await cannotTell();
      db.read = { data: HIDDEN, error: null };
      again.focus();
      fireEvent.click(again);
      const show = await screen.findByRole("button", { name: SHOW });
      const box = screen.getByRole("group");
      await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest", behavior: "smooth" });
      // The notice itself, with both buttons in it; and the keyboard is on it.
      expect(scrolled.mock.contexts[0]).toBe(box);
      expect(box.contains(show)).toBe(true);
      expect(box.contains(screen.getByRole("button", { name: STAY }))).toBe(true);
      expect(document.activeElement).toBe(box);
      await settle();
      expect(scrolled).toHaveBeenCalledTimes(1);
    });

    // A read that is retried can take half a minute.
    it("not for a member who has gone on to something else meanwhile: nothing scrolls, the keyboard stays", async () => {
      const again = await cannotTell();
      db.read = { data: HIDDEN, error: null };
      let answer = () => {};
      db.hold = new Promise<void>((r) => (answer = r));
      fireEvent.click(again);
      await screen.findByRole("button", { name: "Checking…" });
      const elsewhere = screen.getByRole("button", { name: "elsewhere" });
      elsewhere.focus();
      db.hold = null;
      await act(async () => answer());
      await screen.findByRole("button", { name: SHOW });
      await settle();
      expect(scrolled).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(elsewhere);
    });

    it("a read that fails again scrolls nothing", async () => {
      const again = await cannotTell();
      const before = db.reads;
      fireEvent.click(again);
      await waitFor(() => expect(db.reads).toBe(before + 1));
      await settle();
      expect(screen.getByText(CANNOT_TELL)).toBeTruthy();
      expect(scrolled).not.toHaveBeenCalled();
    });

    // One sentence in place of the box: no taller than it was, so there is nothing to bring into view.
    it("the Show was stored after all: who can see the profile is said where the box was, and nothing scrolls", async () => {
      const again = await cannotTell();
      db.read = { data: TO_MEMBERS, error: null };
      again.focus();
      fireEvent.click(again);
      const said = await screen.findByText(MEMBERS_SEE_IT);
      await waitFor(() => expect(document.activeElement).toBe(said.parentElement));
      await settle();
      expect(scrolled).not.toHaveBeenCalled();
    });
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
