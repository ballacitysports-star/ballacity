// @vitest-environment jsdom
/**
 * The conversation page's consent rule, on the page itself. The database does not refuse a reply to a message request
 * that has not been accepted: a message from the person who received one counts as accepting it. So the page is what
 * keeps Accept, Decline and "Report or block" in front of them first, and this renders the route's own component to
 * check it: who sees the request, who gets a ready box and the line about how the message arrives, that nothing goes
 * out before the thread has been read, and that a first send is stopped when the other person's message got there
 * first. The reads, the live channel, the signed-in member and the pieces that draw avatars and dialogs are stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const ME = "me-id";
const THEM = "them-id";

type Row = { id: string; sender_id: string; body: string };

const env = vi.hoisted(() => ({
  /** The conversation in the address. */
  conversationId: "c1",
  /** What each read of the messages answers, in order; the last one repeats. "fail" rejects, "hang" never answers. */
  messageReads: [] as Array<
    Array<{ id: string; sender_id: string; body: string }> | "fail" | "hang"
  >,
  messageReadCount: 0,
  acceptedBy: [] as string[] | null,
  other: null as null | {
    user_id: string;
    display_name: string;
    named: boolean;
    profileRead: boolean;
    avatar_initials: string | null;
    avatar_url: string | null;
  },
  otherReads: 0,
  /** When set, answers the read of who the thread is with instead of `other`: by the number of the read. */
  otherRead: null as null | ((readNo: number) => Promise<unknown>),
  /** The upload of a picked file: it answers when the test says so. */
  upload: vi.fn(),
  messagingAllowed: true,
  blockedByMe: false,
  sendMessage: vi.fn(),
  acceptConversation: vi.fn(),
  declineConversation: vi.fn(),
  toast: { error: vi.fn(), message: vi.fn(), success: vi.fn() },
  /** The live channel's SUBSCRIBED handler, as the page registered it. */
  live: null as null | (() => void),
  /** The live channel's change handlers, by "EVENT table". */
  changes: {} as Record<string, (payload: { new: unknown; old?: unknown }) => void>,
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ conversationId: env.conversationId }),
    useSearch: () => ({}),
  }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => env.navigate,
}));
vi.mock("sonner", () => ({ toast: env.toast }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "me-id" }, loading: false }),
}));
vi.mock("@/hooks/use-visual-viewport", () => ({ useVisualViewport: () => null }));
vi.mock("@/hooks/use-stick-to-bottom", () => ({
  useStickToBottom: () => ({ ref: () => {}, pinNow: () => {} }),
}));
vi.mock("@/lib/auth-return", () => ({ useAuthSearchHere: () => ({}) }));
vi.mock("@/lib/child-safety", () => ({
  useMyChildStatus: () => ({
    can: () => ({ allowed: env.messagingAllowed, reason: null }),
  }),
}));
vi.mock("@/lib/moderation", () => ({
  useBlock: () => ({ blocked: env.blockedByMe, loading: false, pending: false, toggle: vi.fn() }),
}));
vi.mock("@/lib/user-avatars", () => ({ usePrefetchUserAvatars: () => {} }));
vi.mock("@/lib/image-compress", () => ({ compressImageForUpload: async (file: File) => file }));
vi.mock("@/components/UserAvatar", () => ({
  UserAvatar: () => null,
  UserAvatarById: () => null,
}));
vi.mock("@/components/MessageAttachment", () => ({ MessageAttachment: () => null }));
vi.mock("@/components/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/messages/ThreadSafetyDialog", () => ({
  ThreadSafetyDialog: ({ open }: { open: boolean }) => (open ? <div>safety dialog</div> : null),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { removeChannel: vi.fn() } }));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@/lib/message-attachments.functions", () => ({ finalizeMessageAttachment: vi.fn() }));
