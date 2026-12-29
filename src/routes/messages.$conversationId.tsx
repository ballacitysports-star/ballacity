import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useStickToBottom } from "@/hooks/use-stick-to-bottom";
import { useVisualViewport } from "@/hooks/use-visual-viewport";
import {
  ATTACHMENT_ACCEPT,
  ATTACHMENT_REFUSAL_MESSAGES,
} from "@/lib/message-attachment-validation";
import { pageHead } from "@/lib/seo";
import { describeMessagingError } from "@/lib/minor-messaging";
import { errorText, userErrorMessage } from "@/lib/user-error";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Send,
  Paperclip,
  X,
  Loader2,
  RotateCw,
  Smile,
  Reply,
  Trash2,
  Check,
  Flag,
  MoreVertical,
} from "lucide-react";
import { ReportDialog } from "@/components/ReportDialog";
import { ThreadSafetyDialog } from "@/components/messages/ThreadSafetyDialog";
import {
  MessageRequestBanner,
  MessageRequestSenderNote,
} from "@/components/messages/MessageRequestNotice";
import { SeenAsNotice } from "@/components/profile/SeenAsNotice";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { useMyChildStatus } from "@/lib/child-safety";
import { useBlock } from "@/lib/moderation";
import {
  getConversationOther,
  compareMessages,
  listMessagePage,
  listMessagesByIds,
  listMessagesFrom,
  upsertMessages,
  markConversationRead,
  sendMessage,
  uploadMessageAttachment,
  discardMessageAttachment,
  unsendMessage,
  acceptConversation,
  declineConversation,
  addReaction,
  removeReaction,
  listReactionsFor,
  REACTION_EMOJIS,
  type Message,
  type MessageReaction,
} from "@/lib/messages";
import { idParts } from "@/lib/read-by-ids";
import { compressImageForUpload } from "@/lib/image-compress";
import {
  createAttachmentUploader,
  IDLE_UPLOADER,
  isAbortError,
  type AttachmentUploader,
  type UploaderState,
} from "@/lib/attachment-uploader";
import { MessageAttachment } from "@/components/MessageAttachment";
import { UserAvatar, UserAvatarById } from "@/components/UserAvatar";
import { usePrefetchUserAvatars } from "@/lib/user-avatars";
import {
  composerState,
  mergeAccepted,
  readAcceptedBy,
  requestArrivedFirst,
  threadRequestView,
  type ThreadProblem,
} from "@/lib/message-request";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import { READ_RETRY_FIRST_MS, nextReadRetryPause } from "@/lib/read-retry";
import { useAuthSearchHere } from "@/lib/auth-return";

/**
 * The sentences sendMessage and uploadMessageAttachment (src/lib/messages.ts) throw themselves, and the attachment
 * refusals of attachmentProblem and finalizeMessageAttachment that the upload passes on. They tell the sender what to
 * do, so a failed send shows them as they are; anything else goes through describeMessagingError, which never shows
 * raw database text (WP 4.0).
 */
const OWN_SEND_ERRORS: ReadonlySet<string> = new Set([
  "Sign in to send messages.",
  "Sign in to send attachments.",
  ...ATTACHMENT_REFUSAL_MESSAGES,
]);

function ownSendError(e: unknown): string | undefined {
  const text = e instanceof Error ? errorText(e) : undefined;
  return text && OWN_SEND_ERRORS.has(text) ? text : undefined;
}

export const Route = createFileRoute("/messages/$conversationId")({
  // Another chat is another page. Without this the router keeps ThreadPage when only the conversation changes (the
  // "Open" action of a message toast, from inside a chat), and a send or an Accept still out for the chat just left
  // would land in the next one: there, a message of mine or my name among those who agreed is what unlocks a
  // request, and the page is the only thing that keeps Accept and Decline in front of a reply. What was open or
  // typed would carry over too: the reply in progress, an open report, menu or selection, and the text in the box.
  // A message sent then would say it answers a message of the other chat.
  remountDeps: ({ params }) => params.conversationId,
  head: () =>
    pageHead({
      title: "Chat — BallaCity",
      description: "A private BallaCity conversation.",
      noindex: true,
    }),
  // `draft` pre-fills the composer (e.g. a host nudging a player from the game
  // roster). It is never sent automatically — the user still taps Send.
  validateSearch: (s: Record<string, unknown>): { draft?: string } =>
    typeof s.draft === "string" && s.draft.trim() ? { draft: s.draft.slice(0, 1000) } : {},
  component: ThreadPage,
});

type Other = {
  user_id: string;
  display_name: string;
  /** False when `display_name` is only the placeholder shown for a profile this member cannot read. */
  named?: boolean;
  avatar_initials: string | null;
  avatar_url: string | null;
};

