// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { threadRequestView } from "@/lib/message-request";
import { MessageRequestBanner, MessageRequestSenderNote } from "./MessageRequestNotice";

afterEach(cleanup);

const ME = "me-id";
const THEM = "them-id";

/** The two notices as the thread page shows them, for one person looking at one thread. */
function Notices({
  me,
  acceptedBy,
  senders,
  name = "Sam",
  handlers = {},
}: {
  me: string;
  acceptedBy: string[] | null;
  senders: string[];
  name?: string | null;
  handlers?: { onReport?: () => void; onDecline?: () => void; onAccept?: () => void };
}) {
  const view = threadRequestView({
    me,
    acceptedBy,
    messages: senders.map((sender_id) => ({ sender_id })),
  });
  return (
    <>
      {view.isRequest && (
        <MessageRequestBanner
          onReport={handlers.onReport}
          onDecline={handlers.onDecline ?? (() => {})}
          onAccept={handlers.onAccept ?? (() => {})}
        />
      )}
      {view.awaitingOther && <MessageRequestSenderNote name={name} />}
    </>
  );
}

describe("a first message, as each person sees it", () => {
  it("gives the person who opened the chat a note and no Accept or Decline", () => {
    render(<Notices me={ME} acceptedBy={[]} senders={[]} />);
    expect(screen.getByRole("status").textContent).toBe("Sam will see this as a message request.");
    expect(screen.queryByText("Message request")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("keeps the note for the sender after sending, until the other person agrees", () => {
    render(<Notices me={ME} acceptedBy={[ME]} senders={[ME]} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    cleanup();
    render(<Notices me={ME} acceptedBy={[ME, THEM]} senders={[ME]} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("gives the person who received it Accept, Decline and Report or block, and no note", () => {
    const handlers = { onReport: vi.fn(), onDecline: vi.fn(), onAccept: vi.fn() };
    render(<Notices me={THEM} acceptedBy={[ME]} senders={[ME]} handlers={handlers} />);
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(
      screen.getByText("Accept to reply. They won't be notified until you accept."),
    ).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Report or block" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(handlers.onReport).toHaveBeenCalledTimes(1);
    expect(handlers.onDecline).toHaveBeenCalledTimes(1);
    expect(handlers.onAccept).toHaveBeenCalledTimes(1);
  });

  it("shows neither before the thread has been read", () => {
    const { container } = render(<Notices me={THEM} acceptedBy={null} senders={[ME]} />);
    expect(container.textContent).toBe("");
  });
});

describe("MessageRequestBanner", () => {
  it("leaves out Report or block until the other person is known", () => {
    render(<MessageRequestBanner onDecline={() => {}} onAccept={() => {}} />);
    expect(screen.queryByRole("button", { name: "Report or block" })).toBeNull();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });
});

describe("MessageRequestSenderNote", () => {
  it("stays neutral when the other person's name is not known", () => {
    render(<MessageRequestSenderNote name={null} />);
    expect(screen.getByRole("status").textContent).toBe("They'll see this as a message request.");
  });
});