vi.mock("@/lib/realtime-channel", () => {
  const channel: Record<string, unknown> = {};
  channel.on = (
    _kind: string,
    filter: { event?: string; table?: string },
    handler: (payload: { new: unknown; old?: unknown }) => void,
  ) => {
    if (filter.table) env.changes[`${filter.event} ${filter.table}`] = handler;
    return channel;
  };
  channel.subscribe = (onStatus: () => void) => {
    env.live = onStatus;
    return channel;
  };
  channel.track = vi.fn();
  channel.presenceState = () => ({});
  return { liveChannel: () => channel, onLive: (fn: () => void) => fn };
});
vi.mock("@/lib/message-request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/message-request")>()),
  readAcceptedBy: async () => env.acceptedBy,
}));
vi.mock("@/lib/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/messages")>()),
  // Its newest page as the chat opens, and everything from the oldest loaded message on after that.
  listMessagePage: async () => ({ messages: await readMessages(), hasEarlier: false }),
  listMessagesFrom: () => readMessages(),
  getConversationOther: async () => {
    env.otherReads += 1;
    return env.otherRead ? env.otherRead(env.otherReads) : env.other;
  },
  markConversationRead: async () => {},
  listReactionsFor: async () => [],
  sendMessage: env.sendMessage,
  acceptConversation: env.acceptConversation,
  declineConversation: env.declineConversation,
  uploadMessageAttachment: env.upload,
  discardMessageAttachment: vi.fn(),
}));

/** The next answer of env.messageReads. */
function readMessages(): Promise<unknown[]> {
  const answer =
    env.messageReads[Math.min(env.messageReadCount, env.messageReads.length - 1)] ?? [];
  env.messageReadCount += 1;
  if (answer === "fail") return Promise.reject(new Error("offline"));
  if (answer === "hang") return new Promise(() => {});
  return Promise.resolve(
    answer.map((m) => ({
      conversation_id: "c1",
      created_at: "2026-12-01T10:00:00Z",
      read_at: null,
      deleted_at: null,
      reply_to_id: null,
      attachment_path: null,
      attachment_name: null,
      attachment_type: null,
      attachment_size: null,
      ...m,
    })),
  );
}

// What the notice says and saves is tested in SeenAsNotice.test.tsx. Here: when the chat shows it.
vi.mock("@/components/profile/SeenAsNotice", () => ({
  SeenAsNotice: ({ context, name }: { context: string; name?: string | null }) => (
    <div
      data-testid="seen-as"
      data-context={context}
      data-name={name === undefined ? "(left out)" : String(name)}
    />
  ),
}));

import { Route } from "./messages.$conversationId";

const routeOptions = (
  Route as unknown as {
    options: {
      component: () => ReactNode;
      remountDeps?: (opts: { params: { conversationId: string } }) => unknown;
    };
  }
).options;
const Thread = routeOptions.component;

/**
 * The page as the router shows it. The router makes a new page whenever the route's own `remountDeps` answer
 * differently (it keys the page by them) and otherwise keeps the one it has, so this does the same with the real
 * option: take `remountDeps` off the route and these pages are kept from one conversation to the next.
 */
function RoutedThread() {
  const deps = routeOptions.remountDeps?.({ params: { conversationId: env.conversationId } });
  return <Thread key={deps === undefined ? undefined : JSON.stringify(deps)} />;
}

/** A promise the test answers when it chooses. */
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const theirs = (id: string, body: string): Row => ({ id, sender_id: THEM, body });
const mine = (id: string, body: string): Row => ({ id, sender_id: ME, body });

/** Let the reads the page started answer, and the page draw what they said. */
const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
};

const open = async () => {
  render(<Thread />);
  await settle();
};

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const sendButton = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
/** Enter in the box: it reaches the page's submit even where the Send button is greyed out. */
const pressEnter = async () => {
  fireEvent.keyDown(box(), { key: "Enter" });
  await settle();
};