function ThreadPage() {
  const { conversationId } = Route.useParams();
  const { draft } = Route.useSearch();
  const navigate = useNavigate();
  const { user, loading } = useAuth();
  const authSearch = useAuthSearchHere();
  const { can: canChildFeature } = useMyChildStatus();
  const messagingDecision = canChildFeature("direct_messaging");
  const [msgs, setMsgs] = useState<Message[]>([]);
  // Messages a loaded reply answers that are not loaded themselves (further back).
  const [quoted, setQuoted] = useState<Message[]>([]);
  // Whether the thread goes further back than what is loaded, and where loading more of it stands.
  const [earlier, setEarlier] = useState<"none" | "more" | "loading" | "failed">("none");
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  const [other, setOther] = useState<Other | null>(null);
  // Who has agreed to this conversation; null until it has been read. Whether this is a message request for me is
  // worked out from it and from the messages on screen (threadRequestView), so a first message that arrives while
  // the chat is open turns it into one.
  const [acceptedBy, setAcceptedBy] = useState<string[] | null>(null);
  // Why the thread cannot be used, when it cannot: a read that failed before anything was read, or a conversation
  // this member is no longer in. Neither may look like a chat that is ready to write in.
  const [problem, setProblem] = useState<ThreadProblem>(null);
  // True once this page has been left, for what must not happen from a chat nobody is looking at any more.
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);
  // "Try again" was tapped and its read has not answered yet.
  const [retrying, setRetrying] = useState(false);
  const [text, setText] = useState(draft ?? "");
  const [sending, setSending] = useState(false);
  // The picked attachment and its background upload; see attachment-uploader.
  const [attach, setAttach] = useState<UploaderState>(IDLE_UPLOADER);
  const pendingFile = attach.file;
  const preparing = attach.phase === "preparing";
  const uploading = preparing || attach.phase === "uploading";
  const uploadPct = attach.pct;
  const uploadError = attach.phase === "failed" ? attach.error : null;
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [reactPickerFor, setReactPickerFor] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [reportMsg, setReportMsg] = useState<Message | null>(null);
  const [safetyOpen, setSafetyOpen] = useState(false);
  // Tapping a message reveals its actions: a phone has no hover to do it.
  const [selectedMsg, setSelectedMsg] = useState<string | null>(null);
  const [otherTyping, setOtherTyping] = useState(false);
  const [otherPresent, setOtherPresent] = useState(false);
  const uploaderRef = useRef<AttachmentUploader | null>(null);
  const sendingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { ref: scrollRef, pinNow } = useStickToBottom();
  // What the load effect below can be asked to do while its thread is on screen.
  const threadRef = useRef<{
    loadEarlier: () => void;
    loadQuoted: (ids: string[]) => void;
    catchUp: () => void;
    tryAgain: () => void;
  }>(null);
  const firstRowRef = useRef<HTMLDivElement>(null);
  // Where the first row shown stood just before earlier ones were added above it.
  const heldRowRef = useRef<{ row: HTMLDivElement; top: number } | null>(null);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTypingRef = useRef(false);

  // One uploader per thread: a picked file's storage path embeds the
  // conversation id, so it cannot follow the sender into another thread.
  // Leaving stops any upload and removes a file that was never sent.
  useEffect(() => {
    const uploader = createAttachmentUploader(
      {
        compress: compressImageForUpload,
        upload: (file, opts) => uploadMessageAttachment(conversationId, file, opts),
        discard: discardMessageAttachment,
      },
      setAttach,
    );
    uploaderRef.current = uploader;
    return () => {
      uploader.dispose();
      uploaderRef.current = null;
      setAttach(IDLE_UPLOADER);
    };
  }, [conversationId]);

  const msgById = useMemo(() => {
    const m = new Map<string, Message>();
    for (const x of quoted) m.set(x.id, x);
    for (const x of msgs) m.set(x.id, x);
    return m;
  }, [msgs, quoted]);

  // Sender avatars for the whole loaded thread, warmed before rows scroll in.
  const senderIds = useMemo(() => Array.from(new Set(msgs.map((m) => m.sender_id))), [msgs]);
  usePrefetchUserAvatars(senderIds);

  const reactionsByMsg = useMemo(() => {
    const m = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const arr = m.get(r.message_id) ?? [];
      arr.push(r);
      m.set(r.message_id, arr);
    }
    return m;
  }, [reactions]);

  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    // Each conversation is a page of its own (remountDeps on the route), so on one page this runs again only when
    // the signed-in member changes. What the page held for the member before must not linger then: loads merge
    // messages by id, they are shown before who the thread is with has been read, and who has agreed is only ever
    // added to.
    setMsgs([]);
    setQuoted([]);
    setEarlier("none");
    setOther(null);
    setAcceptedBy(null);
    setProblem(null);
    setRetrying(false);
    // Reaction reads, numbered as they are sent. The one on mount, the one on
    // each SUBSCRIBED and the one for earlier messages can be out at once and
    // answer in either order, and each replaces what is shown for the messages
    // it asked about: an older answer must not replace a newer one. A part that
    // fails leaves what is shown for its messages as it is.
    let reactionReadsSent = 0;
    const newestReactionReadApplied = new Map<string, number>();
    const loadReactions = async (ids: string[]) => {
      const readNo = ++reactionReadsSent;
      await Promise.all(
        idParts(ids).map(async (part) => {
          const r = await listReactionsFor(part).catch(() => null);
          if (cancelled || !r) return;
          const answered = new Set(
            part.filter((id) => readNo > (newestReactionReadApplied.get(id) ?? 0)),
          );
          for (const id of answered) newestReactionReadApplied.set(id, readNo);
          setReactions((prev) => [
            ...prev.filter((x) => !answered.has(x.message_id)),
            ...r.filter((x) => answered.has(x.message_id)),
          ]);
        }),
      );
    };
    // Messages edited, unsent or marked read, as they arrive. A read that was
    // already out may have been answered from before one of them, so a change
    // that arrived after the read was sent wins over the read's copy.
    let changesSeen = 0;
    const changes = new Map<string, { no: number; row: Message }>();
    const keepChanges = (rows: Message[], since: number) =>
      rows.map((m) => {
        const change = changes.get(m.id);
        return change && change.no > since ? change.row : m;
      });
    // The stretch of the thread the reads have loaded, with nothing missing in
    // between. Messages that only arrived as events do not count: one before
    // them may have been missed.
    let loaded: { from: Message; to: Message } | null = null;
    /** What to show of a newest page; null when messages between it and the loaded stretch are missing. */
    const fitNewest = (page: Awaited<ReturnType<typeof listMessagePage>>): Message[] | null => {
      const first = page.messages[0];
      if (!first) return [];
      if (!loaded) {
        loaded = { from: first, to: first };
        setEarlier(page.hasEarlier ? "more" : "none");
        // Messages that arrived as events before this page may have others missing
        // between them and it. They come back with the earlier ones.
        if (page.hasEarlier) setMsgs((prev) => prev.filter((m) => compareMessages(m, first) >= 0));
        return page.messages;
      }
      // The load on mount and the first catch-up can both be out, and this one
      // answered second. What it has from before the stretch waits for its page.
      const { from, to } = loaded;
      if (page.hasEarlier && compareMessages(first, to) > 0) return null;
      return page.messages.filter((m) => compareMessages(m, from) >= 0);
    };
    /** The newest page as the thread opens; after that everything from the oldest loaded message on. */
    const readMessages = async (): Promise<Message[]> => {
      const since = changesSeen;
      const read = loaded
        ? await listMessagesFrom(conversationId, loaded.from)
        : await listMessagePage(conversationId);
      if (cancelled) return [];
      const rows = Array.isArray(read) ? read : fitNewest(read);
      if (!rows) return readMessages();
      const last: Message | undefined = rows[rows.length - 1];
      if (loaded && last && compareMessages(last, loaded.to) > 0) loaded.to = last;
      return keepChanges(rows, since);
    };
    let earlierOut = false;
    const loadEarlier = async () => {
      if (!loaded || earlierOut) return;
      earlierOut = true;
      setEarlier("loading");
      const since = changesSeen;
      try {
        const page = await listMessagePage(conversationId, loaded.from);
        if (cancelled) return;
        const m = keepChanges(page.messages, since);
        if (m[0]) {
          loaded.from = m[0];
          const row = firstRowRef.current;
          if (row) heldRowRef.current = { row, top: row.getBoundingClientRect().top };
          setMsgs((prev) => upsertMessages(prev, m));
        }
        setEarlier(page.hasEarlier ? "more" : "none");
        void loadReactions(m.map((x) => x.id));
      } catch {
        if (!cancelled) setEarlier("failed");
      } finally {
        earlierOut = false;
      }
    };
    const quotedIds = new Set<string>();
    // Asked for again with the next change of the thread, not straight away.
    const failedQuotedIds = new Set<string>();
    const loadQuoted = async (ids: string[]) => {
      for (const id of ids) {
        quotedIds.add(id);
        failedQuotedIds.delete(id);
      }
      const since = changesSeen;
      try {
        const m = await listMessagesByIds(conversationId, ids);
        if (!cancelled) setQuoted((prev) => upsertMessages(prev, keepChanges(m, since)));
      } catch {
        for (const id of ids) failedQuotedIds.add(id);
      }
    };
    // Who the thread is with is read until it is known, then kept: a load that failed on mount must not leave the
    // person who received a request without "Report or block", which needs to know who to report.
    let otherKnown = false;
    // Whether who agreed has been read at all. Until then the thread is not known, whatever arrives live.
    let agreedRead = false;
    // One reading of the thread: its messages, who has agreed to it and, until known, who it is with. Null when
    // this thread has been left meanwhile. `onShown` runs as the messages go on screen, before the other two reads
    // have answered.
    const readThread = async (onShown: () => void): Promise<Message[] | null> => {
      const showMessages = async () => {
        const m = await readMessages();
        if (cancelled) return null;
        // Merged by id rather than replaced: a realtime message can land while
        // this fetch is in flight, and one that also arrived as an event shows
        // once. Not held back for the other two reads: an edit or unsend that
        // arrives meanwhile would be overwritten by the older copy.
        setMsgs((prev) => upsertMessages(prev, m));
        onShown();
        void loadQuoted([...quotedIds]);
        return m;
      };
      const [m, accepted, o] = await Promise.all([
        showMessages(),
        readAcceptedBy(conversationId),
        otherKnown ? null : getConversationOther(conversationId),
      ]);
      // What follows waits for the messages: who has agreed, without them, would make a request look like an empty
      // chat that is ready to write in.
      if (!m || cancelled) return null;
      // Two reads can be out at once and answer in either order. One that could not read the name never replaces
      // one that did.
      if (o && (o.profileRead || !otherKnown)) {
        // A name that could not be read just now is asked for again; who it is, is already enough to report.
        otherKnown = o.profileRead;
        setOther(o);
      }
      if (accepted !== null) agreedRead = true;
      // Also an Accept made elsewhere, and what a load that failed on mount never read.
      setAcceptedBy((prev) => mergeAccepted(prev, accepted));
      // A conversation that cannot be read is one this member is not in: that is not a failed load.
      setProblem(accepted === null ? "gone" : null);
      return m;
    };

    // A catch-up that failed leaves messages unread that no event will bring.
    let missed = false;
    // Catch-ups, numbered as they start, and the newest one whose reading of
    // the thread has answered.
    let catchUps = 0;
    let caughtUp = 0;
    // Marking the thread read marks every message of it, also ones that are not
    // on screen. So it waits for the newest catch-up: while that read is out or
    // has failed, messages may be missing. An older read still out does not hold
    // it back: the newest one read everything that one asked for.
    const markRead = () => {
      if (caughtUp === catchUps) void markConversationRead(conversationId);
    };
    // After a catch-up that failed, the next one starts by itself after this
    // pause. It grows with each failure in a row.
    let retryPause = READ_RETRY_FIRST_MS;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // The load as the chat opens and "Try again" are catch-ups as well, under
    // the same rules. The member is waiting for those two, so a failure is said
    // (`aloud`); any other catch-up fails without a word and is tried again.
    const catchUp = async (aloud = false) => {
      const no = ++catchUps;
      missed = false;
      clearTimeout(retryTimer);
      try {
        const m = await readThread(() => {
          // The mark follows the messages, not the two other reads of the thread: one of those that is slow would
          // hold it back with every message on screen, or let it cover a message that came in the meantime.
          // An older catch-up may answer after a newer one that failed: no reason
          // to mark the thread read.
          caughtUp = Math.max(caughtUp, no);
          markRead();
        });
        if (!m) return;
        retryPause = READ_RETRY_FIRST_MS;
        // The channel keeps reactions fresh too, so a gap missed them as well.
        if (m.length) await loadReactions(m.map((x) => x.id));
      } catch (e: unknown) {
        if (cancelled) return;
        if (aloud) {
          // Only says so above the box while the thread has never been read (see composerState).
          setProblem((prev) => prev ?? "failed");
          toast.error(userErrorMessage(e, "Couldn't load this conversation. Please try again."));
        }
        // The next message that arrives, a rejoin or a return to the tab asks again.
        missed = true;
        // So does a pause, or a message on screen would stay unread until one
        // of those. Not while the tab is hidden: the return to it asks.
        clearTimeout(retryTimer);
        if (document.visibilityState === "hidden") return;
        retryTimer = setTimeout(() => void catchUp(), retryPause);
        retryPause = nextReadRetryPause(retryPause);
      }
    };
    threadRef.current = {
      loadEarlier: () => void loadEarlier(),
      loadQuoted: (ids) =>
        void loadQuoted(ids.filter((id) => !quotedIds.has(id) || failedQuotedIds.has(id))),
      catchUp: () => void catchUp(),
      tryAgain: () => {
        setRetrying(true);
        void catchUp(true).finally(() => {
          if (!cancelled) setRetrying(false);
        });
      },
    };
    void catchUp(true);

    // A live event on a thread that could not be read says it can be reached now: read it, so the line about the
    // failed load gives way to the thread itself.
    const readIfNeverRead = () => {
      if (!agreedRead) void catchUp();
    };

    // liveChannel adds wait next to the presence key. Presence and typing
    // then start only once the message stream is live, a few seconds later
    // than before on a slow join.
    const channel = liveChannel(`thread-${conversationId}`, {
      config: { presence: { key: user.id } },
    });
    channelRef.current = channel;

    channel
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const added = payload.new as Message;
          // The sender's own message is added when it is saved, and then
          // arrives here again as the realtime echo.
          setMsgs((prev) =>
            prev.some((x) => x.id === added.id) ? prev : upsertMessages(prev, [added]),
          );
          // Messages before this one may be missing: read again, and leave marking
          // the thread read to that read, once they are on screen. The same goes
          // for a thread that was never read, so that read starts before markRead.
          if (missed) void catchUp();
          else {
            readIfNeverRead();
            markRead();
          }
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const updated = payload.new as Message;
          changesSeen += 1;
          changes.set(updated.id, { no: changesSeen, row: updated });
          const change = (prev: Message[]) => prev.map((m) => (m.id === updated.id ? updated : m));
          setMsgs(change);
          setQuoted(change);
        },
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "message_reactions" },
        (payload) => {
          const r = payload.new as MessageReaction;
          setReactions((prev) =>
            prev.some(
              (x) =>
                x.message_id === r.message_id && x.user_id === r.user_id && x.emoji === r.emoji,
            )
              ? prev
              : [...prev, r],
          );
        },
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "message_reactions" },
        (payload) => {
          const r = payload.old as MessageReaction;
          setReactions((prev) =>
            prev.filter(
              (x) =>
                !(x.message_id === r.message_id && x.user_id === r.user_id && x.emoji === r.emoji),
            ),
          );
        },
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "conversations",
          filter: `id=eq.${conversationId}`,
        },
        (payload) => {
          // The other person accepting (or my own Accept on another device). Added only to a list that was read:
          // on its own this event must not make a thread that failed to load look read, with its messages missing
          // and nothing saying so.
          const next = (payload.new as { accepted_by?: string[] | null }).accepted_by;
          setAcceptedBy((prev) => (prev === null ? prev : mergeAccepted(prev, next)));
          readIfNeverRead();
        },
      )
      .on("presence", { event: "sync" }, () => {
        const state = channel.presenceState() as Record<string, Array<{ typing?: boolean }>>;
        const otherKeys = Object.keys(state).filter((k) => k !== user.id);
        setOtherPresent(otherKeys.length > 0);
        const typing = otherKeys.some((k) => state[k]?.some((s) => s.typing));
        setOtherTyping(typing);
      })
      .subscribe(
        onLive(() => {
          if (cancelled) return;
          // Fetch on every SUBSCRIBED, the first included: the load on mount
          // may have been answered before changes were live, and after a drop
          // (a locked phone, a network change) anything sent in the gap never
          // arrived as an event. Started before track so a slow presence reply
          // cannot hold it back.
          void catchUp();
          void channel.track({ typing: false, at: Date.now() });
        }),
      );

    // Coming back to the tab is the other moment events may have been missed.
    const onVisible = () => {
      if (document.visibilityState === "visible") void catchUp();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      threadRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(retryTimer);
      if (typingTimer.current) clearTimeout(typingTimer.current);
      supabase.removeChannel(channel);
      channelRef.current = null;
    };
  }, [conversationId, user?.id, loading]);

  // A reply says what it answers, also when that is further back than what is loaded.
  const unloadedQuotes = useMemo(
    () =>
      Array.from(
        new Set(
          msgs.flatMap((m) => (m.reply_to_id && !msgById.has(m.reply_to_id) ? m.reply_to_id : [])),
        ),
      ),
    [msgs, msgById],
  );
  useEffect(() => {
    if (unloadedQuotes.length) threadRef.current?.loadQuoted(unloadedQuotes);
  }, [unloadedQuotes]);

  // Earlier messages were added above: keep the row the reader was at where it was.
  useLayoutEffect(() => {
    const held = heldRowRef.current;
    heldRowRef.current = null;
    const scroller = held?.row.parentElement;
    if (scroller) scroller.scrollTop += held.row.getBoundingClientRect().top - held.top;
  }, [msgs]);

  // The list stays pinned to the newest message on its own (useStickToBottom);
  // a new message of mine always brings it to the bottom. Earlier messages
  // added above are not one.
  const newest: Message | undefined = msgs[msgs.length - 1];
  const newestMine = newest?.sender_id === user?.id ? newest?.id : undefined;
  useEffect(() => {
    if (newestMine) pinNow();
  }, [newestMine, pinNow]);

  const setTypingState = (typing: boolean) => {
    if (isTypingRef.current === typing) return;
    isTypingRef.current = typing;
    channelRef.current?.track({ typing, at: Date.now() });
  };

  // The draft lives in component state once loaded; drop it from the URL so a
  // refresh after sending doesn't pre-fill the same message again.
  useEffect(() => {
    if (!draft) return;
    navigate({
      to: "/messages/$conversationId",
      params: { conversationId },
      search: {},
      replace: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTextChange = (v: string) => {
    setText(v);
    setTypingState(true);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setTypingState(false), 2500);
  };

  const viewport = useVisualViewport();
  const requestView = useMemo(
    () => threadRequestView({ me: user?.id, acceptedBy, messages: msgs }),
    [user?.id, acceptedBy, msgs],
  );
  // The newest of it, for a send that waits on an upload: what was true when Send was tapped may not be by then.
  const latestRequestView = useRef(requestView);
  latestRequestView.current = requestView;
  // Only a name this member can already read. A hidden profile shows as "Player" here on purpose, so the request
  // notices stay neutral for it and never reveal the name.
  const otherName = other?.named ? other.display_name : null;
  // The same read the report-or-block dialog makes, so blocking there is known here at once.
  const blockedByMe = useBlock(other?.user_id ?? "").blocked;
  const composer = useMemo(
    () =>
      composerState({
        view: requestView,
        problem,
        messagingAllowed: messagingDecision.allowed,
        blockedByMe,
      }),
    [requestView, problem, messagingDecision.allowed, blockedByMe],
  );
  // Before a first message that will arrive as a request: the sender is told how the other person will see them.
  const tellsHowSeen = composer.notice === "sender-note" && requestView.opening;
  // The header when nobody can be named. "Player" for a thread that was read and has nobody else in it, the name
  // the inbox gives it: after a decline the other person is gone from the conversation, and the sender's screen
  // must not say so. "Chat" where there is no thread to show, and "Loading…" only while a read is out.
  const titleWithoutName =
    problem === "gone"
      ? "Chat"
      : requestView.ready
        ? "Player"
        : problem === "failed" && !retrying
          ? "Chat"
          : "Loading…";
  const lastSeenId = useMemo(() => {
    if (!user) return null;
    const mine = msgs.filter((m) => m.sender_id === user.id && m.read_at);
    return mine.length ? mine[mine.length - 1].id : null;
  }, [msgs, user?.id]);

  if (!loading && !user) {
    return (
      <div className="page-shell-narrow pt-10 text-center text-sm">
        <Link to="/auth" search={authSearch} className="text-lime font-bold">
          Sign in to view this chat
        </Link>
      </div>
    );
  }

  // Can anything be sent from this thread right now? In a message request,
  // before the thread's state is known, in a conversation this member has
  // left, or while a guardian's approval is pending, it cannot — so a picked
  // file waits for Send there instead of uploading something that may never go out.
  const canSendNow = composer.canSend;

  const onPickFile = (file: File | null) => {
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) {
      toast.error("Max attachment size is 20MB.");
      return;
    }
    // A finished upload is being turned into a message; swapping the file now
    // would delete the one that message points at.
    if (sendingRef.current && !uploading) return;
    // Start uploading straight away so the transfer overlaps with typing and
    // Send has little or nothing left to wait for.
    uploaderRef.current?.pick(file, canSendNow);
  };

  const cancelUpload = () => uploaderRef.current?.cancel();

  const clearPending = () => {
    if (sendingRef.current && !uploading) return;
    uploaderRef.current?.clear();
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const retryUpload = () => uploaderRef.current?.retry();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Enter can fire again while the first send is still going; the Send
    // button is disabled by then, the key is not.
    if (sendingRef.current) return;
    const uploader = uploaderRef.current;
    if (!uploader) return;
    if (!text.trim() && !pendingFile) return;
    if (!messagingDecision.allowed) {
      toast.error(
        messagingDecision.reason || "A parent or guardian must approve this account first.",
      );
      return;
    }
    // Nothing goes out before the thread's state is known, from a request
    // that has not been accepted, or into a conversation this member has left
    // (composerState). Enter reaches here even when Send is greyed out.
    if (!composer.canSend) return;
    sendingRef.current = true;
    setSending(true);
    try {
      // Usually already uploaded while the sender was typing; otherwise this
      // waits for the upload in progress, or starts one.
      const attachment = await uploader.ensure();
      // As it is now, not as it was when Send was tapped: the other person's message may have arrived during the
      // upload and been accepted, and then this is an ordinary reply.
      if (latestRequestView.current.opening) {
        // My first message here. The other person may have written since this
        // box opened (their message can arrive after the tap, or while a file
        // was uploading), and sending now would accept their request without
        // ever showing it. Read the thread once more and let the request show.
        // Its newest page is enough: whatever they wrote is new here.
        const { messages: latest } = await listMessagePage(conversationId);
        if (requestArrivedFirst(latest, user?.id)) {
          // On screen at once, like a message that arrives live. The catch-up fills in what may be missing before
          // it, and whether the thread goes further back.
          setMsgs((prev) => upsertMessages(prev, latest));
          threadRef.current?.catchUp();
          toast.message(
            `${otherName ?? "They"} just sent you a message request. Accept it to reply.`,
          );
          return;
        }
      }
      const sent = await sendMessage(conversationId, text, attachment, {
        replyToId: replyTo?.id ?? null,
      });
      uploader.release();
      // Show it now; the realtime echo of the same row is ignored by id.
      if (sent) setMsgs((prev) => upsertMessages(prev, [sent]));
      setText("");
      setReplyTo(null);
      setTypingState(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (e: unknown) {
      if (isAbortError(e)) {
        toast.message("Upload cancelled");
      } else {
        // A minor-messaging refusal at send time carries a reason code;
        // never show the raw sentinel. A failed upload also shows on the
        // attachment itself, with a retry.
        toast.error(
          ownSendError(e) ??
            describeMessagingError(e, "Couldn't send your message. Please try again.", "chat"),
        );
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const toggleReaction = async (messageId: string, emoji: string) => {
    if (!user) return;
    const mine = reactionsByMsg
      .get(messageId)
      ?.some((r) => r.user_id === user.id && r.emoji === emoji);
    setReactPickerFor(null);
    try {
      if (mine) await removeReaction(messageId, emoji);
      else await addReaction(messageId, emoji);
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't add that reaction. Please try again."));
    }
  };

  const handleUnsend = async (id: string) => {
    setMenuFor(null);
    try {
      await unsendMessage(id);
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't unsend that message. Please try again."));
    }
  };

  const handleAccept = async () => {
    try {
      await acceptConversation(conversationId);
      setAcceptedBy((prev) => mergeAccepted(prev, user ? [user.id] : []));
      toast.success("Message request accepted");
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't accept this message request. Please try again."));
    }
  };

  const handleDecline = async () => {
    try {
      await declineConversation(conversationId);
      // Not history.back(): declining leaves the thread, so this route no
      // longer loads for you, and arriving here from a notification or a
      // shared link means there is nothing behind you to go back to. Send
      // people to the inbox, which always exists. Not someone who has gone elsewhere meanwhile: they stay there.
      if (leftRef.current) return;
      await navigate({ to: "/messages", replace: true });
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't decline this message request. Please try again."));
    }
  };

  return (
    <div
      className="fixed inset-x-0 top-0 flex h-dvh flex-col bg-background"
      // Sized to what the keyboard leaves visible, so the message box sits on it.
      style={
        viewport
          ? { height: viewport.height, transform: `translateY(${viewport.offsetTop}px)` }
          : undefined
      }
    >
      <header className="flex items-center gap-3 border-b border-border bg-background px-3 pb-2 pt-[max(env(safe-area-inset-top),0.5rem)] shrink-0">
        <Link
          to="/messages"
          aria-label="Back to inbox"
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        {other?.user_id ? (
          <Link
            to="/players/$userId"
            params={{ userId: other.user_id }}
            aria-label={`View ${other.display_name}'s profile`}
            className="relative"
          >
            <UserAvatarById
              userId={other.user_id}
              avatarUrl={other.avatar_url}
              initials={other.avatar_initials}
              name={other.display_name}
              size="md"
              rounded="square"
            />
            {otherPresent && (
              <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full bg-lime ring-2 ring-background" />
            )}
          </Link>
        ) : (
          <UserAvatar
            avatarUrl={other?.avatar_url}
            initials={other?.avatar_initials}
            name={other?.display_name}
            size="md"
            rounded="square"
          />
        )}

        <div className="flex-1 min-w-0">
          {other?.user_id ? (
            <Link
              to="/players/$userId"
              params={{ userId: other.user_id }}
              className="font-semibold text-sm truncate hover:text-lime hover:underline block"
            >
              {other.display_name}
            </Link>
          ) : (
            <div className="font-semibold text-sm truncate">
              {other?.display_name ?? titleWithoutName}
            </div>
          )}
          <div className="text-[10px] text-muted-foreground">
            {otherPresent ? "Active now" : "Offline"}
          </div>
        </div>
        {other?.user_id && (
          <button
            type="button"
            onClick={() => setSafetyOpen(true)}
            aria-label={`Report or block ${other.display_name}`}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-full hover:bg-surface"
          >
            <MoreVertical className="h-5 w-5" aria-hidden />
          </button>
        )}
      </header>

      {other?.user_id && (
        <ThreadSafetyDialog
          open={safetyOpen}
          onOpenChange={setSafetyOpen}
          userId={other.user_id}
          displayName={other.display_name}
          conversationId={conversationId}
        />
      )}

      {/* Only the person who received a first message decides on it. */}
      {requestView.isRequest && problem !== "gone" && (
        <MessageRequestBanner
          onReport={other?.user_id ? () => setSafetyOpen(true) : undefined}
          onDecline={handleDecline}
          onAccept={handleAccept}
        />
      )}

      {reportMsg && (
        <ReportDialog
          open={!!reportMsg}
          onOpenChange={(v) => !v && setReportMsg(null)}
          subjectType="message"
          reportedId={reportMsg.sender_id}
          subjectLabel={other?.display_name ?? "this message"}
          conversationId={conversationId}
          messageId={reportMsg.id}
        />
      )}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 space-y-3">
        {msgs.length > 0 && earlier !== "none" && (
          <div className="text-center">
            {earlier === "failed" && (
              <p role="alert" className="mb-2 text-xs text-muted-foreground">
                Couldn't load earlier messages.
              </p>
            )}
            <button
              type="button"
              onClick={() => threadRef.current?.loadEarlier()}
              disabled={earlier === "loading"}
              className="min-h-11 rounded-full border border-border bg-surface px-4 text-xs font-semibold disabled:opacity-60"
            >
              {earlier === "loading"
                ? "Loading…"
                : earlier === "failed"
                  ? "Try again"
                  : "Earlier messages"}
            </button>
          </div>
        )}
        {msgs.length === 0 ? (
          // Only a thread that was read and can be written in is "no messages yet": not one still loading, one
          // that failed to load, or one this member is no longer in.
          composer.canSend ? (
            <>
              <p className="mt-10 text-center text-sm text-muted-foreground">
                No messages yet — say hi 👋
              </p>
              {tellsHowSeen && <SeenAsNotice context="message" className="mt-4" />}
            </>
          ) : null
        ) : (
          msgs.map((m, i) => {
            const mine = m.sender_id === user?.id;
            const parent = m.reply_to_id ? msgById.get(m.reply_to_id) : null;
            const isDeleted = !!m.deleted_at;
            const rxs = reactionsByMsg.get(m.id) ?? [];
            const rxByEmoji = rxs.reduce<Record<string, MessageReaction[]>>((acc, r) => {
              (acc[r.emoji] ||= []).push(r);
              return acc;
            }, {});

            return (
              <div
                key={m.id}
                ref={i === 0 ? firstRowRef : undefined}
                className={`flex items-end gap-2 ${mine ? "justify-end" : "justify-start"}`}
              >
                {!mine && (
                  <Link
                    to="/players/$userId"
                    params={{ userId: m.sender_id }}
                    aria-label={`View ${other?.display_name ?? "player"}'s profile`}
                    className="shrink-0 self-end"
                  >
                    <UserAvatarById
                      userId={m.sender_id}
                      avatarUrl={other?.avatar_url}
                      initials={other?.avatar_initials}
                      name={other?.display_name}
                      size="sm"
                    />
                  </Link>
                )}
                <div className="max-w-[78%] group relative">
                  {parent && (
                    <div
                      className={`mb-1 text-[11px] rounded-lg px-2.5 py-1.5 border-l-2 ${
                        mine ? "border-lime bg-surface/60 mr-1" : "border-border bg-surface/60 ml-1"
                      }`}
                    >
                      <div className="opacity-70 mb-0.5">
                        Replying to {parent.sender_id === user?.id ? "you" : other?.display_name}
                      </div>
                      <div className="opacity-80 truncate">
                        {parent.deleted_at
                          ? "Unsent message"
                          : parent.body ||
                            (parent.attachment_name ? `📎 ${parent.attachment_name}` : "")}
                      </div>
                    </div>
                  )}

                  <div className="flex items-end gap-1">
                    {mine && !isDeleted && (
                      <div
                        className={`flex gap-1 transition-opacity ${
                          selectedMsg === m.id
                            ? "opacity-100"
                            : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
                        }`}
                      >
                        <button
                          onClick={() => setReplyTo(m)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="Reply"
                        >
                          <Reply className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => setReactPickerFor(reactPickerFor === m.id ? null : m.id)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="React"
                        >
                          <Smile className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => setMenuFor(menuFor === m.id ? null : m.id)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="Unsend message"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    <div
                      onClick={() =>
                        !isDeleted && setSelectedMsg(selectedMsg === m.id ? null : m.id)
                      }
                      onDoubleClick={() => !isDeleted && toggleReaction(m.id, "❤️")}
                      // The flattened corner (bottom-right on your own message,
                      // bottom-left on theirs) means sent and received still read
                      // apart in high-contrast or greyscale, not by colour alone.
                      className={`space-y-2 rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                        isDeleted
                          ? "bg-surface/40 border border-dashed border-border text-muted-foreground italic"
                          : mine
                            ? "rounded-br-md bg-lime-gradient text-primary-foreground"
                            : "rounded-bl-md bg-surface border border-border"
                      }`}
                    >
                      {isDeleted ? (
                        <div>{mine ? "You unsent a message" : "Message unsent"}</div>
                      ) : (
                        <>
                          {m.attachment_path && (
                            <MessageAttachment
                              path={m.attachment_path}
                              type={m.attachment_type}
                              name={m.attachment_name}
                              size={m.attachment_size}
                              mine={mine}
                            />
                          )}
                          {m.body && (
                            <div className="whitespace-pre-wrap break-words">{m.body}</div>
                          )}
                        </>
                      )}
                    </div>

                    {!mine && !isDeleted && (
                      <div
                        className={`flex gap-1 transition-opacity ${
                          selectedMsg === m.id
                            ? "opacity-100"
                            : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
                        }`}
                      >
                        <button
                          onClick={() => setReactPickerFor(reactPickerFor === m.id ? null : m.id)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="React"
                        >
                          <Smile className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => setReplyTo(m)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="Reply"
                        >
                          <Reply className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => setReportMsg(m)}
                          className="grid h-8 w-8 place-items-center rounded-full hover:bg-surface"
                          aria-label="Report message"
                        >
                          <Flag className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {reactPickerFor === m.id && (
                    <div
                      className={`mt-1 flex gap-0.5 rounded-full border border-border bg-background px-1.5 py-1 shadow-lg w-fit ${mine ? "ml-auto" : ""}`}
                    >
                      {REACTION_EMOJIS.map((e) => (
                        <button
                          key={e}
                          onClick={() => toggleReaction(m.id, e)}
                          className="h-8 w-8 text-lg hover:scale-125 transition-transform"
                        >
                          {e}
                        </button>
                      ))}
                    </div>
                  )}

                  {menuFor === m.id && mine && !isDeleted && (
                    <div
                      className={`mt-1 rounded-xl border border-border bg-background shadow-lg overflow-hidden w-fit ${mine ? "ml-auto" : ""}`}
                    >
                      <button
                        onClick={() => handleUnsend(m.id)}
                        className="flex items-center gap-2 px-3 py-2 text-xs font-semibold text-coral hover:bg-surface w-full"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Unsend
                      </button>
                    </div>
                  )}

                  {Object.keys(rxByEmoji).length > 0 && (
                    <div className={`mt-1 flex gap-1 flex-wrap ${mine ? "justify-end" : ""}`}>
                      {Object.entries(rxByEmoji).map(([emoji, list]) => {
                        const mineRx = list.some((r) => r.user_id === user?.id);
                        return (
                          <button
                            key={emoji}
                            onClick={() => toggleReaction(m.id, emoji)}
                            className={`flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] ${
                              mineRx ? "border-lime bg-lime/10" : "border-border bg-surface"
                            }`}
                          >
                            <span>{emoji}</span>
                            <span className="tabular-nums">{list.length}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div
                    className={`text-[10px] mt-1 opacity-60 flex items-center gap-1 ${mine ? "justify-end" : ""}`}
                  >
                    <span>{timeShort(m.created_at)}</span>
                    {mine && m.id === lastSeenId && !isDeleted && (
                      <span className="flex items-center gap-0.5">
                        <Check className="h-3 w-3" /> Seen
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}

        {otherTyping && (
          <div className="flex justify-start">
            <div className="rounded-2xl bg-surface border border-border px-3 py-2 flex gap-1">
              {/* Still dots under "reduce motion". The delays are motion-safe: as
                  well: Tailwind emits that group after the plain classes, so its
                  animation shorthand would reset a plain delay and the dots
                  would bounce in step. */}
              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground motion-safe:animate-bounce motion-safe:[animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground motion-safe:animate-bounce motion-safe:[animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground motion-safe:animate-bounce" />
            </div>
          </div>
        )}
      </div>

      <form
        onSubmit={submit}
        className="shrink-0 border-t border-border bg-background px-3 pt-2 z-20"
        style={{
          paddingBottom: viewport?.keyboardOpen
            ? "0.5rem"
            : "max(env(safe-area-inset-bottom), 0.5rem)",
        }}
      >
        {/* The restriction itself is decided elsewhere and untouched here; this
            only states it in the composer instead of leaving a greyed-out box
            with no explanation. */}
        {composer.notice === "restricted" && (
          <div
            role="status"
            className="mb-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs text-muted-foreground"
          >
            <span className="font-semibold text-foreground">Messaging is off for now. </span>
            {messagingDecision.reason || "A parent or guardian must approve this account first."}
          </div>
        )}

        {/* A thread that could not be read must not look like one that is ready: say so, with a way to try again. */}
        {composer.notice === "failed" && (
          <div
            role="alert"
            className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-xs text-muted-foreground"
          >
            <span>Couldn't load this chat.</span>
            {/* aria-disabled, not disabled: the button keeps the focus while its read is out. */}
            <button
              type="button"
              aria-disabled={retrying}
              onClick={() => {
                if (!retrying) threadRef.current?.tryAgain();
              }}
              className="inline-flex min-h-11 shrink-0 items-center font-semibold text-foreground underline aria-disabled:no-underline aria-disabled:opacity-60"
            >
              {retrying ? "Trying again…" : "Try again"}
            </button>
          </div>
        )}

        {composer.notice === "gone" && (
          <div
            role="status"
            className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 text-xs text-muted-foreground"
          >
            <span>This chat isn't available.</span>
            <Link
              to="/messages"
              className="inline-flex min-h-11 shrink-0 items-center font-semibold text-foreground underline"
            >
              Back to messages
            </Link>
          </div>
        )}

        {/* The sender's side of a request: a ready box, and how it will arrive. */}
        {composer.notice === "sender-note" && (
          <MessageRequestSenderNote id="message-request-note" name={otherName} />
        )}

        {replyTo && (
          <div className="mb-2 rounded-xl border-l-2 border-lime bg-surface px-3 py-2 text-xs flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <div className="font-semibold mb-0.5">
                Replying to {replyTo.sender_id === user?.id ? "yourself" : other?.display_name}
              </div>
              <div className="opacity-70 truncate">
                {replyTo.body ||
                  (replyTo.attachment_name ? `📎 ${replyTo.attachment_name}` : "Attachment")}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setReplyTo(null)}
              aria-label="Cancel reply"
              className="grid h-6 w-6 place-items-center rounded-full hover:bg-background"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {pendingFile && (
          <div className="mb-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs space-y-1.5">
            <div className="flex items-center gap-2">
              <Paperclip className="h-3.5 w-3.5 shrink-0" />
              <span className="flex-1 truncate font-medium">{pendingFile.name}</span>
              <span className="opacity-60 shrink-0">
                {preparing
                  ? "Preparing…"
                  : uploading
                    ? `${uploadPct}%`
                    : uploadError
                      ? "Failed"
                      : `${(pendingFile.size / 1024).toFixed(0)} KB`}
              </span>
              {uploading ? (
                <button
                  type="button"
                  onClick={cancelUpload}
                  aria-label="Cancel upload"
                  className="grid h-6 w-6 place-items-center rounded-full hover:bg-background"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : uploadError ? (
                <>
                  <button
                    type="button"
                    onClick={retryUpload}
                    aria-label="Retry upload"
                    className="grid h-6 w-6 place-items-center rounded-full hover:bg-background text-lime"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={clearPending}
                    disabled={sending}
                    aria-label="Remove attachment"
                    className="grid h-6 w-6 place-items-center rounded-full hover:bg-background disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={clearPending}
                  disabled={sending}
                  aria-label="Remove attachment"
                  className="grid h-6 w-6 place-items-center rounded-full hover:bg-background disabled:opacity-40"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {uploading && !preparing && (
              <div className="h-1 rounded-full bg-background overflow-hidden">
                <div
                  className="h-full bg-lime-gradient transition-all"
                  style={{ width: `${uploadPct}%` }}
                />
              </div>
            )}
          </div>
        )}

        <div className="flex items-end gap-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={sending}
            aria-label="Attach file"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-border bg-surface disabled:opacity-50"
          >
            <Paperclip className="h-4 w-4" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            onChange={(e) => onPickFile(e.target.files?.[0] ?? null)}
          />
          <textarea
            value={text}
            onChange={(e) => handleTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit(e as any);
              }
            }}
            rows={1}
            placeholder={composer.placeholder}
            // The line above the box says how the message will arrive: read it out with the box.
            aria-describedby={
              composer.notice === "sender-note" ? "message-request-note" : undefined
            }
            disabled={composer.locked}
            className="flex-1 resize-none rounded-2xl border border-border bg-surface px-4 py-2.5 text-sm focus:outline-none focus:border-lime max-h-32 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={sending || !composer.canSend || (!text.trim() && !pendingFile)}
            aria-label="Send"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-lime-gradient text-primary-foreground disabled:opacity-40"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </div>
      </form>
    </div>
  );
}

function timeShort(iso: string) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
