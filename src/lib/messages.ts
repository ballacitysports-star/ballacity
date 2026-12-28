import { supabase } from "@/integrations/supabase/client";
import { getCurrentUserId } from "@/lib/current-user-id";
import {
  ATTACHMENT_ACCEPT,
  ATTACHMENT_TOO_LARGE_MESSAGE,
  ATTACHMENT_TYPE_MESSAGE,
  MAX_ATTACHMENT_BYTES,
} from "@/lib/message-attachment-validation";
import { finalizeMessageAttachment } from "@/lib/message-attachments.functions";
import { createNotification } from "@/lib/notifications";

export type Conversation = {
  id: string;
  game_id: string | null;
  created_by: string;
  last_message_at: string;
  created_at: string;
};

export type ConversationParticipant = {
  conversation_id: string;
  user_id: string;
};

export type Message = {
  id: string;
  conversation_id: string;
  sender_id: string;
  body: string | null;
  read_at: string | null;
  created_at: string;
  attachment_path?: string | null;
  attachment_type?: string | null;
  attachment_name?: string | null;
  attachment_size?: number | null;
  reply_to_id?: string | null;
  deleted_at?: string | null;
  is_request?: boolean;
};

export type MessageReaction = {
  message_id: string;
  user_id: string;
  emoji: string;
};

export const REACTION_EMOJIS = ["❤️", "😂", "😮", "😢", "🔥", "👍"] as const;

export type Attachment = {
  path: string;
  type: string;
  name: string;
  size: number;
};

export type ConversationWithMeta = Conversation & {
  other_user_id: string | null;
  other_display_name: string | null;
  other_initials: string | null;
  other_avatar_url: string | null;
  last_message: string | null;
  unread: number;
  is_request: boolean;
  accepted_by: string[];
};

// Find or create a 1:1 conversation between current user and otherUserId
export async function getOrCreateDirectConversation(
  otherUserId: string,
  gameId: string | null = null,
): Promise<string> {
  if (!otherUserId) throw new Error("Missing recipient.");
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) {
    await supabase.auth.refreshSession();
    const { data: u2 } = await supabase.auth.getUser();
    if (!u2.user) throw new Error("Sign in to send messages.");
  }

  const { data, error } = await supabase.rpc("create_direct_conversation" as any, {
    _other_user: otherUserId,
    _game_id: gameId,
  });
  if (error) {
    console.error("[messages] create_direct_conversation failed", error);
    throw new Error(error.message || "Could not start conversation.");
  }
  return data as unknown as string;
}

/** The most rows one read returns (the API's default cap): a read this long may be missing its older rows. */
const FALLBACK_ROW_CAP = 1000;

/**
 * Per-conversation preview and unread count.
 *
 * This used to be computed by selecting every message in every conversation
 * the member belongs to and reducing it client-side — the whole message
 * history over the wire on each inbox load, and silently truncated by
 * PostgREST's row cap, which left older threads with no preview and a unread
 * count of zero. `list_conversation_summaries` does it in one query.
 *
 * The old path is kept as a fallback purely so the client and the migration
 * can ship in either order: without it, deploying this build first would break
 * the inbox outright. It can go once the migration is out.
 */
