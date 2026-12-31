import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetAuthInFlightForTests,
  authRequestBlocked,
  authRequestEndedMessage,
  describesAuthRequest,
  onAuthRequestSettled,
  sameAccount,
  signInSlowMessage,
  SIGN_UP_SLOW_MESSAGE,
  startAuthRequest,
} from "@/lib/auth-in-flight";

const authListeners = vi.hoisted(() => [] as ((event: string) => void)[]);
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: (cb: (event: string) => void) => {
        authListeners.push(cb);
        return {
          data: {
            subscription: { unsubscribe: () => authListeners.splice(authListeners.indexOf(cb), 1) },
          },
        };
      },
    },
  },
}));

const authEvent = (event: string) => {
  for (const listener of [...authListeners]) listener(event);
};

/**
 * At most one account has an email sign-in or sign-up out per page load (supabase-js cannot cancel either, and a late
 * answer replaces the stored session). A sign-in for the same account may start again, until an answer has signed the
 * tab in; that holds until the tab signs out.
 */

type Answer = { data: { session: unknown } };
const SIGNED_IN: Answer = { data: { session: { access_token: "t" } } };
const NO_SESSION: Answer = { data: { session: null } };

function deferred() {
  let resolve!: (value: Answer) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Answer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const pending = () => new Promise<Answer>(() => {});

const A = "a@example.com";
const B = "b@example.com";
const SIGNING_IN_A = `Still signing in to ${A}. Wait a moment, or start over.`;
const CREATING_A = `Still creating the account for ${A}. Wait a moment, then try again, or reload this page if nothing happens. If it goes through, we'll email a confirmation link to ${A}.`;

/** Lets the request's settle and the ledger's release run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  __resetAuthInFlightForTests();
  authListeners.length = 0;
});

describe("auth-in-flight", () => {
  it("blocks nothing while nothing is out", () => {
    expect(authRequestBlocked("signin", A)).toBeNull();
    expect(authRequestBlocked("signup", A)).toBeNull();
    expect(authRequestBlocked("oauth")).toBeNull();
  });

  it("while a sign-in is out, refuses another account, any sign-up and OAuth, naming the account trimmed and lowercased", () => {
    void startAuthRequest("signin", "  A@Example.com ", pending);
    const refusal = { message: SIGNING_IN_A, startOver: true };
    expect(authRequestBlocked("signin", B)).toEqual(refusal);
    expect(authRequestBlocked("signup", A)).toEqual(refusal);
    expect(authRequestBlocked("signup", B)).toEqual(refusal);
    expect(authRequestBlocked("oauth")).toEqual(refusal);
  });

  it("lets the same account sign in again, whatever the case and surrounding spaces", () => {
    void startAuthRequest("signin", A, pending);
    expect(authRequestBlocked("signin", " A@Example.COM ")).toBeNull();
    expect(sameAccount(" A@Example.COM ", A)).toBe(true);
    expect(sameAccount(B, A)).toBe(false);
  });

  it("while a sign-up is out, refuses everything, a sign-in for the same email included, and names the reload without offering Start over", () => {
    void startAuthRequest("signup", A, pending);
    const refusal = { message: CREATING_A, startOver: false };
    expect(authRequestBlocked("signin", A)).toEqual(refusal);
    expect(authRequestBlocked("signup", A)).toEqual(refusal);
    expect(authRequestBlocked("oauth")).toEqual(refusal);
  });

  it("throws and never starts a request it refuses", () => {
    void startAuthRequest("signin", A, pending);
    const start = vi.fn(() => Promise.resolve(NO_SESSION));
    expect(() => startAuthRequest("signin", B, start)).toThrow(SIGNING_IN_A);
    expect(() => startAuthRequest("signup", A, start)).toThrow(SIGNING_IN_A);
    expect(start).not.toHaveBeenCalled();
  });

  it("holds nothing when start() throws before any request goes out", () => {
    expect(() =>
      startAuthRequest("signin", A, () => {
        throw new Error("supabase env missing");
      }),
    ).toThrow("supabase env missing");
    expect(authRequestBlocked("signin", B)).toBeNull();
    expect(authRequestBlocked("oauth")).toBeNull();
  });

  it("releases the account when the request answers without a session, and when it fails", async () => {
    const refused = deferred();
    const answer = startAuthRequest("signin", A, () => refused.promise);
    refused.resolve(NO_SESSION);
    await expect(answer).resolves.toBe(NO_SESSION);
    await settle();
    expect(authRequestBlocked("oauth")).toBeNull();

    const bad = deferred();
    const failure = new Error("network");
    const failed = startAuthRequest("signup", B, () => bad.promise);
    bad.reject(failure);
    await expect(failed).rejects.toBe(failure);
    await settle();
    expect(authRequestBlocked("oauth")).toBeNull();
  });

  it("holds a same-account sign-in until every try has answered", async () => {
    const first = deferred();
    const second = deferred();
    const one = startAuthRequest("signin", A, () => first.promise);
    const two = startAuthRequest("signin", "A@EXAMPLE.COM", () => second.promise);

    first.resolve(NO_SESSION);
    await expect(one).resolves.toBe(NO_SESSION);
    await settle();
    expect(authRequestBlocked("signin", B)?.message).toBe(SIGNING_IN_A);

    second.resolve(NO_SESSION);
    await expect(two).resolves.toBe(NO_SESSION);
    await settle();
    expect(authRequestBlocked("signin", B)).toBeNull();
  });
});

describe("once an answer carries a session", () => {
  it("keeps the account held and refuses every request, the same account included, and tells no listener", async () => {
    const heard = vi.fn();
    onAuthRequestSettled(heard);
    const grant = deferred();
    const answer = startAuthRequest("signin", A, () => grant.promise);
    grant.resolve(SIGNED_IN);
    await expect(answer).resolves.toBe(SIGNED_IN);
    await settle();

    const refusal = { message: SIGNING_IN_A, startOver: true };
    expect(authRequestBlocked("signin", A)).toEqual(refusal);
    expect(authRequestBlocked("signin", B)).toEqual(refusal);
    expect(authRequestBlocked("oauth")).toEqual(refusal);
    expect(heard).not.toHaveBeenCalled();
  });

  it("stays held when an older try signed in and a newer try for the same account is refused", async () => {
    const heard = vi.fn();
    onAuthRequestSettled(heard);
    const first = deferred();
    const second = deferred();
    const one = startAuthRequest("signin", A, () => first.promise);
    const two = startAuthRequest("signin", A, () => second.promise);

    first.resolve(SIGNED_IN);
    await one;
    second.reject(new Error("refused"));
    await expect(two).rejects.toThrow("refused");
    await settle();
    expect(authRequestBlocked("signin", B)?.message).toBe(SIGNING_IN_A);
    expect(heard).not.toHaveBeenCalled();
  });

  it("releases the account once this tab signs out, telling no listener, and no other event releases it", async () => {
    const heard = vi.fn();
    onAuthRequestSettled(heard);
    const grant = deferred();
    const answer = startAuthRequest("signin", A, () => grant.promise);
    grant.resolve(SIGNED_IN);
    await answer;
    await settle();

    for (const event of ["INITIAL_SESSION", "SIGNED_IN", "TOKEN_REFRESHED", "USER_UPDATED"]) {
      authEvent(event);
    }
    expect(authRequestBlocked("signin", B)?.message).toBe(SIGNING_IN_A);

    authEvent("SIGNED_OUT");
    expect(authRequestBlocked("signin", B)).toBeNull();
    expect(authRequestBlocked("oauth")).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(authListeners).toHaveLength(0);
  });

  it("after signing out, still holds the account while another try for it is out, until that one answers", async () => {
    const first = deferred();
    const second = deferred();
    void startAuthRequest("signin", A, () => first.promise);
    const two = startAuthRequest("signin", A, () => second.promise);
    first.resolve(SIGNED_IN);
    await settle();

    authEvent("SIGNED_OUT");
    expect(authRequestBlocked("signin", B)?.message).toBe(SIGNING_IN_A);
    expect(authRequestBlocked("signin", A)).toBeNull();

    second.resolve(NO_SESSION);
    await two;
    await settle();
    expect(authRequestBlocked("signin", B)).toBeNull();
  });

  it("holds a sign-up whose answer signed the tab in as a sign-in: its words and Start over, never the confirmation email", async () => {
    const created = deferred();
    const request = startAuthRequest("signup", A, () => created.promise);
    created.resolve(SIGNED_IN);
    await request;
    await settle();
    expect(authRequestBlocked("signin", A)).toEqual({ message: SIGNING_IN_A, startOver: true });
  });
});

describe("when the held request settles without signing in", () => {
  it("tells each listener once, after every same-account try has answered, naming the account", async () => {
    const heard = vi.fn();
    onAuthRequestSettled(heard);
    const first = deferred();
    const second = deferred();
    const one = startAuthRequest("signin", ` ${A} `, () => first.promise);
    const two = startAuthRequest("signin", "A@EXAMPLE.COM", () => second.promise);

    first.reject(new Error("refused"));
    await expect(one).rejects.toThrow("refused");
    await settle();
    expect(heard).not.toHaveBeenCalled();

    second.resolve(NO_SESSION);
    await expect(two).resolves.toBe(NO_SESSION);
    await settle();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledWith({ kind: "signin", account: A });
  });

  it("tells a listener nothing once it has unsubscribed, and a sign-up settles the same way", async () => {
    const gone = vi.fn();
    const heard = vi.fn();
    onAuthRequestSettled(gone)();
    onAuthRequestSettled(heard);
    const created = deferred();
    const request = startAuthRequest("signup", A, () => created.promise);
    created.resolve(NO_SESSION);
    await request;
    await settle();
    expect(gone).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalledWith({ kind: "signup", account: A });
  });

  it("recognises what still says a sign-in is out: its refusal, and its slow message for that account however typed", () => {
    const signin = { kind: "signin" as const, account: A };
    expect(signInSlowMessage(" A@Example.COM ")).toBe(
      `Signing in to ${A} is taking longer than expected. Check your connection and try again.`,
    );
    expect(describesAuthRequest(SIGNING_IN_A, signin)).toBe(true);
    expect(describesAuthRequest(signInSlowMessage(" A@Example.COM "), signin)).toBe(true);

    expect(describesAuthRequest(null, signin)).toBe(false);
    expect(describesAuthRequest(signInSlowMessage(B), signin)).toBe(false);
    expect(
      describesAuthRequest(`Still signing in to ${B}. Wait a moment, or start over.`, signin),
    ).toBe(false);
    expect(describesAuthRequest("Email or password is incorrect.", signin)).toBe(false);
    expect(describesAuthRequest(CREATING_A, signin)).toBe(false);
  });

  it("recognises a sign-up's refusal, but not a sign-in's slow message, as saying the sign-up is out", () => {
    const signup = { kind: "signup" as const, account: A };
    expect(describesAuthRequest(CREATING_A, signup)).toBe(true);
    expect(describesAuthRequest(signInSlowMessage(A), signup)).toBe(false);
    expect(describesAuthRequest(SIGNING_IN_A, signup)).toBe(false);
    expect(describesAuthRequest(SIGN_UP_SLOW_MESSAGE, signup)).toBe(false);
  });

  it("says the request has ended, naming the account", () => {
    expect(authRequestEndedMessage({ kind: "signin", account: A })).toBe(
      `Signing in to ${A} didn't go through. You can try again now.`,
    );
    expect(authRequestEndedMessage({ kind: "signup", account: A })).toBe(
      `Creating the account for ${A} has finished. If it went through, a confirmation link is on its way to ${A}. If not, you can try again now.`,
    );
  });
});
