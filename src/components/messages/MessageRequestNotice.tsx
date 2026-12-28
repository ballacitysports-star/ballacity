import { senderRequestNote } from "@/lib/message-request";

/**
 * What the person who RECEIVED a first message sees at the top of the thread: they can read it, report or block the
 * sender, and decide. Only they see it; the sender gets MessageRequestSenderNote instead (see threadRequestView).
 */
export function MessageRequestBanner({
  onReport,
  onDecline,
  onAccept,
}: {
  /** Opens the report-or-block dialog; left out until the other person is known. */
  onReport?: () => void;
  onDecline: () => void;
  onAccept: () => void;
}) {
  return (
    <div className="border-b border-border bg-surface/60 px-4 py-3 flex items-center gap-2 text-xs">
      <div className="flex-1">
        <div className="font-semibold text-sm">Message request</div>
        <div className="text-muted-foreground">
          Accept to reply. They won't be notified until you accept.
        </div>
        {onReport && (
          <button
            type="button"
            onClick={onReport}
            className="mt-1 font-semibold text-coral underline"
          >
            Report or block
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onDecline}
        className="rounded-full border border-border bg-background px-3 py-1.5 font-semibold"
      >
        Decline
      </button>
      <button
        type="button"
        onClick={onAccept}
        className="rounded-full bg-lime-gradient px-3 py-1.5 font-semibold text-primary-foreground"
      >
        Accept
      </button>
    </div>
  );
}

/**
 * What the SENDER sees above the message box until the other person has agreed to the conversation: the box is
 * ready, and one line says how the message will arrive.
 */
export function MessageRequestSenderNote({
  name,
  id,
}: {
  name: string | null;
  /** Set so the message box can name this line as its description. */
  id?: string;
}) {
  return (
    // break-words: a display name can be one long word, and the thread cuts off what runs past its edge.
    <p id={id} role="status" className="mb-2 break-words px-1 text-xs text-muted-foreground">
      {senderRequestNote(name)}
    </p>
  );
}
