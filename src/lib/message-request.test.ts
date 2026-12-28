import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  result: { data: null as unknown, error: null as unknown },
  calls: [] as unknown[][],
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      b.select = (cols: string) => {
        h.calls.push(["select", table, cols]);
        return b;
      };
      b.eq = (col: string, value: string) => {
        h.calls.push(["eq", col, value]);
        return b;
      };
      b.maybeSingle = async () => h.result;
      return b;
    },
  },
}));

import {
  composerState,
  mergeAccepted,
  readAcceptedBy,
  requestArrivedFirst,
  senderRequestNote,
  threadRequestView,
} from "./message-request";

const ME = "me-id";
const THEM = "them-id";
const from = (...senders: string[]) => senders.map((sender_id) => ({ sender_id }));

function view(over: Partial<Parameters<typeof threadRequestView>[0]> = {}) {
  return threadRequestView({ me: ME, acceptedBy: [], messages: [], ...over });
}

describe("threadRequestView — a chat nobody has written in", () => {
  it("is ready to write in for whoever opened it, with no Accept or Decline", () => {
    // The conversation row exists as soon as Message is tapped, with nobody in accepted_by. That used to read as a
    // request for the person who had just opened it.
    expect(view()).toEqual({ ready: true, isRequest: false, awaitingOther: true, opening: true });
  });

  it("is the same for the other person: whoever writes first is the sender", () => {
    // The same empty row is handed back when the other person taps Message from their side.
    const theirs = threadRequestView({ me: THEM, acceptedBy: [], messages: [] });
    expect(theirs.isRequest).toBe(false);
    expect(theirs.awaitingOther).toBe(true);
  });
});

describe("threadRequestView — the person who received a message", () => {
  it("sees a request once the other person has written", () => {
    const v = view({ acceptedBy: [THEM], messages: from(THEM) });
    expect(v.isRequest).toBe(true);
    expect(v.awaitingOther).toBe(false);
  });

  it("sees it even when accepted_by was read before that message was stored", () => {
    // The first message can arrive as a live event after an empty thread was loaded.
    expect(view({ acceptedBy: [], messages: from(THEM) }).isRequest).toBe(true);
  });

  it("still sees it when the only message was unsent: the sender wrote", () => {
    const unsent = [{ sender_id: THEM, deleted_at: "2026-12-01T10:00:00Z" }];
    expect(view({ acceptedBy: [THEM], messages: unsent }).isRequest).toBe(true);
  });

  it("stops seeing it after accepting, and is not told the sender is waiting", () => {
    const v = view({ acceptedBy: [THEM, ME], messages: from(THEM) });
    expect(v).toEqual({ ready: true, isRequest: false, awaitingOther: false, opening: false });
  });

  it("who accepted an empty chat earlier gets the other person's first message as an ordinary one", () => {
    // Accept was offered on empty rows before; accepted_by is the record of that and stays the authority.
    expect(view({ acceptedBy: [ME], messages: from(THEM) }).isRequest).toBe(false);
  });
});

describe("threadRequestView — the person who sent it", () => {
  it("is never asked to accept, and is told how it will arrive", () => {
    const v = view({ acceptedBy: [ME], messages: from(ME) });
    expect(v).toEqual({ ready: true, isRequest: false, awaitingOther: true, opening: false });
  });

  it("is not shown the request when the reply arrives before accepted_by was read again", () => {
    // accepted_by was read while the thread was empty; my own message is what says I agreed.
    const v = view({ acceptedBy: [], messages: from(ME, THEM) });
    expect(v.isRequest).toBe(false);
    expect(v.awaitingOther).toBe(false);
    expect(v.opening).toBe(false);
  });

  it("stops being told once the other person has accepted without replying", () => {
    expect(view({ acceptedBy: [ME, THEM], messages: from(ME) }).awaitingOther).toBe(false);
  });

  it("is not told the other person is waiting when they accepted the empty chat earlier", () => {
    expect(view({ acceptedBy: [THEM], messages: [] }).awaitingOther).toBe(false);
  });

  it("is still told so after a decline, which takes the other person out of the conversation", () => {
    // After a decline nobody can say who the other person was, so the rule is not given it. What the sender's page
    // reads is the same before and after: their own message, and nobody listed but them. A line that went away on
    // reopening the chat would tell them they had been declined.
    expect(view({ acceptedBy: [ME], messages: from(ME) }).awaitingOther).toBe(true);
  });

  it("counts anyone listed besides me as the other person having agreed", () => {
    expect(view({ acceptedBy: [ME, "someone-else"], messages: from(ME) }).awaitingOther).toBe(
      false,
    );
  });
});

