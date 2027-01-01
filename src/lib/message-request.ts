import { supabase } from "@/integrations/supabase/client";

/**
 * Who sees what in a direct conversation before both people have agreed to it.
 *
 * `conversations.accepted_by` lists the people who have agreed: a trigger adds a sender on their first message, and
 * Accept adds whoever tapped it. Not being listed is not enough to call a thread a request, though. The conversation
 * row is created the moment someone taps Message, before anything is written, with nobody listed. Read that way, the
 * person who opened the chat was shown "Message request / Accept to reply" over a locked box.
 *
 * So a thread is a request only for someone who has a message from the other person and has not agreed. Whoever
 * writes first is the sender, whichever of the two created the row: the same empty row is handed back when the other
 * person taps Message from their side, so `created_by` cannot say who is writing.
 */
export type ThreadRequestView = {
  /** False until the thread's state has been read: show neither notice, and send nothing. */
  ready: boolean;
  /** The other person wrote and I have not agreed: I see Accept and Decline, and the box is locked. */
  isRequest: boolean;
  /** I can write, and the other person has not agreed yet: what I send reaches them as a request. */
  awaitingOther: boolean;
  /** Nothing says I have agreed yet, so my next message is the one that does. */
  opening: boolean;
};

const NOT_READY: ThreadRequestView = {
  ready: false,
  isRequest: false,
  awaitingOther: false,
  opening: false,
};

export function threadRequestView(input: {
  me: string | null | undefined;
  /** `accepted_by` as last read from the conversation; null until it has been read. */
  acceptedBy: readonly string[] | null;
  /** The messages on screen. An unsent message still counts: its sender wrote. */
  messages: readonly { sender_id: string }[];
}): ThreadRequestView {
  const { me, acceptedBy, messages } = input;
  if (!me || acceptedBy === null) return NOT_READY;
  // A message of mine counts as agreeing, as it does in the database: the list read with the thread can be older
  // than my own first message.
  const iAgreed = acceptedBy.includes(me) || messages.some((m) => m.sender_id === me);
  const otherWrote = messages.some((m) => m.sender_id !== me);
  const isRequest = !iAgreed && otherWrote;
  // The other person is whoever is not me: a conversation has two people. It is not asked by their id, because a
  // decline takes them out of the conversation, and then nobody can say who they were. The sender's line must stay
  // through that, or its disappearing would tell them the request was declined.
  const otherAgreed = otherWrote || acceptedBy.some((id) => id !== me);
  return {
    ready: true,
    isRequest,
    awaitingOther: !isRequest && !otherAgreed,
    opening: !iAgreed,
  };
}

/**
 * Why the thread cannot be used, when it cannot. "failed": a read of it failed and it has never been read. "gone": it
 * was read, and this member is not in it (they declined it, or it no longer exists).
 */
export type ThreadProblem = "failed" | "gone" | null;

/** What the message box allows right now, and the one line shown above it. */
export type ComposerState = {
  /** The box cannot be typed in. */
  locked: boolean;
  /** A message may go out now. */
  canSend: boolean;
  placeholder: string;
  /**
   * restricted  — messaging is off for this account until a parent or guardian approves it.
   * gone        — this member is no longer in the conversation.
   * failed      — the thread could not be loaded; offer to try again. Also for a restricted account, whose box
   *               stays locked.
   * sender-note — the box is ready, and what is sent arrives as a message request.
   */
  notice: "restricted" | "gone" | "failed" | "sender-note" | null;
};

/**
 * The message box's state. It is decided here, apart from the page, because the database does not refuse a reply to
 * an unaccepted request: a message from the person who received one counts as accepting it. So this is the rule that
 * keeps Accept, Decline and Report in front of them first. Nothing goes out before the thread's state is known, from
 * a request that has not been accepted, from a conversation the member is not in, or while messaging is off.
 */
export function composerState(input: {
  view: ThreadRequestView;
  problem: ThreadProblem;
  /** False while this account may not message (a minor waiting for a guardian's approval). */
  messagingAllowed: boolean;
  /** This member has blocked the other person, so nothing they send will arrive. */
  blockedByMe?: boolean;
}): ComposerState {
  const { view, problem } = input;
  // Before the restriction: a conversation this member is not in is not available to them either way.
  if (problem === "gone") {
    return {
      locked: true,
      canSend: false,
      placeholder: "This chat isn't available",
      notice: "gone",
    };
  }
  if (!input.messagingAllowed) {
    return {
      locked: true,
      canSend: false,
      placeholder: "Parent approval needed to message",
      // The box stays locked by the restriction, and says so itself. A thread that could not be loaded still says
      // that, with its way to try again: this member may read their messages, and an empty page under "Messaging
      // is off" would look as if the restriction had taken them away.
      notice: !view.ready && problem === "failed" ? "failed" : "restricted",
    };
  }
  if (view.isRequest) {
    return { locked: true, canSend: false, placeholder: "Accept to reply", notice: null };
  }
  if (!view.ready) {
    // Still loading, or the load failed: what is typed is kept, and nothing is sent until the state is known.
    return {
      locked: false,
      canSend: false,
      placeholder: "Message…",
      notice: problem === "failed" ? "failed" : null,
    };
  }
  return {
    locked: false,
    canSend: true,
    placeholder: "Message…",
    // Not after a block of mine: the send is refused, so the line would promise a delivery that cannot happen.
    notice: view.awaitingOther && !input.blockedByMe ? "sender-note" : null,
  };
}

/**
 * My first message is about to go out. Has the other person written in the meantime? Their message can arrive after
 * the box opened or while a file was uploading, and sending now would accept their request without ever showing it.
 * `latest` is the thread as just read again.
 */
export function requestArrivedFirst(
  latest: readonly { sender_id: string }[],
  me: string | null | undefined,
): boolean {
  return latest.some((m) => m.sender_id !== me);
}

/**
 * Add a newer reading of `accepted_by` to the one in hand. People are only ever added to that list, so a reading that
 * was sent before an Accept and answered after it must not take the Accept back.
 */
export function mergeAccepted(
  prev: string[] | null,
  next: readonly string[] | null | undefined,
): string[] | null {
  if (!next) return prev;
  if (prev === null) return [...next];
  const added = next.filter((id) => !prev.includes(id));
  return added.length ? [...prev, ...added] : prev;
}

/**
 * Who has agreed to this conversation. Null when the conversation cannot be read (it is gone, or the member is no
 * longer in it), which is not the same as nobody having agreed. Throws when the read itself fails.
 */
export async function readAcceptedBy(conversationId: string): Promise<string[] | null> {
  const { data, error } = await supabase
    .from("conversations")
    .select("accepted_by")
    .eq("id", conversationId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return data.accepted_by ?? [];
}

/** The line a sender sees above the message box while the other person has not agreed to the conversation. */
export function senderRequestNote(name: string | null | undefined): string {
  const who = name?.trim();
  return who
    ? `${who} will see this as a message request.`
    : "They'll see this as a message request.";
}