async function conversationSummaries(
  ids: string[],
  me: string,
): Promise<{
  lastByConv: Record<string, any>;
  unreadByConv: Record<string, number>;
  /** False when the read may have been cut short, so a thread with no entry is not known to be empty. */
  complete: boolean;
}> {
  const lastByConv: Record<string, any> = {};
  const unreadByConv: Record<string, number> = {};

  const { data, error } = await supabase.rpc("list_conversation_summaries" as any);
  if (!error && Array.isArray(data)) {
    for (const row of data as any[]) {
      if (row.last_created_at) {
        lastByConv[row.conversation_id] = {
          body: row.last_body,
          created_at: row.last_created_at,
          sender_id: row.last_sender_id,
        };
      }
      if (row.unread) unreadByConv[row.conversation_id] = row.unread;
    }
    return { lastByConv, unreadByConv, complete: true };
  }

  // Fallback: the function is not deployed yet.
  const { data: lastMsgs, error: lastMsgsError } = await supabase
    .from("messages" as any)
    .select("conversation_id, body, created_at, sender_id, read_at")
    .in("conversation_id", ids)
    .order("created_at", { ascending: false });
  // A read that failed is not "no messages": a thread without one is left out of the inbox (see
  // listMyConversations), so swallowing this would show an empty inbox instead of the retry.
  if (lastMsgsError) throw lastMsgsError;
  const rows = (lastMsgs ?? []) as any[];
  for (const m of rows) {
    if (!lastByConv[m.conversation_id]) lastByConv[m.conversation_id] = m;
    if (m.sender_id !== me && !m.read_at) {
      unreadByConv[m.conversation_id] = (unreadByConv[m.conversation_id] ?? 0) + 1;
    }
  }
  // This read is every message of every thread, newest first, and the API stops at its row cap without saying so. A
  // full page may have been cut short: an older thread then has no row here, and that is not "nobody wrote in it".
  return { lastByConv, unreadByConv, complete: rows.length < FALLBACK_ROW_CAP };
}

export async function listMyConversations(): Promise<ConversationWithMeta[]> {
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) return [];
  const me = u.user.id;

  const { data: myParts, error: partsError } = await supabase
    .from("conversation_participants" as any)
    .select("conversation_id")
    .eq("user_id", me);
  // An error is not "no conversations": say so, so the inbox can offer a retry.
  if (partsError) throw partsError;
  const ids = ((myParts ?? []) as any[]).map((r) => r.conversation_id);
  if (ids.length === 0) return [];

  const { data: convs, error: convsError } = await supabase
    .from("conversations" as any)
    .select("*")
    .in("id", ids)
    .order("last_message_at", { ascending: false });
  if (convsError) throw convsError;

  const { data: allParts, error: allPartsError } = await supabase
    .from("conversation_participants" as any)
    .select("conversation_id, user_id")
    .in("conversation_id", ids);
  if (allPartsError) throw allPartsError;

  const otherIds = Array.from(
    new Set(((allParts ?? []) as any[]).filter((p) => p.user_id !== me).map((p) => p.user_id)),
  );
  let profilesById: Record<
    string,
    { display_name: string; avatar_initials: string | null; avatar_url: string | null }
  > = {};
  if (otherIds.length) {
    const { data: profs } = await supabase
      .from("profiles")
      .select("id, display_name, avatar_initials, avatar_url")
      .in("id", otherIds);
    profilesById = Object.fromEntries(((profs ?? []) as any[]).map((p) => [p.id, p]));
  }

  const { lastByConv, unreadByConv, complete } = await conversationSummaries(ids, me);

  const list = buildConversationList({
    me,
    convs: (convs ?? []) as any[],
    participants: (allParts ?? []) as any[],
    profilesById,
    lastByConv,
    unreadByConv,
  });
  // Only a read that saw every thread can say a thread is empty. After one that may have been cut short, every
  // thread stays listed (an older one without its preview), as before threads were ever left out.
  return complete ? list.filter(hasMessages) : list;
}

/**
 * A conversation is listed once somebody has written in it. The row is created the moment someone taps Message, so
 * without this a chat that was opened and never used sat in both people's inboxes. An attachment-only or unsent
 * message still counts (see previewOf). The thread itself stays reachable: tapping Message again reopens it.
 */
export function hasMessages(c: { last_message: string | null }): boolean {
  return c.last_message !== null;
}

export type ConversationListInput = {
  me: string;
  convs: any[];
  participants: { conversation_id: string; user_id: string }[];
  profilesById: Record<
    string,
    { display_name?: string | null; avatar_initials?: string | null; avatar_url?: string | null }
  >;
  lastByConv: Record<string, { body?: string | null } | undefined>;
  unreadByConv: Record<string, number>;
};

export type InboxMessageCounts = { unread: number; requests: number };

/**
 * What the Inbox tab's badge counts from conversations: unread messages in
 * threads the member has accepted, plus requests where someone else has actually
 * written. A thread nobody has written in (many are created by tapping "message"
 * and never sent) is a request on paper but nothing for the member to act on.
 * Pure, so the rule can be tested.
 */