describe("threadRequestView — before the thread has been read", () => {
  it("shows neither notice and lets nothing be sent", () => {
    const notReady = { ready: false, isRequest: false, awaitingOther: false, opening: false };
    expect(view({ acceptedBy: null })).toEqual(notReady);
    // Messages can arrive as live events before accepted_by has been read: still no banner, whose Decline would
    // take an already-accepted member out of the conversation.
    expect(view({ acceptedBy: null, messages: from(THEM) })).toEqual(notReady);
    expect(view({ me: null })).toEqual(notReady);
  });
});

describe("composerState — what the message box allows", () => {
  const box = (over: Partial<Parameters<typeof composerState>[0]> = {}) =>
    composerState({ view: view(), problem: null, messagingAllowed: true, ...over });

  it("is ready for whoever writes first, with the line that says how it will arrive", () => {
    expect(box()).toEqual({
      locked: false,
      canSend: true,
      placeholder: "Message…",
      notice: "sender-note",
    });
  });

  it("is locked for the person who received a request: they decide before they can reply", () => {
    // The database counts a reply as accepting, so this lock is what keeps Accept and Decline in front of them.
    const received = view({ acceptedBy: [THEM], messages: from(THEM) });
    expect(box({ view: received })).toEqual({
      locked: true,
      canSend: false,
      placeholder: "Accept to reply",
      notice: null,
    });
  });

  it("opens with no line once both people have agreed", () => {
    const agreed = view({ acceptedBy: [ME, THEM], messages: from(THEM, ME) });
    expect(box({ view: agreed })).toEqual({
      locked: false,
      canSend: true,
      placeholder: "Message…",
      notice: null,
    });
  });

  it("sends nothing before the thread has been read, and keeps what is typed", () => {
    expect(box({ view: view({ acceptedBy: null }) })).toEqual({
      locked: false,
      canSend: false,
      placeholder: "Message…",
      notice: null,
    });
  });

  it("says a thread that failed to load could not be loaded, and still sends nothing", () => {
    const unread = view({ acceptedBy: null });
    expect(box({ view: unread, problem: "failed" })).toEqual({
      locked: false,
      canSend: false,
      placeholder: "Message…",
      notice: "failed",
    });
  });

  it("does not bring the failed line back over a thread that has been read since", () => {
    expect(box({ problem: "failed" }).notice).toBe("sender-note");
    expect(box({ problem: "failed" }).canSend).toBe(true);
  });

  it("locks a conversation this member is no longer in, whatever was on screen", () => {
    const gone = { locked: true, canSend: false, placeholder: "This chat isn't available" };
    expect(box({ view: view({ acceptedBy: null }), problem: "gone" })).toEqual({
      ...gone,
      notice: "gone",
    });
    const wasReady = view({ acceptedBy: [ME, THEM], messages: from(THEM, ME) });
    expect(box({ view: wasReady, problem: "gone" })).toEqual({ ...gone, notice: "gone" });
  });

  it("stays locked for an account whose messaging is off, in every state", () => {
    const off = {
      locked: true,
      canSend: false,
      placeholder: "Parent approval needed to message",
      notice: "restricted",
    };
    expect(box({ messagingAllowed: false })).toEqual(off);
    const received = view({ acceptedBy: [THEM], messages: from(THEM) });
    expect(box({ messagingAllowed: false, view: received })).toEqual(off);
    // A failed read that a later one made up for is not brought back.
    expect(box({ messagingAllowed: false, problem: "failed" })).toEqual(off);
    expect(box({ messagingAllowed: false, view: view({ acceptedBy: null }) })).toEqual(off);
  });

  it("still tells that account when the thread could not be loaded, with the box locked", () => {
    // They can read their messages. An empty page under "Messaging is off" would look as if the restriction had
    // taken them away, and there would be nothing to try again with.
    expect(
      box({ messagingAllowed: false, view: view({ acceptedBy: null }), problem: "failed" }),
    ).toEqual({
      locked: true,
      canSend: false,
      placeholder: "Parent approval needed to message",
      notice: "failed",
    });
  });

  it("tells that account too when the conversation is not theirs to open", () => {
    expect(
      box({ messagingAllowed: false, view: view({ acceptedBy: null }), problem: "gone" }),
    ).toEqual({
      locked: true,
      canSend: false,
      placeholder: "This chat isn't available",
      notice: "gone",
    });
  });

  it("does not promise a delivery to someone this member has blocked", () => {
    expect(box({ blockedByMe: true })).toEqual({
      locked: false,
      canSend: true,
      placeholder: "Message…",
      notice: null,
    });
  });
});

