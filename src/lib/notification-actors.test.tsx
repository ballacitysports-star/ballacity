// @vitest-environment jsdom
/**
 * Who a message alert is about: the other person in the chat, so the answer depends on who is signed in. It is kept for
 * the tab's life, and forgotten with the person it was for.
 */
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PAT = "00000000-0000-4000-8000-00000000000a";
const SAM = "00000000-0000-4000-8000-00000000000b";
const CHAT = "00000000-0000-4000-8000-0000000000c1";

const db = vi.hoisted(() => ({
  me: "",
  reads: 0,
  /** While set, a read waits for it: an answer that has not come back yet. */
  hold: null as Promise<void> | null,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: db.me } } }) },
    from: () => ({
      select: () => ({
        in: async (_column: string, ids: string[]) => {
          db.reads += 1;
          if (db.hold) await db.hold;
          return {
            data: ids.flatMap((id) => [
              { conversation_id: id, user_id: PAT },
              { conversation_id: id, user_id: SAM },
            ]),
          };
        },
      }),
    }),
  },
}));
vi.mock("@/lib/user-avatars", () => ({ prefetchUserAvatars: () => undefined }));

import { useNotificationActorId } from "@/lib/notification-actors";
import { forgetLoadedData } from "@/lib/per-user-state";

const actorOf = () => renderHook(() => useNotificationActorId({ link: `/messages/${CHAT}` }));

beforeEach(() => {
  db.me = PAT;
  db.reads = 0;
  db.hold = null;
  forgetLoadedData();
});
afterEach(cleanup);

describe("the person a message alert is about", () => {
  it("is looked up once per chat, and again for the next person signed in", async () => {
    const first = actorOf();
    await waitFor(() => expect(first.result.current).toBe(SAM));
    expect(actorOf().result.current).toBe(SAM);
    expect(db.reads).toBe(1);
    cleanup();

    // The other person in the same chat signs in on this device.
    forgetLoadedData();
    db.me = SAM;
    const next = actorOf();
    expect(next.result.current).toBeNull();
    await waitFor(() => expect(next.result.current).toBe(PAT));
    expect(db.reads).toBe(2);
  });

  it("is not kept when the answer comes back only after they are gone", async () => {
    let answer!: () => void;
    db.hold = new Promise<void>((r) => (answer = r));
    actorOf();
    await waitFor(() => expect(db.reads).toBe(1));
    cleanup();
    forgetLoadedData();
    db.me = SAM;
    db.hold = null;
    answer();
    await new Promise((r) => setTimeout(r, 0));
    const next = actorOf();
    expect(next.result.current).toBeNull();
    await waitFor(() => expect(next.result.current).toBe(PAT));
  });
});
