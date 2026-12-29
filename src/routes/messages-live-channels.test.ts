import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The Inbox list and a conversation thread must hold SUBSCRIBED until the server streams the changes, and read again
 * on every SUBSCRIBED, the first included: the load on mount may have been answered before the changes were live.
 * These read the route source, as pay-live-channels.test.ts does. The thread's channel is also driven from a render,
 * in messages-thread-consent.test.tsx and messages-thread-pages.test.tsx.
 */
const inbox = readFileSync("src/routes/messages.index.tsx", "utf8");
const thread = readFileSync("src/routes/messages.$conversationId.tsx", "utf8");

describe("Inbox list realtime channel", () => {
  it("opens the channel through liveChannel with its topic unchanged", () => {
    expect(inbox).toContain("liveChannel(`inbox-${user.id}`)");
    // messages and conversations are both in the supabase_realtime publication.
    expect(inbox).not.toMatch(/supabase\s*\.channel\(/);
  });

  it("reloads on every SUBSCRIBED, the first included", () => {
    expect(inbox).toMatch(/\.subscribe\(\s*onLive\(\(\) => \{\s*if \(!cancelled\) void load\(\);/);
    expect(inbox).not.toContain("hasSubscribed");
  });

  it("lets the newest load sent win, for a success and for a failure", () => {
    expect(inbox).toMatch(
      /if \(!cancelled && loadNo > newestLoadApplied\) \{\s*newestLoadApplied = loadNo;\s*setConvs\(data\);/,
    );
    expect(inbox).toContain("if (!cancelled && loadNo > newestLoadApplied) setLoadFailed(true);");
  });
});

describe("conversation thread realtime channel", () => {
  it("opens the channel through liveChannel with its topic and presence key unchanged", () => {
    expect(thread).toMatch(
      /liveChannel\(`thread-\$\{conversationId\}`, \{\s*config: \{ presence: \{ key: user\.id \} \},\s*\}\)/,
    );
    // messages and message_reactions are both in the supabase_realtime publication.
    expect(thread).not.toMatch(/supabase\s*\.channel\(/);
  });

  it("catches up on every SUBSCRIBED, the first included, before tracking presence", () => {
    expect(thread).toMatch(
      /onLive\(\(\) => \{\s*if \(cancelled\) return;[^}]*void catchUp\(\);\s*void channel\.track\(/,
    );
    expect(thread).not.toContain("hasSubscribed");
  });

  it("merges caught-up messages by id, so none shows twice, and re-reads reactions newest-wins", () => {
    // The load on mount, the catch-up and "Try again" share one reading of the thread, which merges by id.
    expect(thread).toMatch(
      /const readThread = async \(onShown: \(\) => void\): Promise<Message\[\] \| null> => \{[\s\S]*?if \(cancelled\) return null;[\s\S]*?setMsgs\(\(prev\) => upsertMessages\(prev, m\)\);\s*onShown\(\);/,
    );
    // The mark follows the messages as they go on screen (messages-thread-pages.test.tsx has the behaviour).
    expect(thread).toMatch(
      /const catchUp = async \(aloud = false\) => \{[^}]*?try \{\s*const m = await readThread\(\(\) => \{[\s\S]*?caughtUp = Math\.max\(caughtUp, no\);\s*markRead\(\);\s*\}\);[\s\S]*?await loadReactions\(/,
    );
    // Per message: a read of earlier messages' reactions says nothing about the others.
    expect(thread).toContain(
      "part.filter((id) => readNo > (newestReactionReadApplied.get(id) ?? 0))",
    );
  });

  it("reads who the thread is with on a catch-up too, until it is known", () => {
    // A load that failed on mount must not leave a received request without "Report or block".
    expect(thread).toContain("otherKnown ? null : getConversationOther(conversationId),");
    // Known once their profile was read too: a name that could not be read is asked for again, and an answer
    // without the name never replaces one that has it.
    expect(thread).toMatch(
      /if \(o && \(o\.profileRead \|\| !otherKnown\)\) \{[\s\S]{0,160}?otherKnown = o\.profileRead;\s*setOther\(o\);\s*\}/,
    );
  });

  it("takes a live Accept only onto a thread that was read, and reads one that was not", () => {
    expect(thread).toContain(
      "setAcceptedBy((prev) => (prev === null ? prev : mergeAccepted(prev, next)));",
    );
    expect(thread).toContain("if (accepted !== null) agreedRead = true;");
    expect(thread).toMatch(
      /const readIfNeverRead = \(\) => \{\s*if \(!agreedRead\) void catchUp\(\);\s*\};/,
    );
    expect(thread.split("readIfNeverRead();").length - 1).toBe(2);
  });

  it("is a new page for each conversation", () => {
    // A send or an Accept still out for the chat just left must not land in the next one.
    expect(thread).toContain("remountDeps: ({ params }) => params.conversationId,");
    expect(thread).toMatch(
      /if \(leftRef\.current\) return;\s*await navigate\(\{ to: "\/messages", replace: true \}\);/,
    );
  });
});

/**
 * The consent rule's wiring. messages-thread-consent.test.tsx renders the page and checks what it does; these pin
 * the lines that do it, so a later edit that moves one shows up here by name.
 */
describe("conversation thread message box", () => {
  const submit = thread.slice(thread.indexOf("const submit = async"));

  it("decides what the box allows in one place, from the request view and the thread's problem", () => {
    expect(thread).toMatch(
      /composerState\(\{\s*view: requestView,\s*problem,\s*messagingAllowed: messagingDecision\.allowed,\s*blockedByMe,\s*\}\)/,
    );
    expect(thread).toContain("disabled={composer.locked}");
    expect(thread).toContain(
      "disabled={sending || !composer.canSend || (!text.trim() && !pendingFile)}",
    );
    expect(thread).toContain("const canSendNow = composer.canSend;");
  });

  it("stops a send that the box does not allow before anything is uploaded or sent", () => {
    const guard = submit.indexOf("if (!composer.canSend) return;");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(submit.indexOf("uploader.ensure()"));
    expect(guard).toBeLessThan(submit.indexOf("sendMessage("));
  });

  it("reads the thread again before a first message, and stops if the other person wrote first", () => {
    // Asked of the thread as it is after the upload, not as it was when Send was tapped.
    const opening = submit.indexOf("if (latestRequestView.current.opening) {");
    expect(opening).toBeGreaterThan(-1);
    expect(opening).toBeGreaterThan(submit.indexOf("uploader.ensure()"));
    expect(opening).toBeLessThan(submit.indexOf("sendMessage("));
    expect(submit).not.toContain("requestView.opening");
    expect(submit).toMatch(
      /if \(latestRequestView\.current\.opening\) \{[\s\S]*?const \{ messages: latest \} = await listMessagePage\(conversationId\);\s*if \(requestArrivedFirst\(latest, user\?\.id\)\) \{[\s\S]*?return;\s*\}\s*\}\s*const sent = await sendMessage\(/,
    );
    expect(thread).toContain("latestRequestView.current = requestView;");
  });

  it("forgets what it held, who had agreed included, when it loads again on the same page", () => {
    // A conversation is a page of its own (remountDeps), so the load runs again on one page only when the signed-in
    // member changes. Who has agreed is only ever added to, so it is emptied before that load.
    expect(thread).toMatch(/setOther\(null\);\s*setAcceptedBy\(null\);\s*setProblem\(null\);/);
  });

  it("shows Accept and Decline only to the person the request is for", () => {
    expect(thread).toMatch(
      /\{requestView\.isRequest && problem !== "gone" && \(\s*<MessageRequestBanner/,
    );
    expect(thread).toMatch(
      /\{composer\.notice === "sender-note" && \(\s*<MessageRequestSenderNote/,
    );
  });

  it("never names a profile this member cannot read", () => {
    expect(thread).toContain("const otherName = other?.named ? other.display_name : null;");
    expect(thread).toMatch(
      /<MessageRequestSenderNote id="message-request-note" name=\{otherName\} \/>/,
    );
  });
});
