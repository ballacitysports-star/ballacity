import { createFileRoute, Link } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import type { User } from "@supabase/supabase-js";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable";
import { useAuth } from "@/hooks/use-auth";
import { trackSigninEvent } from "@/lib/auth-signin-telemetry";
import { classifyOAuthFailure } from "@/lib/oauth-outcome";
import { sanitizeNextPath } from "@/lib/safe-next-path";
import { readLastVisited } from "@/lib/last-visited";
import { postAuthDestination } from "@/lib/post-auth-destination";
import { clearOAuthProvider, oauthNextForPage, stashOAuthProvider } from "@/lib/oauth-next";
import { validateCredentials } from "@/lib/auth-credentials";
import {
  AUTH_REQUEST_DEADLINE_MS,
  SIGN_UP_SLOW_MESSAGE,
  authRequestBlocked,
  authRequestEndedMessage,
  describesAuthRequest,
  onAuthRequestSettled,
  sameAccount,
  signInSlowMessage,
  startAuthRequest,
  type AuthRefusal,
  type HeldAuthRequest,
} from "@/lib/auth-in-flight";
import { noticePastDeadline } from "@/lib/past-deadline";
import { userErrorMessage } from "@/lib/user-error";
import { RolePicker } from "@/components/RolePicker";
import { ConfirmEmailPanel } from "@/components/auth/ConfirmEmailPanel";
import {
  EMPTY_DOB,
  MONTHS,
  checkDobParts,
  isAccountSetupEscape,
  stashPendingDob,
  type DobParts,
} from "@/lib/age-verification";
import {
  SETUPS,
  START_AS_KEY,
  type SetupId,
  accountTypeForSetup,
  canChooseRole,
  clearStartHint,
  hrefForSetup,
  isAccountType,
  roleOfSetup,
  setPendingAccountType,
  startSetupOf,
} from "@/lib/account-type";
import { LegalConsent, allAccepted, emptyConsentValue } from "@/components/legal/LegalConsent";
import {
  currentAcceptances,
  stashPendingConsent,
  usePublishedLegalDocuments,
} from "@/lib/legal-consent";

const RATE_LIMITED = "Too many attempts. Wait a few minutes and try again.";

/**
 * What the sign-in form shows for a Supabase Auth refusal. The few refusals a person can fix get their own words
 * (Supabase Auth names them in `code`); anything else reads as userErrorMessage reads it, never as the raw text.
 */
const AUTH_ERROR_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    "weak_password",
    "That password is too easy to guess. Choose a longer one with a mix of letters and numbers.",
  ],
  ["user_already_exists", "An account with this email already exists. Try signing in."],
  ["email_exists", "An account with this email already exists. Try signing in."],
  ["email_address_invalid", "Enter a valid email address."],
  [
    "over_email_send_rate_limit",
    "Too many emails were sent to this address. Wait a few minutes and try again.",
  ],
  ["over_request_rate_limit", RATE_LIMITED],
]);

function authErrorMessage(err: unknown, fallback: string): string {
  const e = err && typeof err === "object" ? (err as { code?: unknown; status?: unknown }) : {};
  const own = typeof e.code === "string" ? AUTH_ERROR_MESSAGES.get(e.code) : undefined;
  if (own) return own;
  if (e.status === 429) return RATE_LIMITED;
  return userErrorMessage(err, fallback);
}

export const Route = createFileRoute("/auth")({
  head: () =>
    pageHead({
      path: "/auth",
      title: "Sign in — BallaCity",
      description:
        "Sign in or create a BallaCity account to post when you're free, get invited to pickup games and host your own.",
      noindex: true,
    }),
  validateSearch: (s: Record<string, unknown>) => {
    const next = sanitizeNextPath(s.next);
    // `mode=signup` opens on "Create account", for links from a shared game.
    const mode = s.mode === "signup" ? ("signup" as const) : undefined;
    return { ...(next ? { next } : {}), ...(mode ? { mode } : {}) };
  },
  component: AuthPage,
});