export function countInboxMessages(input: {
  me: string;
  summaries: readonly {
    conversation_id: string;
    unread?: number | null;
    last_created_at?: string | null;
    last_sender_id?: string | null;
  }[];
  acceptedBy: Readonly<Record<string, readonly string[] | null | undefined>>;
}): InboxMessageCounts {
  let unread = 0;
  let requests = 0;
  for (const s of input.summaries) {
    const accepted = (input.acceptedBy[s.conversation_id] ?? []).includes(input.me);
    if (accepted) {
      unread += Math.max(0, s.unread ?? 0);
    } else if (s.last_created_at && s.last_sender_id && s.last_sender_id !== input.me) {
      requests += 1;
    }
  }
  return { unread, requests };
}

/** Two small queries; the badge asks for this often, so it must stay cheap. */
export async function fetchInboxMessageCounts(me: string): Promise<InboxMessageCounts> {
  const { data, error } = await supabase.rpc("list_conversation_summaries" as any);
  if (error || !Array.isArray(data) || data.length === 0) return { unread: 0, requests: 0 };
  const summaries = data as {
    conversation_id: string;
    unread: number | null;
    last_created_at: string | null;
    last_sender_id: string | null;
  }[];
  const { data: convs } = await supabase
    .from("conversations" as any)
    .select("id, accepted_by")
    .in(
      "id",
      summaries.map((s) => s.conversation_id),
    );
  const acceptedBy = Object.fromEntries(
    ((convs ?? []) as unknown as { id: string; accepted_by: string[] | null }[]).map((c) => [
      c.id,
      c.accepted_by,
    ]),
  );
  return countInboxMessages({ me, summaries, acceptedBy });
}

/**
 * The line shown under a name in the inbox. A message with no text (a photo or
 * file, or one that was unsent) still means the thread has history, so it says
 * so instead of inviting the member to "say hi".
 */
export function previewOf(last: { body?: string | null } | undefined): string | null {
  if (!last) return null;
  const text = last.body?.trim();
  return text ? last.body! : "Sent a message";
}

/**
 * Assemble the inbox rows. Pure, so the parts that have actually gone wrong —
 * whether a thread counts as a request, and what a thread with a missing
 * counterpart renders as — can be tested without a database.
 *
 * A thread is a "request" until you are listed in `accepted_by`, which a
 * trigger fills in when you send your first message. A thread created but
 * never written to has nobody listed, so every row here calls it a request;
 * listMyConversations leaves those threads out (hasMessages), and the thread
 * page decides from the messages themselves (threadRequestView), so nobody is
 * asked to accept a chat they opened.
 */
export function buildConversationList(input: ConversationListInput): ConversationWithMeta[] {
  const { me, convs, participants, profilesById, lastByConv, unreadByConv } = input;
  return convs.map((c) => {
    const other = participants.find((p) => p.conversation_id === c.id && p.user_id !== me);
    const prof = other ? profilesById[other.user_id] : null;
    const accepted = (c.accepted_by ?? []) as string[];
    return {
      ...c,
      other_user_id: other?.user_id ?? null,
      other_display_name: prof?.display_name ?? "Player",
      other_initials:
        prof?.avatar_initials ?? prof?.display_name?.slice(0, 2).toUpperCase() ?? "PL",
      other_avatar_url: prof?.avatar_url ?? null,
      last_message: previewOf(lastByConv[c.id]),
      unread: unreadByConv[c.id] ?? 0,
      accepted_by: accepted,
      is_request: !accepted.includes(me),
    } as ConversationWithMeta;
  });
}

export async function getConversation(convId: string) {
  const { data, error } = await supabase
    .from("conversations" as any)
    .select("*")
    .eq("id", convId)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as Conversation | null;
}

/**
 * Who a conversation is with. Null when nobody else is in it (they declined it, or left) or nobody is signed in.
 * Throws when that cannot be read: a failed read must not pass for "nobody else is here", which would take away
 * the name and "Report or block" from a thread that has both.
 */