describe("requestArrivedFirst", () => {
  it("is false while only I have written, or nobody has", () => {
    expect(requestArrivedFirst([], ME)).toBe(false);
    expect(requestArrivedFirst(from(ME, ME), ME)).toBe(false);
  });

  it("is true once the other person has written, so my send must not go out as an acceptance", () => {
    expect(requestArrivedFirst(from(THEM), ME)).toBe(true);
    expect(requestArrivedFirst(from(ME, THEM), ME)).toBe(true);
  });

  it("treats every message as someone else's when it is not known who I am", () => {
    expect(requestArrivedFirst(from(ME), undefined)).toBe(true);
  });
});

describe("mergeAccepted", () => {
  it("takes the first reading as it is", () => {
    expect(mergeAccepted(null, [THEM])).toEqual([THEM]);
    expect(mergeAccepted(null, [])).toEqual([]);
  });

  it("adds people and never removes them, so an older reading cannot undo an Accept", () => {
    expect(mergeAccepted([THEM, ME], [THEM])).toEqual([THEM, ME]);
    expect(mergeAccepted([THEM], [THEM, ME])).toEqual([THEM, ME]);
  });

  it("keeps what is known when a reading is missing", () => {
    const known = [ME];
    expect(mergeAccepted(known, null)).toBe(known);
    expect(mergeAccepted(known, undefined)).toBe(known);
    expect(mergeAccepted(null, null)).toBeNull();
  });

  it("returns the same list when nothing was added", () => {
    const known = [ME, THEM];
    expect(mergeAccepted(known, [THEM])).toBe(known);
  });
});

describe("readAcceptedBy", () => {
  beforeEach(() => {
    h.calls.length = 0;
    h.result = { data: null, error: null };
  });

  it("reads one column of the one conversation", async () => {
    h.result = { data: { accepted_by: [ME] }, error: null };
    await expect(readAcceptedBy("c1")).resolves.toEqual([ME]);
    expect(h.calls).toEqual([
      ["select", "conversations", "accepted_by"],
      ["eq", "id", "c1"],
    ]);
  });

  it("reads a missing list as nobody", async () => {
    h.result = { data: { accepted_by: null }, error: null };
    await expect(readAcceptedBy("c1")).resolves.toEqual([]);
  });

  it("says a conversation it cannot read is unknown, not empty", async () => {
    await expect(readAcceptedBy("gone")).resolves.toBeNull();
  });

  it("throws when the read fails", async () => {
    h.result = { data: null, error: new Error("offline") };
    await expect(readAcceptedBy("c1")).rejects.toThrow("offline");
  });
});

describe("senderRequestNote", () => {
  it("names the other person", () => {
    expect(senderRequestNote("Sam")).toBe("Sam will see this as a message request.");
  });

  it("stays neutral when the name is not known", () => {
    expect(senderRequestNote(null)).toBe("They'll see this as a message request.");
    expect(senderRequestNote("  ")).toBe("They'll see this as a message request.");
  });
});