function AuthPage() {
  const { next, mode: modeFromLink } = Route.useSearch();
  const { user, loading } = useAuth();
  // Consent must be recorded against the version that is actually published,
  // not the bundled fallback — otherwise every signup stores a stale version
  // string and LegalReacceptGate re-gates the user immediately after. The
  // query is already warm here because <LegalConsent> shares its key.
  const { published: publishedLegal } = usePublishedLegalDocuments();
  const [mode, setMode] = useState<"signin" | "signup">(
    modeFromLink === "signup" ? "signup" : "signin",
  );
  // A `next` that points at an account-setup escape (guardian consent, the
  // Parent Center, safety/legal reading) has no player/team/trainer/gym
  // answer to give — AuthGate itself skips the type gate on those routes, so
  // asking here would only strand a brand-new guardian one step before the
  // screen they were emailed a link to.
  const isGuardianEntry = !!next && isAccountSetupEscape(next);
  const [signupStep, setSignupStep] = useState<"type" | "form">(isGuardianEntry ? "form" : "type");
  // What they chose to do, and the account type the database stores for it (a
  // parent is stored as a player; see SetupId).
  const [setup, setSetup] = useState<SetupId | null>(isGuardianEntry ? "player" : null);
  const accountType = setup ? accountTypeForSetup(setup) : null;
  const role = setup ? roleOfSetup(setup) : null;
  // Mandatory at signup: no account is activated without a date of birth.
  const [dob, setDob] = useState<DobParts>(EMPTY_DOB);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Set once sign-up has created the account but the email still needs confirming:
  // the form gives way to a panel that stays put, with a way to send it again.
  const [confirmEmail, setConfirmEmail] = useState<string | null>(null);
  // Set when a sign-in was refused only because the email is unconfirmed.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  // Never pre-checked: the user must tick each document themselves.
  const [consent, setConsent] = useState(emptyConsentValue);
  const consentOk = allAccepted(consent);
  // Inline, field-associated validation messages (toasts alone are invisible to
  // screen readers and vanish before a user can act on them).
  const [errors, setErrors] = useState<{
    type: string | null;
    dob: string | null;
    email: string | null;
    password: string | null;
    consent: string | null;
    form: string | null;
  }>({ type: null, dob: null, email: null, password: null, consent: null, form: null });
  const dobRef = useRef<HTMLSelectElement | null>(null);
  const summaryRef = useRef<HTMLDivElement | null>(null);

  // Non-null while we're inside the post-provider grace window (see oauth()).
  const [waitingProvider, setWaitingProvider] = useState<string | null>(null);
  // Monotonic token: bumping it cancels any in-flight session poll.
  const waitingRef = useRef(0);
  // The request whose answers the form still shows. supabase-js cannot cancel a sign-in (see auth-in-flight), so a new
  // submit, a mode switch, the Forgot password button or leaving the page moves this on and an older answer changes
  // nothing here.
  const attemptRef = useRef(0);
  // Set once this tab has signed in (SIGNED_IN, or a sign-in answer that carries a session, since supabase-js can hold
  // SIGNED_IN back): the redirect is taking them on, so slow and failure messages stay quiet.
  const signedIn = useRef(false);
  // The refusal shown with a Start over button (a held sign-in), so the button shows only beside that text.
  const [startOverFor, setStartOverFor] = useState<string | null>(null);
  // The held request (see auth-in-flight) that last settled, for the effect below.
  const [settledRequest, setSettledRequest] = useState<HeldAuthRequest | null>(null);

  useEffect(() => {
    // Back on /auth while an earlier visit's request is still out (anything held refuses Google/Apple): say so before
    // they start another. Read here, never during render: the page is also rendered on the server.
    const held = authRequestBlocked("oauth");
    if (held) {
      if (held.startOver) setStartOverFor(held.message);
      setNotice(held.message);
    }
    const stopListening = onAuthRequestSettled(setSettledRequest);
    return () => {
      stopListening();
      waitingRef.current += 1;
      attemptRef.current += 1; // nothing is shown or toasted for a page that is gone
    };
  }, []);

  // A held request has settled without signing in. If the page still says it is out (its refusal, the notice on
  // arrival, a sign-in's slow message), say instead that it has ended: its answer may have been dropped (another
  // account in the field, a newer submit, a remount), and the member would wait for nothing. If the submit's own answer
  // comes after this, it replaces the ended status. Not once this tab has signed in: the redirect is taking them on.
  useEffect(() => {
    if (!settledRequest || signedIn.current) return;
    const stale = (text: string | null) => describesAuthRequest(text, settledRequest);
    if (!stale(errors.form) && !stale(errors.type) && !stale(notice)) return;
    setErrors((p) => ({
      ...p,
      form: stale(p.form) ? null : p.form,
      type: stale(p.type) ? null : p.type,
    }));
    // A status, not an error: nothing failed that the member did just now, and focus stays where they are typing.
    setNotice(authRequestEndedMessage(settledRequest));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per settle, against what is on screen then
  }, [settledRequest]);

  // Never let a stalled network call trap the user on the sign-in form: every
  // await between "submit succeeded" and "leave /auth" is bounded, and the
  // fallback always continues (AuthGate re-runs the same check server-side).
  const withTimeout = async <T,>(op: PromiseLike<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve(op),
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  /** `undefined` when the check could not tell; the caller then carries on as if not. */
  const needsAccountType = async (
    currentUser: User | null | undefined,
  ): Promise<boolean | undefined> => {
    if (!currentUser) return undefined;
    const query = supabase
      .from("profiles")
      .select("account_type")
      .eq("id", currentUser.id)
      .maybeSingle();
    const res = await withTimeout(query, 2500, null as unknown as Awaited<typeof query> | null);
    if (!res) {
      console.warn("[auth] account type check timed out; continuing");
      return undefined;
    }
    const { data, error } = res;
    if (error) {
      console.warn("[auth] account type check failed", error.message);
      return undefined;
    }
    const t = (data as { account_type?: string } | null)?.account_type;
    return !isAccountType(t);
  };

  const leave = (dest: string) => {
    // Hard reload keeps mobile webviews / OAuth popups in sync with the
    // freshly-hydrated session; a client-side navigate can race with the
    // AuthGate's own loading flip.
    window.location.replace(dest);
    // If the document load never takes (proxy hiccup, blocked replace), retry
    // once with an assignment so the user isn't left staring at the form.
    window.setTimeout(() => {
      if (window.location.pathname === "/auth") window.location.href = dest;
    }, 2500);
  };

  // The session effect, the auth listener and a fresh `user` all call goPostAuth
  // for one sign-in, and clearing the hint is itself a user update that raises
  // another. Once one of them has used the hint the rest stand down: a later one
  // sees no hint and would send the member to the feed instead of their setup.
  const usedStartHint = useRef(false);
  // The page stashed by the Google/Apple button, read once for this page (see
  // oauthNextForPage): the calls below for one sign-in must all agree on it, even
  // when the root's sign-in listener removes it from storage in between.
  const oauthNext = useRef<ReturnType<typeof oauthNextForPage> | null>(null);
  if (oauthNext.current === null && typeof window !== "undefined") {
    oauthNext.current = oauthNextForPage();
  }

  const goPostAuth = async (currentUser: User | null | undefined = user) => {
    if (usedStartHint.current) return;
    // Some mobile in-app browsers strip the `next` query on redirects; fall
    // back to a same-origin referrer so users never get bounced back to
    // marketing. Read this before the account-type check so a guardian
    // arriving via `next` still has it available below.
    let referrer: string | undefined;
    try {
      const ref = document.referrer;
      if (ref) {
        const u = new URL(ref);
        if (u.origin === window.location.origin) {
          referrer = sanitizeNextPath(`${u.pathname}${u.search}${u.hash}`);
        }
      }
    } catch {
      /* ignore */
    }

    // A page stashed before a Google/Apple round trip stands in for a missing
    // `next` (see postAuthDestination), so /auth agrees with the root listener.
    const savedNext = oauthNext.current?.get();
    const startSetup = startSetupOf(currentUser);
    const startDestination = startSetup ? hrefForSetup(startSetup) : undefined;
    const needsType = await needsAccountType(currentUser);
    const dest = postAuthDestination({
      next: sanitizeNextPath(next),
      savedNext,
      needsAccountType: needsType === true,
      startDestination,
      lastVisited: readLastVisited() ?? undefined,
      referrer,
    });
    // Used now, so it must not send a later sign-in in this tab there. An
    // account that still needs a type (or that the check could not answer for)
    // keeps it stashed for after the picker.
    if (savedNext && dest === savedNext && needsType === false) oauthNext.current?.used();
    // The account has a type, so the provider stash has done its job (it only routes a new social account to the
    // picker). Clear it here: the root listener clears it too, but only once its own onboarding check answers, and
    // leave() below is a full-page navigation that can discard that.
    if (needsType === false) clearOAuthProvider();
    // Once the hint is what sends them on it has done its job. Wait for that, or
    // the full-page navigation below can cancel the update and send them again.
    if (startDestination && dest === startDestination) {
      if (usedStartHint.current) return;
      usedStartHint.current = true;
      await withTimeout(clearStartHint(), 2000, undefined);
    }
    leave(dest);
  };

  useEffect(() => {
    if (!loading && user) void goPostAuth(user);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, user]);

  useEffect(() => {
    let cancelled = false;
    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled && data.session) void goPostAuth(data.session.user);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_IN" || event === "SIGNED_OUT") signedIn.current = event === "SIGNED_IN";
      if (
        session &&
        (event === "SIGNED_IN" || event === "INITIAL_SESSION" || event === "TOKEN_REFRESHED")
      ) {
        void goPostAuth(session.user);
      }
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cleanEmail = email.trim();

  /** Says why nothing new can start (see auth-in-flight); on the role step too, when `roleStep`. */
  const refuse = (r: AuthRefusal, roleStep = false) => {
    setStartOverFor(r.startOver ? r.message : null);
    setNotice(null);
    setErrors((p) => ({ ...p, form: r.message, ...(roleStep ? { type: r.message } : {}) }));
    // The same refusal again changes nothing on screen, so the focus effect below would not run: announce it here.
    summaryRef.current?.focus();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const attempt = ++attemptRef.current;
    const current = () => attemptRef.current === attempt;
    // Set when the sign-in's deadline passes: busy went then, and the member may have moved on to another account since.
    let late = false;
    // Whether an answer still belongs on the form: this is the request on screen, no sign-in has landed (the redirect
    // is taking them on), and an answer past the deadline is for the account still in the email field.
    const shows = () =>
      current() &&
      !signedIn.current &&
      (!late || sameAccount(emailRef.current?.value ?? "", cleanEmail));
    setErrors({ type: null, dob: null, email: null, password: null, consent: null, form: null });
    setUnconfirmed(false);
    setNotice(null);
    // Before any check or stash: a refused sign-up must not overwrite what the one still out has stashed.
    const blocked = authRequestBlocked(mode, cleanEmail);
    if (blocked) {
      refuse(blocked);
      return;
    }
    // The form is noValidate so messages can be inline and announced, which
    // means nothing else stops an empty or malformed submit from becoming a
    // real auth request with blank credentials. Check here, in reading order,
    // and put focus on the field to fix.
    const rejectCredentials = (): boolean => {
      const check = validateCredentials({ email, password });
      if (check.ok) return false;
      setErrors((p) => ({ ...p, [check.field]: check.message }));
      (check.field === "email" ? emailRef : passwordRef).current?.focus();
      return true;
    };
    if (mode === "signin" && rejectCredentials()) return;
    setBusy(true);
    try {
      if (mode === "signup") {
        if (!setup || !accountType || !role) {
          setErrors((p) => ({ ...p, type: "Pick a role first." }));
          toast.error("Pick a role first.");
          setSignupStep("type");
          return;
        }
        // Age is determined BEFORE the account exists. The date itself is only
        // parked locally; the server derives the age and cohort from it on the
        // first authenticated load (see /onboarding/age).
        const dobCheck = checkDobParts(dob);
        if (!dobCheck.ok) {
          setErrors((p) => ({ ...p, dob: dobCheck.message }));
          // eslint-disable-next-line local/no-raw-toast-error -- checkDobParts' own validation sentence, not an error's text.
          toast.error(dobCheck.message);
          dobRef.current?.focus();
          return;
        }
        // The date is entered after the role is chosen, so this is the first
        // point the role can be checked against it. Everything a parent or
        // guardian sets up needs an adult.
        if (!canChooseRole(role.id, dobCheck.cohort)) {
          const message = `${role.label} accounts are for adults. Choose another role to continue.`;
          setErrors((p) => ({ ...p, dob: message }));
          toast.error(message);
          dobRef.current?.focus();
          return;
        }
        if (rejectCredentials()) return;
        if (!consentOk) {
          const message = "Please agree to the Terms of Service and Privacy Policy to continue.";
          setErrors((p) => ({ ...p, consent: message }));
          toast.error(message);
          return;
        }

        // Signup may finish without a session (email confirmation), so the exact
        // accepted versions are parked and written on first authenticated load.
        stashPendingConsent(currentAcceptances(publishedLegal));
        setPendingAccountType(accountType);
        stashPendingDob(dobCheck.iso);

        const credentials = {
          email: cleanEmail,
          password,
          options: {
            emailRedirectTo: window.location.origin,
            data: {
              display_name: displayName.trim() || cleanEmail.split("@")[0],
              account_type: accountType,
              // Survives email confirmation on another device; read once by the
              // landing routes, which send them to it and then clear it. Not for
              // a guardian who came in on a consent link: that link is where
              // they are going.
              ...(isGuardianEntry ? {} : { [START_AS_KEY]: setup }),
              ...(setup === "child" || isGuardianEntry ? { is_guardian: true } : {}),
            },
          },
        };
        // Past the deadline the form stays locked and only says so: a second create could carry another role or birth
        // date than the one already sent, so the answer, however late, is what the form shows next.
        const { data, error } = await noticePastDeadline(
          startAuthRequest("signup", cleanEmail, () => supabase.auth.signUp(credentials)),
          AUTH_REQUEST_DEADLINE_MS,
          () => {
            if (current()) setNotice(SIGN_UP_SLOW_MESSAGE);
          },
        );
        if (!current()) return;
        if (error) throw error;
        // Supabase returns 200 with empty identities for already-registered emails.
        if (data.user && data.user.identities && data.user.identities.length === 0) {
          setErrors((p) => ({
            ...p,
            form: "An account with this email already exists. Try signing in.",
          }));
          toast.error("An account with this email already exists. Try signing in.");
          setMode("signin");
          return;
        }
        if (data.session) {
          toast.success("Account created!");
        } else {
          setConfirmEmail(cleanEmail);
        }
      } else {
        const { data, error } = await noticePastDeadline(
          startAuthRequest("signin", cleanEmail, () =>
            supabase.auth.signInWithPassword({ email: cleanEmail, password }),
          ),
          AUTH_REQUEST_DEADLINE_MS,
          () => {
            late = true;
            // The request runs on (see auth-in-flight), but the form is the member's again.
            setBusy(false);
            if (!current() || signedIn.current) return;
            console.warn(
              `[auth] no sign-in answer within ${AUTH_REQUEST_DEADLINE_MS} ms; still waiting`,
            );
            const message = signInSlowMessage(cleanEmail);
            setErrors((p) => ({ ...p, form: message }));
            toast.error(message);
          },
        );
        if (data.session) {
          // The session is stored, whichever try this is: SIGNED_IN will take them on, even if it comes late. Nothing on
          // the form is left to say (a slow message, a newer try's failure) but the refusal naming this account.
          signedIn.current = true;
          const held = authRequestBlocked("oauth")?.message;
          setErrors((p) => ({ ...p, form: p.form === held ? p.form : null }));
        }
        if (error) {
          if (!shows()) return;
          // This answer is what the form says now, in place of any status that the request has ended.
          setNotice(null);
          const msg = error.message?.toLowerCase() ?? "";
          if (msg.includes("invalid login") || msg.includes("invalid credentials")) {
            setErrors((p) => ({ ...p, form: "Email or password is incorrect." }));
            toast.error("Email or password is incorrect.", {
              description:
                "If you signed up with Google, continue with Google and set a password under Profile → Security, or use Forgot password to set one now.",
              action: {
                label: "Forgot password",
                onClick: () => void sendReset(),
              },
              duration: 8000,
            });
            return;
          }
          if (msg.includes("email not confirmed")) {
            setErrors((p) => ({ ...p, form: "Confirm your email first, then sign in." }));
            setUnconfirmed(true);
            return;
          }
          throw error;
        }
      }
    } catch (err) {
      if (!shows()) return;
      setNotice(null);
      const message = authErrorMessage(
        err,
        mode === "signup"
          ? "We couldn't create your account. Please try again."
          : "We couldn't sign you in. Please try again.",
      );
      setErrors((p) => ({ ...p, form: message }));
      toast.error(message);
    } finally {
      // Past the deadline busy went already, and may be a newer try's now.
      if (!late) setBusy(false);
      // The sign-up's slow status goes with its answer, whatever the answer was.
      if (mode === "signup" && current()) setNotice(null);
    }
  };

  const sendReset = async () => {
    if (!cleanEmail) {
      // The error summary takes focus, so the message is announced.
      setErrors((p) => ({ ...p, form: "Enter your email above, then tap Forgot password." }));
      return;
    }
    // Not for another account while one is out (see auth-in-flight): the page would stop naming the account a late
    // answer may still take them on as.
    const blocked = authRequestBlocked("signin", cleanEmail);
    if (blocked) {
      refuse(blocked);
      return;
    }
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (error) throw error;
      setErrors((p) => ({ ...p, form: null }));
      setNotice(`If ${cleanEmail} has an account, a reset link is on its way.`);
    } catch (err) {
      setNotice(null);
      setErrors((p) => ({
        ...p,
        form: authErrorMessage(err, "We couldn't send the reset email. Try again in a minute."),
      }));
    }
  };

  /** Sends the sign-up confirmation again; resolves to an error message, or null. */
  const resendConfirmation = async (addr: string): Promise<string | null> => {
    const { error } = await supabase.auth.resend({
      type: "signup",
      email: addr,
      options: { emailRedirectTo: window.location.origin },
    });
    return error
      ? authErrorMessage(error, "We couldn't send the email. Try again in a minute.")
      : null;
  };

  const switchMode = (nextMode: "signin" | "signup") => {
    // Not while the form is busy (a sign-up out, a sign-in still in time, Forgot password, or a Google/Apple sign-in
    // finishing). A sign-in's answer past its deadline no longer belongs on the other form.
    if (busy) return;
    attemptRef.current += 1;
    setMode(nextMode);
    setErrors({ type: null, dob: null, email: null, password: null, consent: null, form: null });
    setUnconfirmed(false);
    setNotice(null);
    if (nextMode === "signup") setSignupStep("type");
    // Name a request still out at once: on the role step, before they pick a role, a birth date and the consent boxes
    // for an account that cannot start yet; on the sign-in form, as the account a late answer may still take them on as.
    const blocked = authRequestBlocked("oauth");
    if (blocked) refuse(blocked, nextMode === "signup");
  };

  // Move focus to the error summary so it is announced immediately.
  useEffect(() => {
    if (errors.form) summaryRef.current?.focus();
  }, [errors.form]);

  const oauth = (provider: "google" | "apple", opts: { isRetry?: boolean } = {}) => {
    // Cheap synchronous consent guard before the tap gesture is consumed.
    if (mode === "signup" && !consentOk) {
      setErrors((p) => ({
        ...p,
        consent: "Please agree to the Terms of Service and Privacy Policy to continue.",
      }));
      toast.error("Please agree to the Terms of Service and Privacy Policy to continue.");
      return;
    }
    // Not while an email sign-in or sign-up is out (see auth-in-flight), a toast's Retry included. As cheap as the
    // guard above, so the tap gesture is still unspent for the helper.
    const blocked = authRequestBlocked("oauth");
    if (blocked) {
      refuse(blocked);
      return;
    }
    // CRITICAL: start the OAuth helper before storage writes, state updates,
    // telemetry, or toasts. Mobile Safari/Chrome can reject the vendor popup if
    // anything meaningful runs before the helper consumes the tap gesture.
    const promise = lovable.auth.signInWithOAuth(provider, {
      redirect_uri: window.location.origin,
      // Without this Google silently reuses the last account in the browser, so
      // after signing out there is no way to pick a different one.
      ...(provider === "google" ? { extraParams: { prompt: "select_account" } } : {}),
    });

    if (mode === "signup") stashPendingConsent(currentAcceptances(publishedLegal));

    const providerLabel = provider === "apple" ? "Apple" : "Google";
    if (mode === "signup" && accountType) {
      setPendingAccountType(accountType);
    }
    if (mode === "signup" && (setup === "child" || isGuardianEntry)) {
      try {
        window.localStorage.setItem("ballacity.pending_guardian", "1");
      } catch {
        /* storage unavailable */
      }
    }
    // Stash the intended destination so we can navigate to it AFTER the
    // session is confirmed. `redirect_uri` MUST stay a public same-origin URL —
    // passing protected routes to Google/Apple causes vendor rejection.
    oauthNext.current?.stash(next);
    stashOAuthProvider(provider);

    setBusy(true);
    trackSigninEvent(opts.isRetry ? "retry_clicked" : "attempt");

    const ua = navigator.userAgent;
    const isIOS = /iPad|iPhone|iPod/.test(ua);
    const isIOSChrome = isIOS && /CriOS/.test(ua);
    const isInAppWebview = /(FBAN|FBAV|Instagram|Line|Twitter|LinkedInApp|Snapchat|TikTok)/i.test(
      ua,
    );

    const browserGuidance = isIOSChrome
      ? "In iOS Chrome, tap the ••• menu → Settings → Content Settings → Block Pop-ups → off. Or open this page in Safari."
      : isIOS
        ? "In Safari, go to Settings → Safari → turn off Block Pop-ups, then retry."
        : isInAppWebview
          ? "This in-app browser blocks sign-in popups. Tap the ••• menu and choose 'Open in browser', then retry."
          : "Allow popups for this site in your browser settings, then retry.";

    let blockedReported = false;
    const showBlockedToast = (errorMessage?: string) => {
      if (!blockedReported) {
        blockedReported = true;
        trackSigninEvent("popup_blocked", { errorMessage: errorMessage ?? null });
      }
      toast.error(`${providerLabel} sign-in popup was blocked`, {
        description: browserGuidance,
        action: {
          label: "Retry",
          onClick: () => oauth(provider, { isRetry: true }),
        },
        cancel: {
          label: "Copy link",
          onClick: () => {
            trackSigninEvent("copy_link_clicked");
            void navigator.clipboard?.writeText(window.location.href);
            toast.success("Link copied — paste it in another browser");
          },
        },
        duration: 15000,
      });
    };

    // No hang timer: the popup stays open while the user completes Google's
    // account picker + password + 2FA, which can easily take 30–60s. Only
    // treat the sign-in as blocked/failed when the OAuth helper's promise
    // itself rejects or returns an error — that IS the signal that the
    // popup couldn't open. onAuthStateChange handles the success redirect.
    const reportVendorFailure = (raw: string) => {
      // Log the raw error so recurrences leave a diagnosable trail.
      console.error(`[auth] ${provider} sign-in failed:`, raw);
      trackSigninEvent("failure", { provider, errorMessage: raw });
      if (/vendor|provider|external_provider|oauth/i.test(raw)) {
        toast.error(`${providerLabel} sign-in was rejected by the provider`, {
          description: "Please retry from this screen. Your account setup choice is still saved.",
          action: {
            label: "Retry",
            onClick: () => oauth(provider, { isRetry: true }),
          },
          duration: 10000,
        });
      } else {
        // The raw text is logged and tracked above; the member gets plain words.
        toast.error(`${providerLabel} sign-in didn't work. Please try again.`);
      }
    };

    // iPhone Safari freezes the opener tab the moment the user switches to
    // the provider tab, so the helper's popup-closed watcher fires a bogus
    // "Sign in was cancelled". That signal is NOT proof of failure — keep
    // waiting for a session before showing anything scary. Classification
    // lives in @/lib/oauth-outcome so it can be unit-tested.

    const waitForSession = (raw: string) => {
      waitingRef.current += 1;
      const token = waitingRef.current;
      trackSigninEvent("inconclusive_wait", { provider, errorMessage: raw });
      setWaitingProvider(providerLabel);
      const startedAt = Date.now();
      const GRACE_MS = 120_000;
      const tick = async () => {
        if (waitingRef.current !== token) return; // superseded / unmounted
        const { data } = await supabase.auth.getSession();
        if (waitingRef.current !== token) return;
        if (data.session?.user) {
          waitingRef.current += 1; // stop further ticks and dedupe handling
          trackSigninEvent("success_after_wait", { provider });
          setWaitingProvider(null);
          void goPostAuth(data.session.user);
          return;
        }
        if (Date.now() - startedAt >= GRACE_MS) {
          waitingRef.current += 1;
          trackSigninEvent("wait_timeout", { provider, errorMessage: raw });
          setWaitingProvider(null);
          setBusy(false);
          toast.error(`We didn't hear back from ${providerLabel}`, {
            description: "Nothing was submitted. You can try signing in again.",
            action: {
              label: "Retry",
              onClick: () => oauth(provider, { isRetry: true }),
            },
            duration: 12000,
          });
          return;
        }
        window.setTimeout(() => void tick(), 1000);
      };
      void tick();
    };

    // Set when we enter the grace window, so `finally` leaves the button in
    // its "Finishing sign-in…" state instead of looking idle.
    let waiting = false;
    const handleAmbiguous = (raw: string) => {
      const outcome = classifyOAuthFailure(raw);
      if (outcome === "inconclusive") {
        waiting = true;
        waitForSession(raw);
      } else if (outcome === "popup_blocked") {
        showBlockedToast(raw);
      } else {
        reportVendorFailure(raw);
      }
    };

    promise
      .then((result) => {
        if (result?.error) {
          handleAmbiguous(result.error.message || "");
        } else if (!result?.redirected) {
          // Tokens were returned in-window and setSession was called.
          // Hard-reload bypasses router/state races in mobile webviews
          // (notably the Lovable Android app) where onAuthStateChange
          // fires but the client-side navigate never leaves /auth.
          trackSigninEvent("success", { provider });
          void supabase.auth.getSession().then(({ data }) => {
            void goPostAuth(data.session?.user ?? user);
          });
        } else {
          trackSigninEvent("success", { provider });
        }
      })
      .catch((err: unknown) => {
        handleAmbiguous(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!waiting) setBusy(false);
      });
  };

  // Beside a held sign-in's refusal. Reloading cancels its request (unloading cancels the fetch); if it had already
  // signed in, the new page takes them on as the account the refusal named.
  const startOverButton = (text: string | null) =>
    text && text === startOverFor ? (
      <span className="mt-2 block">
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="font-semibold underline"
        >
          Start over
        </button>
      </span>
    ) : null;

  // A status, never an error: on the role step too, so a request still out is named before they pick a role.
  const noticeStatus = notice ? (
    <p
      role="status"
      aria-live="polite"
      className="rounded-2xl border border-border bg-surface px-4 py-3 text-sm"
    >
      {notice}
      {startOverButton(notice)}
    </p>
  ) : null;

  return (
    <div className="page-shell-narrow min-h-dvh flex flex-col pb-12">
      <header className="flex items-center gap-2 px-4 py-3">
        {mode === "signup" && signupStep === "form" && !confirmEmail && !isGuardianEntry ? (
          <button
            type="button"
            onClick={() => setSignupStep("type")}
            disabled={busy}
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface disabled:opacity-50"
            aria-label="Back to role"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
        ) : (
          <Link
            to="/"
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
            aria-label="Back to home"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
        )}
        <h1 className="bar-title">
          {confirmEmail ? "Confirm your email" : mode === "signin" ? "Sign in" : "Create account"}
        </h1>
      </header>

      <div className="px-4 mt-6 space-y-5">
        <div className="text-center">
          <div className="font-display text-3xl font-bold">BallaCity</div>
          <p className="text-sm text-muted-foreground mt-1">
            Post when you're free. Get invited to play.
          </p>
        </div>

        {confirmEmail ? (
          <ConfirmEmailPanel
            email={confirmEmail}
            onResend={() => resendConfirmation(confirmEmail)}
            onChangeEmail={() => {
              setConfirmEmail(null);
              setPassword("");
              window.setTimeout(() => emailRef.current?.focus(), 0);
            }}
          />
        ) : mode === "signup" && signupStep === "type" ? (
          <>
            <RolePicker value={setup} onChange={setSetup} />
            <p className="text-center text-xs text-muted-foreground">
              You can add other profiles later and switch between them anytime.
            </p>

            {errors.type ? (
              <p role="alert" className="text-center text-xs font-semibold text-destructive">
                {errors.type}
                {startOverButton(errors.type)}
              </p>
            ) : null}
            {noticeStatus}

            <button
              onClick={() => {
                if (!setup) {
                  setErrors((p) => ({ ...p, type: "Pick a role to continue." }));
                  toast.error("Pick a role to continue.");
                  return;
                }
                setErrors((p) => ({ ...p, type: null }));
                setSignupStep("form");
              }}
              className="w-full rounded-full bg-lime-gradient px-4 py-3 text-sm font-bold text-primary-foreground disabled:opacity-50"
            >
              Continue
            </button>
            <button
              onClick={() => switchMode("signin")}
              className="w-full text-center text-xs text-muted-foreground py-2"
            >
              Already have an account? Sign in
            </button>
          </>
        ) : (
          <>
            {mode === "signup" && isGuardianEntry ? (
              <div className="rounded-2xl border border-border bg-surface px-4 py-3 text-sm">
                This account is for supervising your child — you can set up a player profile of your
                own later.
              </div>
            ) : mode === "signup" && setup && role ? (
              <div className="flex items-center justify-between rounded-2xl border border-border bg-surface px-4 py-3 text-sm">
                <span>
                  Signing up as{" "}
                  <span className="font-bold">
                    {role.emoji} {role.label}
                    {role.setups.length > 1 ? ` · ${SETUPS[setup].label}` : ""}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setSignupStep("type")}
                  disabled={busy}
                  className="text-xs text-muted-foreground underline disabled:opacity-50"
                >
                  Change
                </button>
              </div>
            ) : null}

            {mode === "signup" ? (
              <LegalConsent value={consent} onChange={setConsent} disabled={busy} />
            ) : null}

            <button
              onClick={() => oauth("google")}
              disabled={busy}
              className="w-full rounded-full border border-border bg-surface px-4 py-3 text-sm font-bold flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <svg className="h-4 w-4" viewBox="0 0 48 48" aria-hidden>
                <path
                  fill="#FFC107"
                  d="M43.6 20.5H42V20H24v8h11.3c-1.6 4.5-5.9 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3 0 5.8 1.1 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.3-.4-3.5z"
                />
                <path
                  fill="#FF3D00"
                  d="M6.3 14.7l6.6 4.8C14.7 16 19 13 24 13c3 0 5.8 1.1 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
                />
                <path
                  fill="#4CAF50"
                  d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.6 26.7 36.5 24 36.5c-5.4 0-9.6-3.4-11.3-8.1l-6.5 5C9.6 39.7 16.2 44 24 44z"
                />
                <path
                  fill="#1976D2"
                  d="M43.6 20.5H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.2 5.7l6.2 5.2C40.8 35.6 44 30.2 44 24c0-1.3-.1-2.3-.4-3.5z"
                />
              </svg>
              {waitingProvider === "Google" ? "Finishing sign-in…" : "Continue with Google"}
            </button>

            <button
              onClick={() => oauth("apple")}
              disabled={busy}
              className="w-full rounded-full border border-border bg-foreground px-4 py-3 text-sm font-bold text-background flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M16.365 1.43c0 1.14-.42 2.22-1.19 3.02-.83.87-2.14 1.54-3.24 1.45-.14-1.09.42-2.24 1.16-3.02.82-.87 2.22-1.51 3.27-1.45zM20.5 17.36c-.55 1.27-.82 1.84-1.53 2.96-.99 1.56-2.39 3.5-4.12 3.51-1.54.02-1.94-1-4.03-.99-2.09.01-2.53 1.01-4.07.99-1.73-.02-3.06-1.77-4.05-3.33C.1 16.24-.63 11.05 1.03 8.16c1.18-2.05 3.05-3.25 4.81-3.25 1.79 0 2.92 1 4.4 1 1.44 0 2.32-1 4.39-1 1.57 0 3.23.86 4.42 2.35-3.88 2.13-3.25 7.67 1.45 10.1z" />
              </svg>
              {waitingProvider === "Apple" ? "Finishing sign-in…" : "Continue with Apple"}
            </button>

            {waitingProvider ? (
              <p
                role="status"
                aria-live="polite"
                className="text-center text-xs text-muted-foreground"
              >
                Waiting for {waitingProvider} to finish… keep this tab open.
              </p>
            ) : null}

            <div className="flex items-center gap-3 micro-label text-muted-foreground">
              <div className="h-px flex-1 bg-border" /> or <div className="h-px flex-1 bg-border" />
            </div>

            {errors.form ? (
              <div
                role="alert"
                ref={summaryRef}
                tabIndex={-1}
                className="rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                {errors.form}
                {startOverButton(errors.form)}
                {unconfirmed && cleanEmail ? (
                  <button
                    type="button"
                    onClick={async () => {
                      const err = await resendConfirmation(cleanEmail);
                      if (err) setErrors((p) => ({ ...p, form: err }));
                      else {
                        setUnconfirmed(false);
                        setErrors((p) => ({ ...p, form: null }));
                        setConfirmEmail(cleanEmail);
                      }
                    }}
                    className="mt-2 block font-semibold underline"
                  >
                    Send the confirmation email again
                  </button>
                ) : null}
              </div>
            ) : null}

            {noticeStatus}

            <form onSubmit={submit} noValidate className="space-y-3">
              {mode === "signup" && (
                <div>
                  <label
                    htmlFor="signup-display-name"
                    className="mb-1 block text-xs font-semibold text-muted-foreground"
                  >
                    Display name
                  </label>
                  <input
                    id="signup-display-name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Display name"
                    autoComplete="nickname"
                    className="w-full rounded-2xl border border-border bg-surface px-4 py-3 text-sm outline-none focus:border-lime"
                  />
                </div>
              )}
              {mode === "signup" && (
                <fieldset
                  aria-describedby={`dob-hint${errors.dob ? " dob-error" : ""}`}
                  aria-invalid={errors.dob ? true : undefined}
                >
                  <legend className="mb-1 text-xs font-semibold text-muted-foreground">
                    Date of birth
                  </legend>
                  <div className="grid grid-cols-3 gap-2">
                    <select
                      aria-label="Birth month"
                      aria-invalid={errors.dob ? true : undefined}
                      aria-describedby={`dob-hint${errors.dob ? " dob-error" : ""}`}
                      ref={dobRef}
                      value={dob.month}
                      onChange={(e) => setDob((p) => ({ ...p, month: e.target.value }))}
                      className="rounded-2xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime"
                    >
                      <option value="">Month</option>
                      {MONTHS.map((m, i) => (
                        <option key={m} value={String(i + 1)}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Birth day"
                      aria-invalid={errors.dob ? true : undefined}
                      aria-describedby={`dob-hint${errors.dob ? " dob-error" : ""}`}
                      value={dob.day}
                      onChange={(e) => setDob((p) => ({ ...p, day: e.target.value }))}
                      className="rounded-2xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime"
                    >
                      <option value="">Day</option>
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                        <option key={d} value={String(d)}>
                          {d}
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label="Birth year"
                      aria-invalid={errors.dob ? true : undefined}
                      aria-describedby={`dob-hint${errors.dob ? " dob-error" : ""}`}
                      inputMode="numeric"
                      autoComplete="bday-year"
                      placeholder="Year"
                      maxLength={4}
                      value={dob.year}
                      onChange={(e) =>
                        setDob((p) => ({
                          ...p,
                          year: e.target.value.replace(/[^0-9]/g, "").slice(0, 4),
                        }))
                      }
                      className="rounded-2xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime"
                    />
                  </div>
                  {errors.dob ? (
                    <p
                      id="dob-error"
                      role="alert"
                      className="mt-1 text-xs font-semibold text-destructive"
                    >
                      {errors.dob}
                    </p>
                  ) : null}
                  <p id="dob-hint" className="mt-1 text-[11px] text-muted-foreground">
                    Your age helps us provide the right safety and privacy settings. Your birth date
                    stays private.
                  </p>
                </fieldset>
              )}

              <div>
                <label
                  htmlFor="auth-email"
                  className="mb-1 block text-xs font-semibold text-muted-foreground"
                >
                  Email
                </label>
                <input
                  id="auth-email"
                  ref={emailRef}
                  type="email"
                  inputMode="email"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Email"
                  required
                  autoComplete="email"
                  aria-invalid={errors.email ? true : undefined}
                  aria-describedby={errors.email ? "auth-email-error" : undefined}
                  className="w-full rounded-2xl border border-border bg-surface px-4 py-3 text-sm outline-none focus:border-lime"
                />
                {errors.email ? (
                  <p
                    id="auth-email-error"
                    role="alert"
                    className="mt-1 text-xs font-semibold text-destructive"
                  >
                    {errors.email}
                  </p>
                ) : null}
              </div>
              <div>
                <label
                  htmlFor="auth-password"
                  className="mb-1 block text-xs font-semibold text-muted-foreground"
                >
                  Password
                </label>
                <div className="relative">
                  <input
                    id="auth-password"
                    ref={passwordRef}
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Password"
                    required
                    minLength={6}
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    aria-invalid={errors.password ? true : undefined}
                    aria-describedby={
                      [
                        errors.password ? "auth-password-error" : null,
                        mode === "signup" ? "password-hint" : null,
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                    className="w-full rounded-2xl border border-border bg-surface py-3 pl-4 pr-12 text-sm outline-none focus:border-lime"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    className="absolute right-1 top-1/2 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full text-muted-foreground"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden />
                    )}
                  </button>
                </div>
                {errors.password ? (
                  <p
                    id="auth-password-error"
                    role="alert"
                    className="mt-1 text-xs font-semibold text-destructive"
                  >
                    {errors.password}
                  </p>
                ) : null}
                {mode === "signup" ? (
                  <p id="password-hint" className="mt-1 text-[11px] text-muted-foreground">
                    At least 6 characters.
                  </p>
                ) : null}
              </div>
              {mode === "signup" && errors.consent ? (
                <p role="alert" className="text-xs font-semibold text-destructive">
                  {errors.consent}
                </p>
              ) : null}
              <button
                type="submit"
                disabled={busy}
                aria-busy={busy}
                className="w-full rounded-full bg-lime-gradient px-4 py-3 text-sm font-bold text-primary-foreground disabled:opacity-50"
              >
                {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
              </button>
              <p className="sr-only" role="status" aria-live="polite">
                {busy ? "Submitting, please wait." : ""}
              </p>
            </form>

            {mode === "signin" && (
              <button
                onClick={async () => {
                  // The request on screen now: a late sign-in answer no longer replaces what the reset says.
                  attemptRef.current += 1;
                  setBusy(true);
                  try {
                    await sendReset();
                  } finally {
                    setBusy(false);
                  }
                }}
                disabled={busy}
                className="w-full text-center text-xs text-muted-foreground py-1 underline"
              >
                Forgot password?
              </button>
            )}

            <button
              onClick={() => switchMode(mode === "signin" ? "signup" : "signin")}
              disabled={busy}
              className="w-full text-center text-xs text-muted-foreground py-2 disabled:opacity-50"
            >
              {mode === "signin"
                ? "New to BallaCity? Create an account"
                : "Already have an account? Sign in"}
            </button>

            <p className="text-center text-[11px] text-muted-foreground">
              <Link to="/terms" className="underline">
                Terms of Service
              </Link>{" "}
              ·{" "}
              <Link to="/privacy" className="underline">
                Privacy Policy
              </Link>{" "}
              ·{" "}
              <Link to="/cookies" className="underline">
                Cookies
              </Link>{" "}
              ·{" "}
              <Link to="/staff" className="underline">
                Staff sign-in
              </Link>
            </p>
          </>
        )}
      </div>
    </div>
  );
}