export async function getConversationOther(convId: string): Promise<{
  user_id: string;
  display_name: string;
  /** False when `display_name` is only the placeholder: the profile is not readable (private, for one). */
  named: boolean;
  /**
   * False when the profile could not be read just now. The name is then not known yet, which is not the same as
   * hidden: ask again rather than keep the placeholder. Who it is (`user_id`) is known either way.
   */
  profileRead: boolean;
  avatar_initials: string | null;
  avatar_url: string | null;
} | null> {
  const { data: u, error: userError } = await supabase.auth.getUser();
  if (!u.user) {
    // Signed out is an answer. A read of who is signed in that failed is not.
    if (userError && userError.name !== "AuthSessionMissingError") throw userError;
    return null;
  }
  const { data: parts, error: partsError } = await supabase
    .from("conversation_participants" as any)
    .select("user_id")
    .eq("conversation_id", convId);
  if (partsError) throw partsError;
  const otherId = ((parts ?? []) as any[]).map((p) => p.user_id).find((id) => id !== u.user!.id);
  if (!otherId) return null;
  // A profile this member may not read answers with no row and no error: that one is hidden, and stays "Player".
  const { data: prof, error: profError } = await supabase
    .from("profiles")
    .select("id, display_name, avatar_initials, avatar_url")
    .eq("id", otherId)
    .maybeSingle();
  const displayName: string | null =
    (prof as { display_name?: string | null } | null)?.display_name ?? null;
  return {
    user_id: otherId,
    display_name: displayName ?? "Player",
    named: displayName !== null,
    profileRead: !profError,
    avatar_initials: (prof as any)?.avatar_initials ?? null,
    avatar_url: (prof as any)?.avatar_url ?? null,
  };
}

export async function listMessages(convId: string): Promise<Message[]> {
  const { data, error } = await supabase
    .from("messages" as any)
    .select("*")
    .eq("conversation_id", convId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as unknown as Message[];
}

/**
 * Combine messages already on screen with a fresh copy from the server, by id.
 *
 * The thread hears about new messages two ways — a realtime event and a fetch
 * — and either can arrive first, twice, or after a gap. Replacing the list
 * with each fetch dropped a message that had arrived while it was loading, and
 * appending each event showed a message twice. Merging by id makes both safe.
 * Incoming wins on a clash (a fetch is the authoritative copy); the result is
 * in send order.
 */
export function upsertMessages(current: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return current;
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
  );
}

export type UploadOptions = {
  onProgress?: (pct: number) => void;
  signal?: AbortSignal;
};