beforeEach(() => {
  Object.assign(env, {
    conversationId: "c1",
    messageReads: [[]],
    messageReadCount: 0,
    acceptedBy: [],
    other: {
      user_id: THEM,
      display_name: "Sam Lee",
      named: true,
      profileRead: true,
      avatar_initials: "SL",
      avatar_url: null,
    },
    otherReads: 0,
    otherRead: null,
    messagingAllowed: true,
    blockedByMe: false,
    live: null,
    changes: {},
  });
  env.navigate.mockReset();
  env.sendMessage.mockReset().mockImplementation(async (_c: string, body: string) => ({
    id: "sent-1",
    conversation_id: "c1",
    sender_id: ME,
    body,
    created_at: "2026-12-01T10:05:00Z",
    read_at: null,
    deleted_at: null,
    reply_to_id: null,
  }));
  env.acceptConversation.mockReset().mockResolvedValue(undefined);
  env.declineConversation.mockReset().mockResolvedValue(undefined);
  env.upload.mockReset();
  for (const fn of Object.values(env.toast)) fn.mockReset();
});

afterEach(() => cleanup());

describe("the person who received a first message", () => {
  beforeEach(() => {
    env.messageReads = [[theirs("m1", "hey, room for one more?")]];
    env.acceptedBy = [THEM];
  });

  it("sees the message with Accept, Decline and Report or block, over a locked box", async () => {
    await open();
    expect(screen.getByText("hey, room for one more?")).toBeTruthy();
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Report or block" })).toBeTruthy();
    expect(box().disabled).toBe(true);
    expect(box().placeholder).toBe("Accept to reply");
    expect(sendButton().disabled).toBe(true);
    expect(screen.queryByText(/will see this as a message request/)).toBeNull();
  });

  it("cannot reply before accepting, by the button or by submitting the form", async () => {
    await open();
    const readsBefore = env.messageReadCount;
    // A draft can already be in the box (a link that pre-fills it): it still must not go out.
    fireEvent.change(box(), { target: { value: "sure" } });
    // Greyed out because of the request, not because the box is empty.
    expect(sendButton().disabled).toBe(true);
    fireEvent.submit(box().closest("form")!);
    await settle();
    expect(env.sendMessage).not.toHaveBeenCalled();
    // Stopped at the door: the check a first send makes (one more read of the thread) was never reached. That
    // check would stop this send too, so without this line the test passes with the lock taken away.
    expect(env.messageReadCount).toBe(readsBefore);
  });

  it("gets the box once they accept", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await settle();
    expect(env.acceptConversation).toHaveBeenCalledWith("c1");
    expect(screen.queryByText("Message request")).toBeNull();
    expect(box().disabled).toBe(false);
    type("sure, see you there");
    await pressEnter();
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
    expect(env.sendMessage.mock.calls[0]!.slice(0, 2)).toEqual(["c1", "sure, see you there"]);
  });
});

