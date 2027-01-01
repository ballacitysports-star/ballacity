import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The inbox loader: a conversation is listed once somebody has written in it, and a read that failed is reported as
 * a failure, never as an inbox with nothing in it. The database is faked, table by table.
 */

const ME = "me-id";
const THEM = "them-id";
const OTHER = "other-id";

const h = vi.hoisted(() => {
  const state = {
    user: { id: "me-id" } as { id: string } | null,
    convs: [] as Record<string, unknown>[],
    participants: [] as { conversation_id: string; user_id: string }[],
    summaries: null as unknown,
    summariesError: null as unknown,
    fallbackMessages: [] as Record<string, unknown>[],
    /** Fails the read of each thread's newest message. */
    fallbackError: null as unknown,
    /** Fails the read of the unread messages. */
    unreadError: null as unknown,
    /** What a read of one profile by id answers: null when this member cannot read it (a private profile). */
    oneProfile: null as Record<string, unknown> | null,
    oneProfileError: null as unknown,
    participantsError: null as unknown,
    userError: null as unknown,
  };
  const table = (
    result: (columns: string) => { data: unknown; error: unknown },
    one?: () => { data: unknown; error: unknown },
  ) => {
    const b: Record<string, unknown> = {};
    let columns = "";
    for (const m of ["eq", "neq", "is", "in", "order", "limit"]) b[m] = () => b;
    b.select = (c: string) => {
      columns = c;
      return b;
    };
    b.maybeSingle = async () => (one ? one() : result(columns));
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(result(columns)).then(res, rej);
    return b;
  };
  const supabase = {
    auth: { getUser: async () => ({ data: { user: state.user }, error: state.userError }) },
    rpc: async () => ({ data: state.summaries, error: state.summariesError }),
    from: (name: string) => {
      if (name === "conversation_participants") {
        return table(() =>
          state.participantsError
            ? { data: null, error: state.participantsError }
            : { data: state.participants, error: null },
        );
      }
      if (name === "conversations") {
        return table((columns) => {
          if (!columns.includes("messages(")) return { data: state.convs, error: null };
          if (state.fallbackError) return { data: null, error: state.fallbackError };
          // The newest message of each thread, however many the others have.
          const data = state.convs.map(({ id }) => ({
            id,
            messages: state.fallbackMessages.filter((m) => m.conversation_id === id).slice(0, 1),
          }));
          return { data, error: null };
        });
      }
      if (name === "profiles") {
        return table(
          () => ({
            data: [{ id: "them-id", display_name: "Jordan Reed", avatar_initials: "JR" }],
            error: null,
          }),
          () =>
            state.oneProfileError
              ? { data: null, error: state.oneProfileError }
              : { data: state.oneProfile, error: null },
        );
      }
      if (name === "messages") {
        return table(() =>
          state.unreadError
            ? { data: null, error: state.unreadError }
            : {
                data: state.fallbackMessages.filter((m) => m.sender_id !== "me-id" && !m.read_at),
                error: null,
              },
        );
      }
      throw new Error(`unexpected table ${name}`);
    },
  };
  return { state, supabase };
});