export async function uploadMessageAttachment(
  convId: string,
  file: File,
  opts: UploadOptions = {},
): Promise<Attachment> {
  const uid = await getCurrentUserId();
  if (!uid) throw new Error("Sign in to send attachments.");
  // Early, friendly refusals with the shared sentences, which the send-error display passes on as they are
  // (ATTACHMENT_REFUSAL_MESSAGES). The server decides from the file's real bytes.
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_TOO_LARGE_MESSAGE);
  if (!ATTACHMENT_ACCEPT.split(",").includes(file.type)) throw new Error(ATTACHMENT_TYPE_MESSAGE);
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  const path = `${convId}/${uid}/${Date.now()}-${safeName}`;
  const contentType = file.type || "application/octet-stream";

  // Use a signed upload URL so we can PUT via XHR and report progress / support cancel.
  const { data: signed, error: signErr } = await supabase.storage
    .from("message-attachments")
    .createSignedUploadUrl(path);
  if (signErr || !signed) throw signErr ?? new Error("Could not start upload.");
  // Cancelled while the upload URL was being made. Nothing is in flight yet, so
  // there is no XHR to abort and no abort event to wait for.
  if (opts.signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", signed.signedUrl, true);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && opts.onProgress) {
        opts.onProgress(Math.round((ev.loaded / ev.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        opts.onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during upload."));
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    opts.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });

  // The server reads the stored file and decides what it is. A refused file is
  // deleted there; the message is only accepted for a file that passed.
  try {
    const checked = await finalizeMessageAttachment({ data: { path } });
    return { path, type: checked.mime, name: file.name, size: checked.bytes };
  } catch (e) {
    void discardMessageAttachment(path);
    throw e instanceof Error ? e : new Error("Could not check the attachment.");
  }
}

export async function getAttachmentUrl(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from("message-attachments")
    .createSignedUrl(path, 60 * 60);
  if (error) return null;
  return data?.signedUrl ?? null;
}

/**
 * Remove an uploaded file that never became a message — the sender picked
 * another one, took it off, or left the thread. Best effort: the object is
 * private and unreferenced, so a failure only costs storage.
 */
export async function discardMessageAttachment(path: string): Promise<void> {
  const { error } = await supabase.storage.from("message-attachments").remove([path]);
  if (error) console.warn("[messages] could not remove an unsent attachment", { path, error });
}

export async function sendMessage(
  convId: string,
  body: string,
  attachment?: Attachment | null,
  opts?: { replyToId?: string | null },
): Promise<Message | null> {
  const me = await getCurrentUserId();
  if (!me) throw new Error("Sign in to send messages.");
  const trimmed = (body ?? "").trim();
  if (!trimmed && !attachment) return null;
  // Ask for the stored row back so the sender sees their message the moment it
  // is saved, rather than when the realtime echo arrives (or never, if it drops).
  const { data: inserted, error } = await supabase
    .from("messages" as any)
    .insert({
      conversation_id: convId,
      sender_id: me,
      body: trimmed ? trimmed.slice(0, 4000) : null,
      attachment_path: attachment?.path ?? null,
      attachment_type: attachment?.type ?? null,
      attachment_name: attachment?.name ?? null,
      attachment_size: attachment?.size ?? null,
      reply_to_id: opts?.replyToId ?? null,
    } as any)
    .select()
    .single();
  if (error) throw error;

  // A recipient who has not accepted the thread is looking at a message
  // request. They still have to hear about it once: this used to notify only
  // people in accepted_by, and a recipient is never in accepted_by before
  // they reply, so the very first message — the one that starts every
  // conversation — reached nobody. The thread sat unread until they happened
  // to open the inbox, which is what "messaging doesn't work" looked like.
  //
  // The three reads below do not depend on each other, so they go out
  // together instead of one after another.
  const [{ data: convRow }, { data: parts }, { data: meProf }] = await Promise.all([
    supabase
      .from("conversations" as any)
      .select("accepted_by")
      .eq("id", convId)
      .maybeSingle(),
    supabase
      .from("conversation_participants" as any)
      .select("user_id")
      .eq("conversation_id", convId),
    supabase.from("profiles").select("display_name").eq("id", me).maybeSingle(),
  ]);
  const accepted: string[] = ((convRow as any)?.accepted_by ?? []) as string[];
  const others = ((parts ?? []) as any[]).map((p) => p.user_id).filter((id) => id !== me);
  const name = (meProf as any)?.display_name ?? "Someone";
  const preview = trimmed ? trimmed.slice(0, 140) : `📎 ${attachment?.name ?? "Attachment"}`;
  const known = others.filter((uid) => accepted.includes(uid));
  const strangers = others.filter((uid) => !accepted.includes(uid));

  // Only the opening message of a request notifies, so someone who has not
  // been accepted cannot push a stream of alerts at a person who never
  // answered. Counted after the insert, so the first message is exactly 1.
  // This count stays awaited: it has to be taken before the sender can post
  // another message, or a quick second message would make the first look like
  // a repeat and the recipient would never hear about the request.
  let firstContact = false;
  if (strangers.length > 0) {
    const { count } = await supabase
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", convId)
      .eq("sender_id", me);
    firstContact = (count ?? 0) <= 1;
  }

  // Not awaited. The message is stored and already on screen; the notification
  // goes through a server function and two lazily loaded modules, which made it
  // the slowest step of a send and not something the sender is waiting to see.
  // createNotification reports its own failures.
  void Promise.all([
    ...known.map((uid) =>
      createNotification({
        user_id: uid,
        type: "message",
        title: `New message from ${name}`,
        body: preview,
        link: `/messages/${convId}`,
      }),
    ),
    // Type stays "message" so this counts toward the inbox badge and honours
    // the member's existing message preferences. The body deliberately omits
    // the text: an unaccepted sender should not get to put arbitrary words on
    // someone's lock screen.
    ...(firstContact
      ? strangers.map((uid) =>
          createNotification({
            user_id: uid,
            type: "message",
            title: `Message request from ${name}`,
            body: "They'd like to start a conversation.",
            link: `/messages/${convId}`,
          }),
        )
      : []),
  ]).catch((e) => console.warn("[messages] notifying recipients failed", e));
  return (inserted as unknown as Message | null) ?? null;
}

/**
 * Mark everything the other person sent as read.
 *
 * The result used to be discarded, so a failure here was invisible: the badge
 * simply never cleared and nothing said why. It stays non-throwing — a failed
 * read receipt should not break opening a thread — but it reports, so the next
 * time this breaks there is something to find.
 */
export async function markConversationRead(convId: string): Promise<boolean> {
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) return false;
  const { error } = await supabase
    .from("messages" as any)
    .update({ read_at: new Date().toISOString() } as any)
    .eq("conversation_id", convId)
    .neq("sender_id", u.user.id)
    .is("read_at", null);
  if (error) {
    console.error("[messages] markConversationRead failed", { convId, error });
    return false;
  }
  // The "new message" notifications for this thread were left unread, so the
  // Alerts list kept them (and the Inbox badge counted them) after the thread was
  // read. Best effort: a failure here must not look like the thread failing to open.
  void supabase
    .from("notifications" as any)
    .update({ read_at: new Date().toISOString() } as any)
    .eq("user_id", u.user.id)
    .eq("type", "message")
    .like("link", `/messages/${convId}%`)
    .is("read_at", null)
    .then(({ error: nErr }) => {
      if (nErr) console.warn("[messages] clearing message notifications failed", nErr);
    });
  return true;
}

