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
import { useEffect, useMemo, useRef, useState } from "react";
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
  listMessages,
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
  // Another chat is another page. Without this the router keeps Thread when only the conversation changes (the
  // "Open" action of a message toast, from inside a chat), and a send or an Accept still out for the chat just left
  // would land in the next one: there, a message of mine or my name among those who agreed is what unlocks a
  // request, and the page is the only thing that keeps Accept and Decline in front of a reply.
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
  component: Thread,
});

type Other = {
  user_id: string;
  display_name: string;
  /** False when `display_name` is only the placeholder shown for a profile this member cannot read. */
  named?: boolean;
  avatar_initials: string | null;
  avatar_url: string | null;
};

function Thread() {
  const { conversationId } = Route.useParams();
  const { draft } = Route.useSearch();
  const navigate = useNavigate();
  const { user, loading } = useAuth();
  const authSearch = useAuthSearchHere();
  const { can: canChildFeature } = useMyChildStatus();
  const messagingDecision = canChildFeature("direct_messaging");
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  const [other, setOther] = useState<Other | null>(null);
  // Who has agreed to this conversation; null until it has been read. Whether this is a message request for me is
  // worked out from it and from the messages on screen (threadRequestView), so a first message that arrives while
  // the chat is open turns it into one.
  const [acceptedBy, setAcceptedBy] = useState<string[] | null>(null);
  // Why the thread cannot be used, when it cannot: a read that failed before anything was read, or a conversation
  // this member is no longer in. Neither may look like a chat that is ready to write in.
  const [problem, setProblem] = useState<ThreadProblem>(null);
  const retryLoadRef = useRef<(() => void) | null>(null);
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
    for (const x of msgs) m.set(x.id, x);
    return m;
  }, [msgs]);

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
    // messages by id, and who has agreed is only ever added to.
    setMsgs([]);
    setOther(null);
    setAcceptedBy(null);
    setProblem(null);
    setRetrying(false);
    // Reaction reads, numbered as they are sent. The one on mount and the one
    // on each SUBSCRIBED can be out at once and answer in either order, and
    // each replaces the list: an older answer must not replace a newer one.
    let reactionReadsSent = 0;
    let newestReactionReadApplied = 0;
    const loadReactions = async (ids: string[]) => {
      const readNo = ++reactionReadsSent;
      const r = await listReactionsFor(ids);
      if (cancelled || readNo < newestReactionReadApplied) return;
      newestReactionReadApplied = readNo;
      setReactions(r);
    };
    // Who the thread is with is read until it is known, then kept: a load that failed on mount must not leave the
    // person who received a request without "Report or block", which needs to know who to report.
    let otherKnown = false;
    // Whether who agreed has been read at all. Until then the thread is not known, whatever arrives live.
    let agreedRead = false;
    // One reading of the thread: its messages, who has agreed to it and, until known, who it is with. Null when
    // this thread has been left meanwhile.
    const readThread = async (): Promise<Message[] | null> => {
      const [m, accepted, o] = await Promise.all([
        listMessages(conversationId),
        readAcceptedBy(conversationId),
        otherKnown ? null : getConversationOther(conversationId),
      ]);
      if (cancelled) return null;
      // Merged by id rather than replaced: a realtime message can land while
      // this fetch is in flight, and one that also arrived as an event shows once.
      setMsgs((prev) => upsertMessages(prev, m));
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
    const load = async () => {
      try {
        const m = await readThread();
        if (!m) return;
        if (m.length) await loadReactions(m.map((x) => x.id));
        await markConversationRead(conversationId);
      } catch (e: unknown) {
        if (cancelled) return;
        // Only says so above the box while the thread has never been read (see composerState).
        setProblem((prev) => prev ?? "failed");
        toast.error(userErrorMessage(e, "Couldn't load this conversation. Please try again."));
      }
    };
    retryLoadRef.current = () => {
      setRetrying(true);
      void load().finally(() => {
        if (!cancelled) setRetrying(false);
      });
    };
    void load();

    const catchUp = async () => {
      try {
        const m = await readThread();
        if (!m) return;
        void markConversationRead(conversationId);
        // The channel keeps reactions fresh too, so a gap missed them as well.
        if (m.length) await loadReactions(m.map((x) => x.id));
      } catch {
        /* the next event or return to the tab tries again */
      }
    };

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
          markConversationRead(conversationId);
          readIfNeverRead();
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
          setMsgs((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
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
      retryLoadRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      if (typingTimer.current) clearTimeout(typingTimer.current);
      supabase.removeChannel(channel);
      channelRef.current = null;
    };
  }, [conversationId, user?.id, loading]);

  // The list stays pinned to the newest message on its own (useStickToBottom);
  // a new message of mine always brings it to the bottom.
  const lastMine = msgs.length > 0 && msgs[msgs.length - 1]?.sender_id === user?.id;
  useEffect(() => {
    if (lastMine) pinNow();
  }, [msgs.length, lastMine, pinNow]);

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
        const latest = await listMessages(conversationId);
        if (requestArrivedFirst(latest, user?.id)) {
          setMsgs((prev) => upsertMessages(prev, latest));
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
          msgs.map((m) => {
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
                if (!retrying) retryLoadRef.current?.();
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