vi.mock("@/integrations/supabase/client", () => ({ supabase: h.supabase }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@/lib/message-attachments.functions", () => ({ finalizeMessageAttachment: vi.fn() }));

import { getConversationOther, hasMessages, listMyConversations } from "./messages";

const summary = (conversation_id: string, over: Record<string, unknown> = {}) => ({
  conversation_id,
  last_body: null,
  last_created_at: null,
  last_sender_id: null,
  unread: 0,
  ...over,
});

beforeEach(() => {
  Object.assign(h.state, {
    user: { id: ME },
    convs: [
      { id: "written", accepted_by: [ME, THEM] },
      { id: "request", accepted_by: [THEM] },
      { id: "empty", accepted_by: [] },
    ],
    participants: [
      { conversation_id: "written", user_id: ME },
      { conversation_id: "written", user_id: THEM },
      { conversation_id: "request", user_id: ME },
      { conversation_id: "request", user_id: THEM },
      { conversation_id: "empty", user_id: ME },
      { conversation_id: "empty", user_id: OTHER },
    ],
    summaries: [
      summary("written", {
        last_body: "see you there",
        last_created_at: "2026-12-01T10:00:00Z",
        last_sender_id: ME,
      }),
      summary("request", {
        last_body: "hey, room for one more?",
        last_created_at: "2026-12-01T11:00:00Z",
        last_sender_id: THEM,
        unread: 1,
      }),
      summary("empty"),
    ],
    summariesError: null,
    fallbackMessages: [],
    fallbackError: null,
    unreadError: null,
    oneProfile: null,
    oneProfileError: null,
    participantsError: null,
    userError: null,
  });
});

describe("listMyConversations", () => {
  it("leaves out a chat that was opened and never written in", async () => {
    const rows = await listMyConversations();
    expect(rows.map((r) => r.id)).toEqual(["written", "request"]);
  });

  it("keeps the accepted thread in Primary and the unanswered one as a request", async () => {
    const rows = await listMyConversations();
    expect(rows.map((r) => [r.id, r.is_request, r.last_message])).toEqual([
      ["written", false, "see you there"],
      ["request", true, "hey, room for one more?"],
    ]);
  });

  it("keeps a thread whose only message has no text", async () => {
    h.state.summaries = [
      summary("written", { last_created_at: "2026-12-01T10:00:00Z", last_sender_id: THEM }),
    ];
    const rows = await listMyConversations();
    expect(rows.map((r) => [r.id, r.last_message])).toEqual([["written", "Sent a message"]]);
  });

  it("uses the older message read when the summaries function is missing", async () => {
    h.state.summaries = null;
    h.state.summariesError = { message: "function not found" };
    h.state.fallbackMessages = [
      { conversation_id: "request", body: "hi", sender_id: THEM, read_at: null },
    ];
    const rows = await listMyConversations();
    expect(rows.map((r) => [r.id, r.unread])).toEqual([["request", 1]]);
  });

  it("keeps an older thread listed, with its preview, behind one with a thousand newer messages", async () => {
    h.state.summaries = null;
    h.state.summariesError = { message: "timeout" };
    // Read in one list, "written" would be past the API's row cap: gone from the inbox, though somebody wrote in it.
    h.state.fallbackMessages = Array.from({ length: 1000 }, () => ({
      conversation_id: "request",
      body: "hi",
      sender_id: THEM,
      read_at: "2026-12-01T12:00:00Z",
    }));
    h.state.fallbackMessages.push({
      conversation_id: "written",
      body: "see you there",
      sender_id: ME,
      read_at: null,
    });
    const rows = await listMyConversations();
    expect(rows.map((r) => [r.id, r.last_message])).toEqual([
      ["written", "see you there"],
      ["request", "hi"],
    ]);
  });

  it("still leaves an unused chat out after an older read that saw everything", async () => {
    h.state.summaries = null;
    h.state.summariesError = { message: "timeout" };
    h.state.fallbackMessages = Array.from({ length: 999 }, () => ({
      conversation_id: "request",
      body: "hi",
      sender_id: THEM,
      read_at: "2026-12-01T12:00:00Z",
    }));
    const rows = await listMyConversations();
    expect(rows.map((r) => r.id)).toEqual(["request"]);
  });

  it("fails, and does not show an empty inbox, when neither read of the messages works", async () => {
    h.state.summaries = null;
    h.state.summariesError = { message: "offline" };
    h.state.fallbackError = new Error("offline");
    await expect(listMyConversations()).rejects.toThrow("offline");
  });

  it("still lists the chats, without a count, when only the unread messages cannot be read", async () => {
    h.state.summaries = null;
    h.state.summariesError = { message: "timeout" };
    h.state.fallbackMessages = [
      { conversation_id: "request", body: "hi", sender_id: THEM, read_at: null },
    ];
    h.state.unreadError = { message: "timeout" };
    const rows = await listMyConversations();
    expect(rows.map((r) => [r.id, r.last_message, r.unread])).toEqual([["request", "hi", 0]]);
  });

  it("is empty for a signed-out visitor", async () => {
    h.state.user = null;
    await expect(listMyConversations()).resolves.toEqual([]);
  });
});

describe("getConversationOther", () => {
  beforeEach(() => {
    h.state.participants = [
      { conversation_id: "written", user_id: ME },
      { conversation_id: "written", user_id: THEM },
    ];
  });

  it("names the other person when this member can read their profile", async () => {
    h.state.oneProfile = { id: THEM, display_name: "Jordan Reed", avatar_initials: "JR" };
    await expect(getConversationOther("written")).resolves.toEqual({
      user_id: THEM,
      display_name: "Jordan Reed",
      named: true,
      profileRead: true,
      avatar_initials: "JR",
      avatar_url: null,
    });
  });

  it("says a profile it cannot read is not named, so nothing built on the name can show one", async () => {
    // A private profile reads as no row. "Player" is the placeholder the thread shows; `named` is what tells the
    // message-request notices not to put it in a sentence as if it were the person's name.
    h.state.oneProfile = null;
    await expect(getConversationOther("written")).resolves.toEqual({
      user_id: THEM,
      display_name: "Player",
      named: false,
      profileRead: true,
      avatar_initials: null,
      avatar_url: null,
    });
  });

  it("is nobody when no one else is in the conversation, or nobody is signed in", async () => {
    h.state.participants = [{ conversation_id: "written", user_id: ME }];
    await expect(getConversationOther("written")).resolves.toBeNull();
    h.state.user = null;
    await expect(getConversationOther("written")).resolves.toBeNull();
    // What the auth client answers for a signed-out visitor.
    h.state.userError = { name: "AuthSessionMissingError", message: "Auth session missing!" };
    await expect(getConversationOther("written")).resolves.toBeNull();
  });

  it("fails, rather than answer nobody, when who is in the conversation cannot be read", async () => {
    // "Nobody else is here" takes the name and "Report or block" off a thread. A read that failed must not say it.
    h.state.participantsError = { message: "timeout" };
    await expect(getConversationOther("written")).rejects.toEqual({ message: "timeout" });
  });

  it("fails when it cannot learn who is signed in", async () => {
    h.state.user = null;
    h.state.userError = { name: "AuthRetryableFetchError", message: "Failed to fetch" };
    await expect(getConversationOther("written")).rejects.toMatchObject({
      name: "AuthRetryableFetchError",
    });
  });

  it("still says who it is when only their profile could not be read, and that the name is not known yet", async () => {
    // Who it is comes from the conversation, so "Report or block" works. The name is asked for again: a read that
    // failed is not a hidden profile, and "Player" must not stay for someone this member can see.
    h.state.oneProfileError = { message: "timeout" };
    await expect(getConversationOther("written")).resolves.toEqual({
      user_id: THEM,
      display_name: "Player",
      named: false,
      profileRead: false,
      avatar_initials: null,
      avatar_url: null,
    });
  });
});

describe("hasMessages", () => {
  it("is false only for a thread nobody has written in", () => {
    expect(hasMessages({ last_message: null })).toBe(false);
    expect(hasMessages({ last_message: "Sent a message" })).toBe(true);
    expect(hasMessages({ last_message: "hello" })).toBe(true);
  });
});