export async function unsendMessage(messageId: string) {
  // Read the attachment before the RPC nulls the reference, or the file is
  // stranded: unsend_message clears attachment_path and sets deleted_at, but
  // nothing ever removed the object from the bucket. The row stopped pointing
  // at it while the file itself stayed readable to every participant of that
  // conversation for as long as the bucket lived — and any signed URL already
  // handed out kept working regardless. "Unsend" has to mean the file is gone.
  const { data: row } = await supabase
    .from("messages")
    .select("attachment_path")
    .eq("id", messageId)
    .maybeSingle();

  const { error } = await supabase.rpc("unsend_message" as any, { _id: messageId });
  if (error) throw error;

  const path = (row as { attachment_path?: string | null } | null)?.attachment_path;
  if (path) {
    // The bucket's DELETE policy allows the sender only, which is exactly who
    // can reach this. Non-fatal: the message is already unsent either way, and
    // failing here should not make the caller think it wasn't.
    const { error: removeError } = await supabase.storage
      .from("message-attachments")
      .remove([path]);
    if (removeError) {
      console.error("[messages] attachment left in storage after unsend", {
        messageId,
        removeError,
      });
    }
  }
}

export async function acceptConversation(convId: string) {
  const { error } = await supabase.rpc("accept_conversation" as any, { _conv: convId });
  if (error) throw error;
}

export async function declineConversation(convId: string) {
  const { error } = await supabase.rpc("decline_conversation" as any, { _conv: convId });
  if (error) throw error;
}

export async function addReaction(messageId: string, emoji: string) {
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) throw new Error("Sign in first.");
  const { error } = await supabase
    .from("message_reactions" as any)
    .insert({ message_id: messageId, user_id: u.user.id, emoji } as any);
  if (error && !String(error.message).toLowerCase().includes("duplicate")) throw error;
}

export async function removeReaction(messageId: string, emoji: string) {
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) return;
  await supabase
    .from("message_reactions" as any)
    .delete()
    .eq("message_id", messageId)
    .eq("user_id", u.user.id)
    .eq("emoji", emoji);
}

export async function listReactionsFor(messageIds: string[]): Promise<MessageReaction[]> {
  if (messageIds.length === 0) return [];
  const { data } = await supabase
    .from("message_reactions" as any)
    .select("message_id, user_id, emoji")
    .in("message_id", messageIds);
  return (data ?? []) as unknown as MessageReaction[];
}
