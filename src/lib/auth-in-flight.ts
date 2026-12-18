import { supabase } from "@/integrations/supabase/client";

/**
 * The email sign-in or sign-up /auth has out, so the page never has requests for two different accounts out at once.
 *
 * supabase-js cannot cancel a password grant or a sign-up: neither takes a signal, and when the answer comes, however
 * late, it stores the session (replacing whatever is stored) and fires SIGNED_IN, which takes the member on as that
 * account. With two accounts out, the one that lands last would win, even in the middle of the other one's redirect.
 * So while one account is out, /auth refuses a sign-in for another account, any sign-up and Google/Apple, and names
 * the account it is waiting for. A sign-in for the same account may start again, since any answer is that account.
 *
 * An answer that carries a session has stored it already, but supabase-js can hold SIGNED_IN back while it is still
 * starting up (it first refreshes an expired session it had stored). So once an answer signs this tab in, the account
 * stays held and nothing new starts, the same account included, until this tab signs out (SIGNED_OUT) or the page
 * reloads. /auth's own redirect after SIGNED_IN reloads the page; if the member had left /auth, the root's listener
 * takes them on without a reload, and the hold lasts until they sign out.
 *
 * The request outlives the page component (Back, then /auth again), so this is module state: one per page load.
 * Reloading is the only cancel: unloading the document cancels its fetches, so supabase-js never stores that session,
 * and the new page starts with nothing held. A held sign-in offers it ("Start over"); a sign-up only names it in its
 * words, since a second create could carry another role or birth date than the first one sent. A sign-up whose answer
 * has signed this tab in is held as a sign-in: the account exists, and reloading takes them on as it.
 *
 * Only email requests are held. A Google/Apple popup still open after Back and /auth again does not stop an email
 * sign-in, and if it completes it signs the tab in as that account, as it did before this ledger.
 *
 * When the held request settles without signing in, onAuthRequestSettled tells the page, so it can take back whatever
 * it still says about that request being out (its refusal, its slow message, the notice on arrival): a page that
 * dropped the answer (another account in the field, a newer submit, a remount) would otherwise ask the member to wait
 * for nothing.
 */

/**
 * How long /auth waits for a sign-in or a sign-up to answer before it says so. Not a cancel (see above): a late answer
 * still counts.
 */
export const AUTH_REQUEST_DEADLINE_MS = 15_000;

type AuthRequestKind = "signin" | "signup";

/** Why a new request cannot start; `startOver` when reloading the page is the way to cancel the one held. */
export type AuthRefusal = { message: string; startOver: boolean };

/** A request /auth holds: its kind and its account (the email trimmed and lowercased, as every message names it). */
export type HeldAuthRequest = { kind: AuthRequestKind; account: string };

type Held = HeldAuthRequest & { count: number; signedIn: boolean };

let held: Held | null = null;

const settleListeners = new Set<(request: HeldAuthRequest) => void>();

const accountOf = (email: string) => email.trim().toLowerCase();

/** Whether two typed emails are the same account (case and surrounding spaces ignored). */
export const sameAccount = (a: string, b: string) => accountOf(a) === accountOf(b);

/** What the form (and its toast) says when a sign-in for `email` is past the deadline. */
export const signInSlowMessage = (email: string) =>
  `Signing in to ${accountOf(email)} is taking longer than expected. Check your connection and try again.`;

export const SIGN_UP_SLOW_MESSAGE =
  "Creating your account is taking longer than expected. If nothing happens, reload this page. If the account was created, the confirmation email will still arrive.";

const refusalFor = ({
  kind,
  account,
  signedIn,
}: HeldAuthRequest & { signedIn?: boolean }): AuthRefusal =>
  kind === "signin" || signedIn
    ? { message: `Still signing in to ${account}. Wait a moment, or start over.`, startOver: true }
    : {
        message: `Still creating the account for ${account}. Wait a moment, then try again, or reload this page if nothing happens. If it goes through, we'll email a confirmation link to ${account}.`,
        startOver: false,
      };

/** Null when a request of `kind` for `email` may start now; otherwise what to tell the member. */
export function authRequestBlocked(
  kind: AuthRequestKind | "oauth",
  email = "",
): AuthRefusal | null {
  if (!held) return null;
  const sameSignIn =
    kind === "signin" && held.kind === "signin" && held.account === accountOf(email);
  if (sameSignIn && !held.signedIn) return null;
  return refusalFor(held);
}

/** Whether `text` says that `request` is still out: its refusal, or, for a sign-in, the form's slow message. */
export const describesAuthRequest = (text: string | null, request: HeldAuthRequest) =>
  text !== null &&
  (text === refusalFor(request).message ||
    (request.kind === "signin" && text === signInSlowMessage(request.account)));

/** What the page says instead, once `request` has settled without signing this tab in. */
export const authRequestEndedMessage = ({ kind, account }: HeldAuthRequest) =>
  kind === "signin"
    ? `Signing in to ${account} didn't go through. You can try again now.`
    : `Creating the account for ${account} has finished. If it went through, a confirmation link is on its way to ${account}. If not, you can try again now.`;

/**
 * Calls `listener` each time the held request settles without signing in and nothing is held any more (for a
 * same-account sign-in, once every try has answered). Returns the unsubscribe.
 */
export function onAuthRequestSettled(listener: (request: HeldAuthRequest) => void): () => void {
  settleListeners.add(listener);
  return () => {
    settleListeners.delete(listener);
  };
}

/**
 * Starts the request with `start()` and holds its account until it settles, or, once an answer carries a session, until
 * this tab signs out (see above). Throws, without calling `start()`, when authRequestBlocked refuses it. The
 * promise returned settles as the request does.
 */
export function startAuthRequest<T extends { data: { session: unknown } }>(
  kind: AuthRequestKind,
  email: string,
  start: () => Promise<T>,
): Promise<T> {
  const refusal = authRequestBlocked(kind, email);
  if (refusal) throw new Error(refusal.message);
  // Called before anything is held: when it throws, no request went out.
  const request = start();
  const entry = held ?? { kind, account: accountOf(email), count: 0, signedIn: false };
  held = entry;
  entry.count += 1;
  return request
    .then((answer) => {
      if (answer.data.session && !entry.signedIn) {
        entry.signedIn = true;
        const { data } = supabase.auth.onAuthStateChange((event) => {
          if (event !== "SIGNED_OUT") return;
          data.subscription.unsubscribe();
          // Nothing is left to take them on. A same-account try still out holds the account until it answers.
          entry.signedIn = false;
          if (entry.count === 0) held = null;
        });
      }
      return answer;
    })
    .finally(() => {
      entry.count -= 1;
      if (entry.count > 0 || entry.signedIn) return;
      held = null;
      const settled = { kind: entry.kind, account: entry.account };
      for (const listener of [...settleListeners]) listener(settled);
    });
}

export function __resetAuthInFlightForTests() {
  held = null;
  settleListeners.clear();
}
