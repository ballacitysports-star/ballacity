// @vitest-environment jsdom
/**
 * The shared photo cache when the viewer changes. visible_avatars answers for whoever asks (each person's photo privacy
 * is applied there), so nothing asked for one viewer may be shown to the next, and faces still on screen are asked for
 * again. The RPC is faked: a member sees the photo, a visitor is told it is hidden.
 */
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: string, session: { user: { id: string } } | null) => void;
const h = vi.hoisted(() => ({
  viewer: null as string | null,
  listeners: [] as unknown[],
  asked: [] as string[],
  /** While set, an answer waits for it. */
  hold: null as Promise<void> | null,
  /** While set, the stored session waits for it: the client is still starting. */
  starting: null as Promise<void> | null,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: (listener: Listener) => {
        h.listeners.push(listener);
        return { data: { subscription: { unsubscribe: () => undefined } } };
      },
      getSession: async () => {
        if (h.starting) await h.starting;
        return { data: { session: h.viewer ? { user: { id: h.viewer } } : null }, error: null };
      },
    },
    rpc: async (_name: string, { _ids }: { _ids: string[] }) => {
      const viewer = h.viewer;
      h.asked.push(`${_ids.join(",")} as ${viewer ?? "visitor"}`);
      if (h.hold) await h.hold;
      return {
        data: _ids.map((id) => ({
          id,
          display_name: "Sam",
          avatar_initials: "S",
          avatar_url: viewer ? `https://x/${id}-for-${viewer}.png` : null,
          avatar_hidden: !viewer,
        })),
        error: null,
      };
    },
  },
}));

function emit(event: string, viewer: string | null) {
  h.viewer = viewer;
  for (const listener of h.listeners as Listener[]) {
    listener(event, viewer ? { user: { id: viewer } } : null);
  }
}

/** Fresh modules, opened by `viewer`. */
async function open(viewer: string | null) {
  vi.resetModules();
  h.listeners = [];
  const store = await import("@/lib/user-avatars");
  if (viewer) emit("SIGNED_IN", viewer);
  return store;
}

beforeEach(() => {
  window.localStorage.clear();
  h.viewer = null;
  h.asked = [];
  h.hold = null;
  h.starting = null;
});
afterEach(cleanup);

describe("photos when the viewer changes", () => {
  it("a face on screen is asked for again, and shows only what the new viewer may see", async () => {
    const { useUserAvatar } = await open("member");
    const face = renderHook(() => useUserAvatar("sam"));
    await waitFor(() => expect(face.result.current.avatarUrl).toBe("https://x/sam-for-member.png"));

    emit("SIGNED_OUT", null);
    await waitFor(() =>
      expect(face.result.current).toMatchObject({ status: "ready", hidden: true }),
    );
    expect(face.result.current.avatarUrl).toBeNull();
    expect(h.asked).toEqual(["sam as member", "sam as visitor"]);
  });

  it("an answer that comes back only after that is not kept", async () => {
    const { useUserAvatar } = await open("member");
    let answer!: () => void;
    h.hold = new Promise<void>((r) => (answer = r));
    const photos: Array<string | null> = [];
    const face = renderHook(() => {
      const avatar = useUserAvatar("sam");
      photos.push(avatar.avatarUrl);
      return avatar;
    });
    await waitFor(() => expect(h.asked).toEqual(["sam as member"]));

    emit("SIGNED_OUT", null);
    h.hold = null;
    answer();
    await waitFor(() =>
      expect(face.result.current).toMatchObject({ status: "ready", hidden: true }),
    );
    expect(photos.filter(Boolean)).toEqual([]);
    expect(h.asked).toEqual(["sam as member", "sam as visitor"]);
  });

  it("a member's first sign-in event, while the page opens, does not ask again", async () => {
    const { useUserAvatar } = await open(null);
    h.viewer = "member";
    let started!: () => void;
    h.starting = new Promise<void>((r) => (started = r));
    h.hold = h.starting;
    const face = renderHook(() => useUserAvatar("sam"));
    await waitFor(() => expect(h.asked).toEqual(["sam as member"]));
    emit("SIGNED_IN", "member");
    started();
    await waitFor(() => expect(face.result.current.avatarUrl).toBe("https://x/sam-for-member.png"));
    expect(h.asked).toEqual(["sam as member"]);
  });
});