describe("whoever writes first", () => {
  it("gets a ready box and one line about how the message will arrive, and no Accept or Decline", async () => {
    await open();
    expect(screen.queryByText("Message request")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(box().disabled).toBe(false);
    expect(box().placeholder).toBe("Message…");
    const note = screen.getByText("Sam Lee will see this as a message request.");
    // Read out with the box, for someone who lands in it without seeing the line.
    expect(box().getAttribute("aria-describedby")).toBe(note.id);
  });

  it("sends the first message after checking that the other person has not written meanwhile", async () => {
    await open();
    const readsBefore = env.messageReadCount;
    type("hey, room for one more?");
    await pressEnter();
    expect(env.messageReadCount).toBe(readsBefore + 1);
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
    expect(env.sendMessage.mock.calls[0]!.slice(0, 2)).toEqual(["c1", "hey, room for one more?"]);
    expect(box().value).toBe("");
    // Still waiting for the other person: the line stays for the next message.
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();
  });

  it("is stopped when the other person's message arrived first, and is shown their request", async () => {
    env.messageReads = [[], [theirs("m1", "are you coming tonight?")]];
    await open();
    type("hey!");
    await pressEnter();
    // Sending would have counted as accepting a request they had not seen.
    expect(env.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByText("are you coming tonight?")).toBeTruthy();
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(box().disabled).toBe(true);
    // What they typed is kept for after they decide.
    expect(box().value).toBe("hey!");
    expect(env.toast.message).toHaveBeenCalledWith(
      "Sam Lee just sent you a message request. Accept it to reply.",
    );
  });

  it("is not asked again once they have written: later messages go straight out", async () => {
    env.messageReads = [[mine("m0", "hey!")]];
    env.acceptedBy = [ME];
    await open();
    const readsBefore = env.messageReadCount;
    type("you there?");
    await pressEnter();
    expect(env.messageReadCount).toBe(readsBefore);
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("is told nothing about a request once both people have agreed", async () => {
    env.messageReads = [[mine("m0", "hey!"), theirs("m1", "hi")]];
    env.acceptedBy = [ME, THEM];
    await open();
    expect(screen.queryByText(/message request/i)).toBeNull();
    expect(box().getAttribute("aria-describedby")).toBeNull();
  });
});

describe("how the other person will see whoever writes first", () => {
  it("is said under No messages yet, before the first message, and the notice reads the name itself", async () => {
    await open();
    const empty = screen.getByText(/No messages yet/);
    const notice = screen.getByTestId("seen-as");
    expect(notice.getAttribute("data-context")).toBe("message");
    expect(notice.getAttribute("data-name")).toBe("(left out)");
    expect(empty.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The line about the request keeps its own place, described by the box.
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();
    expect(screen.getAllByTestId("seen-as")).toHaveLength(1);
  });

  it("goes once the first message is in the thread", async () => {
    await open();
    type("hey, room for one more?");
    await pressEnter();
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("is not said to the person who received the first message", async () => {
    env.messageReads = [[theirs("m1", "hey, room for one more?")]];
    env.acceptedBy = [THEM];
    await open();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("is not said in an empty chat the other person has already agreed to: nothing arrives as a request", async () => {
    env.acceptedBy = [THEM];
    await open();
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("is not said in an empty chat this member already agreed to", async () => {
    env.acceptedBy = [ME, THEM];
    await open();
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  // They wrote once and that message is no longer in the thread. The request went then, with the alert that carries
  // their name: this is not "before a first message" any more, though the other person has still not answered.
  it("is not said again in an empty chat this member already wrote in, while the other has not answered", async () => {
    env.acceptedBy = [ME];
    await open();
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
    // The line about the request keeps showing: nothing here tells the sender whether it was answered.
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("is not said while the thread is loading, when it could not be loaded, or to someone who cannot send", async () => {
    env.messageReads = ["hang"];
    await open();
    expect(screen.queryByTestId("seen-as")).toBeNull();
    cleanup();

    env.messageReads = ["fail"];
    env.messageReadCount = 0;
    await open();
    expect(screen.queryByTestId("seen-as")).toBeNull();
    cleanup();

    env.messageReads = [[]];
    env.messageReadCount = 0;
    env.messagingAllowed = false;
    await open();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });

  it("is not said to someone who blocked the other person: nothing they send will arrive", async () => {
    env.blockedByMe = true;
    await open();
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
    expect(screen.queryByTestId("seen-as")).toBeNull();
  });
});

describe("a profile this member cannot read", () => {
  beforeEach(() => {
    env.other = {
      user_id: THEM,
      display_name: "Player",
      named: false,
      profileRead: true,
      avatar_initials: null,
      avatar_url: null,
    };
  });

  it("is never named in the line above the box", async () => {
    await open();
    expect(screen.getByText("They'll see this as a message request.")).toBeTruthy();
    expect(screen.queryByText(/Player will see/)).toBeNull();
  });

  it("is never named when their request stops a first send", async () => {
    env.messageReads = [[], [theirs("m1", "hello")]];
    await open();
    type("hey!");
    await pressEnter();
    expect(env.sendMessage).not.toHaveBeenCalled();
    expect(env.toast.message).toHaveBeenCalledWith(
      "They just sent you a message request. Accept it to reply.",
    );
  });
});

describe("a thread whose state is not known", () => {
  it("sends nothing while it is still loading, and does not call it empty", async () => {
    env.messageReads = ["hang"];
    await open();
    expect(screen.queryByText(/No messages yet/)).toBeNull();
    expect(screen.queryByText(/will see this as a message request/)).toBeNull();
    type("hey!");
    expect(sendButton().disabled).toBe(true);
    await pressEnter();
    expect(env.sendMessage).not.toHaveBeenCalled();
    expect(box().value).toBe("hey!");
  });

  it("says a load that failed could not be loaded, sends nothing, and reads again on Try again", async () => {
    env.messageReads = ["fail", []];
    await open();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    expect(screen.queryByText(/No messages yet/)).toBeNull();
    // Nothing is loading any more: the header must not say so beside "Couldn't load this chat".
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Chat")).toBeTruthy();
    type("hey!");
    await pressEnter();
    expect(env.sendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();
    // What was typed while it could not be sent is still there.
    expect(box().value).toBe("hey!");
    expect(sendButton().disabled).toBe(false);
  });

  it("says it is trying again while the retry is out, and takes one tap at a time", async () => {
    env.messageReads = ["fail", "hang"];
    await open();
    const readsBefore = env.messageReadCount;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    const busy = screen.getByRole("button", { name: "Trying again…" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Loading…")).toBeTruthy();
    fireEvent.click(busy);
    await settle();
    expect(env.messageReadCount).toBe(readsBefore + 1);
  });

  it("gives back Report or block when the thread is read after a failed first load", async () => {
    // The first read fails as a whole; the one made when the live channel connects brings the request back, and
    // must bring back who it is from too.
    env.messageReads = ["fail", [theirs("m1", "hey")]];
    env.acceptedBy = [THEM];
    await open();
    expect(screen.queryByText("Message request")).toBeNull();
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Report or block" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Report or block Sam Lee" })).toBeTruthy();
  });

  it("reads who the thread is with once, not on every catch-up", async () => {
    await open();
    expect(env.otherReads).toBe(1);
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(env.otherReads).toBe(1);
  });

  it("asks again for a name it could not read, and offers Report or block meanwhile", async () => {
    // Who the thread is with was read; their profile was not (a read that failed, not a hidden profile).
    env.messageReads = [[theirs("m1", "hey")]];
    env.acceptedBy = [THEM];
    env.other = { ...env.other!, display_name: "Player", named: false, profileRead: false };
    await open();
    expect(screen.getByRole("button", { name: "Report or block" })).toBeTruthy();
    expect(screen.queryByText("Sam Lee")).toBeNull();
    env.other = { ...env.other!, display_name: "Sam Lee", named: true, profileRead: true };
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(env.otherReads).toBe(2);
    expect(screen.getByText("Sam Lee")).toBeTruthy();
    // Known now: not read a third time.
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(env.otherReads).toBe(2);
  });
});

describe("a request that was declined", () => {
  // Declining takes the other person out of the conversation, so the sender's page can no longer read who it was
  // with. Nothing on it may say the request was declined.
  beforeEach(() => {
    env.messageReads = [[mine("m0", "hey, room for one more?")]];
    env.acceptedBy = [ME];
    env.other = null;
  });

  it("still reads as a request that is waiting when the sender opens the chat again", async () => {
    await open();
    expect(screen.getByText("hey, room for one more?")).toBeTruthy();
    expect(screen.getByText("They'll see this as a message request.")).toBeTruthy();
    expect(box().disabled).toBe(false);
    expect(box().placeholder).toBe("Message…");
    // The name the inbox gives this thread, not a title that only a thread someone has left would get.
    expect(screen.getByText("Player")).toBeTruthy();
    expect(screen.queryByText("Chat")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText("This chat isn't available.")).toBeNull();
  });

  it("lets the sender write again as before", async () => {
    await open();
    type("still up for it?");
    await pressEnter();
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByText("They'll see this as a message request.")).toBeTruthy();
  });
});

describe("going from one conversation straight to another", () => {
  it("asks about a request there, whatever was agreed in the one before", async () => {
    // Were one page kept for the next conversation, what it knew must still go with the thread it belonged to: who
    // had agreed is only ever added to.
    env.messageReads = [[mine("m0", "hey!"), theirs("m1", "hi")]];
    env.acceptedBy = [ME, THEM];
    const { rerender } = render(<Thread />);
    await settle();
    expect(screen.queryByText("Message request")).toBeNull();
    expect(box().disabled).toBe(false);

    env.conversationId = "c2";
    env.messageReads = [[theirs("m9", "got a minute?")]];
    env.messageReadCount = 0;
    env.acceptedBy = ["someone-new"];
    rerender(<Thread />);
    await settle();
    expect(screen.getByText("got a minute?")).toBeTruthy();
    expect(screen.queryByText("hi")).toBeNull();
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(box().disabled).toBe(true);
  });
});

describe("something still out for one chat when the page moves to another", () => {
  // The "Open" action of a message toast, tapped inside a chat, changes only the conversation in the address. A send
  // or an Accept for the chat just left can answer after that. In the next chat a message of mine, or my name among
  // those who agreed, is exactly what unlocks a request, so neither may arrive there.
  const sentRow = (body: string) => ({
    id: "sent-late",
    conversation_id: "c1",
    sender_id: ME,
    body,
    created_at: "2026-12-01T10:05:00Z",
    read_at: null,
    deleted_at: null,
    reply_to_id: null,
  });
  const moveToARequest = async (rerender: (ui: React.ReactElement) => void) => {
    env.conversationId = "c2";
    env.messageReads = [[theirs("m9", "got a minute?")]];
    env.messageReadCount = 0;
    env.acceptedBy = [THEM];
    rerender(<RoutedThread />);
    await settle();
  };
  const expectStillARequest = () => {
    expect(screen.getByText("Message request")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(box().disabled).toBe(true);
  };

  it("makes a new page for the next conversation", () => {
    expect(routeOptions.remountDeps?.({ params: { conversationId: "c1" } })).toBe("c1");
    expect(routeOptions.remountDeps?.({ params: { conversationId: "c2" } })).toBe("c2");
  });

  it("keeps a request there locked when a send for the chat before answers late", async () => {
    env.messageReads = [[mine("m0", "hey!"), theirs("m1", "hi")]];
    env.acceptedBy = [ME, THEM];
    const sending = later<ReturnType<typeof sentRow>>();
    env.sendMessage.mockReset().mockReturnValue(sending.promise);
    const { rerender } = render(<RoutedThread />);
    await settle();
    type("on my way");
    await pressEnter();
    expect(env.sendMessage).toHaveBeenCalledTimes(1);

    await moveToARequest(rerender);
    expectStillARequest();
    await act(async () => {
      sending.resolve(sentRow("on my way"));
    });
    await settle();
    expectStillARequest();
    expect(screen.queryByText("on my way")).toBeNull();
    // And nothing can be sent into it by the key either.
    await pressEnter();
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps a request there locked when an Accept for the chat before answers late", async () => {
    env.messageReads = [[theirs("m1", "hi")]];
    env.acceptedBy = [THEM];
    const accepting = later<void>();
    env.acceptConversation.mockReset().mockReturnValue(accepting.promise);
    const { rerender } = render(<RoutedThread />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await settle();
    expect(env.acceptConversation).toHaveBeenCalledWith("c1");

    await moveToARequest(rerender);
    await act(async () => {
      accepting.resolve();
    });
    await settle();
    expectStillARequest();
    expect(env.acceptConversation).toHaveBeenCalledTimes(1);
  });

  it("does not pull someone out of the next chat when a Decline for the one before answers late", async () => {
    env.messageReads = [[theirs("m1", "hi")]];
    env.acceptedBy = [THEM];
    const declining = later<void>();
    env.declineConversation.mockReset().mockReturnValue(declining.promise);
    const { rerender } = render(<RoutedThread />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await settle();

    await moveToARequest(rerender);
    await act(async () => {
      declining.resolve();
    });
    await settle();
    expect(env.navigate).not.toHaveBeenCalled();
    expectStillARequest();
  });

  it("still goes to the inbox after a Decline when the chat is the one on screen", async () => {
    env.messageReads = [[theirs("m1", "hi")]];
    env.acceptedBy = [THEM];
    render(<RoutedThread />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await settle();
    expect(env.declineConversation).toHaveBeenCalledWith("c1");
    expect(env.navigate).toHaveBeenCalledWith({ to: "/messages", replace: true });
  });
});

describe("a live event on a thread that could not be loaded", () => {
  // The reads failed while the live channel works. An event says someone agreed or wrote; it does not bring the
  // messages. The thread must go on saying it could not be loaded until it has been read.
  const acceptedLive = () =>
    act(async () => {
      env.changes["UPDATE conversations"]?.({ new: { accepted_by: [ME, THEM] } });
    });

  it("does not make the thread look read when the other person accepts", async () => {
    env.messageReads = ["fail"];
    await open();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    await acceptedLive();
    await settle();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/No messages yet/)).toBeNull();
    expect(screen.queryByText("Player")).toBeNull();
    type("hey!");
    await pressEnter();
    expect(env.sendMessage).not.toHaveBeenCalled();
  });

  it("reads the thread again, and shows it when that read answers", async () => {
    env.messageReads = ["fail", [mine("m0", "hey!"), theirs("m1", "hi")]];
    env.acceptedBy = [ME, THEM];
    await open();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    const readsBefore = env.messageReadCount;
    await acceptedLive();
    await settle();
    expect(env.messageReadCount).toBe(readsBefore + 1);
    expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
    expect(screen.getByText("hi")).toBeTruthy();
    expect(box().disabled).toBe(false);
  });

  it("reads the thread again when a message arrives live, too", async () => {
    env.messageReads = ["fail", [mine("m0", "hey!"), theirs("m1", "hi")]];
    env.acceptedBy = [ME, THEM];
    await open();
    const readsBefore = env.messageReadCount;
    await act(async () => {
      env.changes["INSERT messages"]?.({
        new: { id: "m1", conversation_id: "c1", sender_id: THEM, body: "hi" },
      });
    });
    await settle();
    expect(env.messageReadCount).toBe(readsBefore + 1);
    expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
    expect(screen.getByText("hey!")).toBeTruthy();
  });

  it("is not read again for every event once it has been read", async () => {
    env.messageReads = [[mine("m0", "hey!")]];
    env.acceptedBy = [ME];
    await open();
    const readsBefore = env.messageReadCount;
    await acceptedLive();
    await settle();
    expect(env.messageReadCount).toBe(readsBefore);
    // The Accept itself is taken from the event: the line about a request goes.
    expect(screen.queryByText(/will see this as a message request/)).toBeNull();
  });
});

describe("two reads of who the thread is with, answering out of order", () => {
  it("keeps a name that was read when an older read answers later without one", async () => {
    // The load on opening is slow and its read of the profile fails; the read made when the live channel connects
    // answers first, with the name.
    const slow = later<unknown>();
    env.otherRead = (readNo) => (readNo === 1 ? slow.promise : Promise.resolve(env.other));
    render(<RoutedThread />);
    await settle();
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(screen.getByText("Sam Lee")).toBeTruthy();
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();

    await act(async () => {
      slow.resolve({ ...env.other!, display_name: "Player", named: false, profileRead: false });
    });
    await settle();
    expect(screen.getByText("Sam Lee")).toBeTruthy();
    expect(screen.getByText("Sam Lee will see this as a message request.")).toBeTruthy();
    expect(screen.queryByText("They'll see this as a message request.")).toBeNull();
  });
});

describe("a first message with a file, while the other person's message arrives", () => {
  const pickFile = async () => {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "court.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });
    await settle();
  };
  const stored = { path: "c1/me-id/court.png", type: "image/png", name: "court.png", size: 1 };

  it("goes out once their request was accepted during the upload", async () => {
    let finishUpload: (a: typeof stored) => void = () => {};
    env.upload.mockImplementation(
      () => new Promise((resolve) => (finishUpload = resolve as typeof finishUpload)),
    );
    env.messageReads = [[], [theirs("m1", "are you coming tonight?")]];
    await open();
    await pickFile();
    expect(env.upload).toHaveBeenCalledTimes(1);
    // Send is tapped while the file is still going up: this is my first message here.
    fireEvent.submit(box().closest("form")!);
    await settle();
    // Their message arrives meanwhile, and I accept it.
    await act(async () => {
      env.live?.();
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await settle();
    expect(screen.queryByText("Message request")).toBeNull();
    await act(async () => {
      finishUpload(stored);
    });
    await settle();
    // Judged as things are now: an accepted conversation, so the file goes out.
    expect(env.sendMessage).toHaveBeenCalledTimes(1);
    expect(env.sendMessage.mock.calls[0]![2]).toEqual(stored);
    expect(env.toast.message).not.toHaveBeenCalled();
  });

  it("is still stopped when their request has not been answered by the time the upload ends", async () => {
    let finishUpload: (a: typeof stored) => void = () => {};
    env.upload.mockImplementation(
      () => new Promise((resolve) => (finishUpload = resolve as typeof finishUpload)),
    );
    env.messageReads = [[], [theirs("m1", "are you coming tonight?")]];
    await open();
    await pickFile();
    fireEvent.submit(box().closest("form")!);
    await settle();
    await act(async () => {
      env.live?.();
    });
    await settle();
    expect(screen.getByText("Message request")).toBeTruthy();
    await act(async () => {
      finishUpload(stored);
    });
    await settle();
    expect(env.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });
});

describe("a conversation this member is no longer in", () => {
  it("says it is not available, with the way back, and a locked box", async () => {
    env.acceptedBy = null;
    env.other = null;
    await open();
    expect(screen.getByText("This chat isn't available.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to messages" }).getAttribute("href")).toBe(
      "/messages",
    );
    expect(screen.queryByText(/No messages yet/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(box().disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
  });
});

describe("other limits on the box", () => {
  it("stays locked, with the reason, while the account may not message", async () => {
    env.messagingAllowed = false;
    await open();
    expect(screen.getByText(/Messaging is off for now/)).toBeTruthy();
    expect(box().disabled).toBe(true);
    expect(screen.queryByText(/will see this as a message request/)).toBeNull();
  });

  it("tells that account when its messages could not be loaded, and reads again on Try again", async () => {
    // They may read their messages. A blank page under "Messaging is off" would look as if the rule had removed them.
    env.messagingAllowed = false;
    env.messageReads = ["fail", [theirs("m1", "see you Friday")]];
    env.acceptedBy = [ME, THEM];
    await open();
    expect(screen.getByText("Couldn't load this chat.")).toBeTruthy();
    expect(box().disabled).toBe(true);
    expect(box().placeholder).toBe("Parent approval needed to message");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByText("see you Friday")).toBeTruthy();
    expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
    expect(screen.getByText(/Messaging is off for now/)).toBeTruthy();
    expect(box().disabled).toBe(true);
  });

  it("tells that account when the conversation is not there for it", async () => {
    env.messagingAllowed = false;
    env.acceptedBy = null;
    env.other = null;
    await open();
    expect(screen.getByText("This chat isn't available.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to messages" })).toBeTruthy();
    expect(box().disabled).toBe(true);
  });

  it("does not promise a delivery to someone this member has blocked", async () => {
    env.blockedByMe = true;
    await open();
    expect(box().disabled).toBe(false);
    expect(screen.queryByText(/will see this as a message request/)).toBeNull();
  });
});
