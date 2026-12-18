// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAuthInFlightForTests } from "@/lib/auth-in-flight";

/**
 * /auth answers within 15 s when Supabase Auth does not. supabase-js cannot cancel a sign-in, so at the deadline the
 * form says so (naming the account) and is the member's again, and the late answer still counts: a late success takes
 * them on through the page's own redirect, a late failure replaces the slow message while it is still the request on
 * screen for the account in the email field. While one account is out, nothing for another account starts (see
 * src/lib/auth-in-flight.ts), and a sign-up stays locked until it answers. Once the held request has answered without
 * signing in, nothing on the page still says it is out: what did is replaced by a status saying it has ended.
 *
 * Each grant here is a deferred. land() does what supabase-js usually does: it fires SIGNED_IN to every listener before
 * the caller's promise resolves. answerSignedIn() resolves with a session but holds SIGNED_IN back, as supabase-js does
 * while it is still starting up (refreshing an expired stored session).
 */

type Listener = (event: string, session: unknown) => void;
type Answer = { data: unknown; error: { message: string; status: number } | null };
type Grant = { email: string; resolve: (a: Answer) => void; reject: (e: unknown) => void };

const h = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  listeners: [] as Listener[],
  grants: [] as Grant[],
  signUps: [] as Grant[],
  resets: [] as Grant[],
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  getSession: vi.fn(),
  signInWithOAuth: vi.fn(),
  stashPendingConsent: vi.fn(),
  setPendingAccountType: vi.fn(),
  stashPendingDob: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => h.search }),
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null, loading: false }) }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      signInWithPassword: h.signInWithPassword,
      signUp: h.signUp,
      resetPasswordForEmail: h.resetPasswordForEmail,
      getSession: h.getSession,
      resend: vi.fn(() => Promise.resolve({ error: null })),
      onAuthStateChange: (cb: Listener) => {
        h.listeners.push(cb);
        return {
          data: {
            subscription: { unsubscribe: () => h.listeners.splice(h.listeners.indexOf(cb), 1) },
          },
        };
      },
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: { account_type: "player" }, error: null }),
        }),
      }),
    }),
  },
}));
vi.mock("@/integrations/lovable", () => ({
  lovable: { auth: { signInWithOAuth: h.signInWithOAuth } },
}));
vi.mock("@/lib/auth-signin-telemetry", () => ({ trackSigninEvent: vi.fn() }));
vi.mock("@/lib/age-verification.functions", () => ({
  getMyAgeStatus: vi.fn(),
  submitMyBirthday: vi.fn(),
}));
vi.mock("@/lib/age-verification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/age-verification")>()),
  stashPendingDob: h.stashPendingDob,
}));
vi.mock("@/lib/account-type", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/account-type")>()),
  setPendingAccountType: h.setPendingAccountType,
}));
vi.mock("@/lib/legal-consent", () => ({
  currentAcceptances: () => [],
  stashPendingConsent: h.stashPendingConsent,
  usePublishedLegalDocuments: () => ({ published: [] }),
}));
vi.mock("@/components/legal/LegalConsent", () => ({
  LegalConsent: () => null,
  allAccepted: () => true,
  emptyConsentValue: {},
}));
vi.mock("@/components/RolePicker", () => ({
  RolePicker: ({ onChange }: { onChange: (setup: string) => void }) => (
    <button type="button" onClick={() => onChange("player")}>
      Pick player
    </button>
  ),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { Route } from "@/routes/auth";

const AuthPage = (Route as unknown as { options: { component: () => ReactElement } }).options
  .component;

const A = "a@example.com";
const B = "b@example.com";
const SLOW_A = `Signing in to ${A} is taking longer than expected. Check your connection and try again.`;
const SIGN_UP_SLOW =
  "Creating your account is taking longer than expected. If nothing happens, reload this page. If the account was created, the confirmation email will still arrive.";
const OFFLINE = "We couldn't connect. Check your internet connection and try again.";
const EXISTS = "An account with this email already exists. Try signing in.";
const HELD_A = `Still signing in to ${A}. Wait a moment, or start over.`;
const INCORRECT = "Email or password is incorrect.";
const ENDED_A = `Signing in to ${A} didn't go through. You can try again now.`;
const HELD_SIGNUP_A = `Still creating the account for ${A}. Wait a moment, then try again, or reload this page if nothing happens. If it goes through, we'll email a confirmation link to ${A}.`;
const ENDED_SIGNUP_A = `Creating the account for ${A} has finished. If it went through, a confirmation link is on its way to ${A}. If not, you can try again now.`;
const RESET_SENT_A = `If ${A} has an account, a reset link is on its way.`;

const deferredAnswer = (list: Grant[], email: string) =>
  new Promise<Answer>((resolve, reject) => list.push({ email, resolve, reject }));

const realLocation = window.location;
let replace: ReturnType<typeof vi.fn>;
let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  __resetAuthInFlightForTests();
  h.search = {};
  h.listeners.length = 0;
  h.grants.length = 0;
  h.signUps.length = 0;
  h.resets.length = 0;
  for (const fn of [
    h.signInWithPassword,
    h.signUp,
    h.resetPasswordForEmail,
    h.getSession,
    h.signInWithOAuth,
    h.stashPendingConsent,
    h.setPendingAccountType,
    h.stashPendingDob,
    h.toast.error,
    h.toast.success,
  ]) {
    fn.mockReset();
  }
  h.getSession.mockResolvedValue({ data: { session: null } });
  h.signInWithPassword.mockImplementation(({ email }: { email: string }) =>
    deferredAnswer(h.grants, email),
  );
  h.signUp.mockImplementation(({ email }: { email: string }) => deferredAnswer(h.signUps, email));
  h.resetPasswordForEmail.mockImplementation((email: string) => deferredAnswer(h.resets, email));
  h.signInWithOAuth.mockReturnValue(new Promise(() => {}));
  replace = vi.fn();
  reload = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      pathname: "/auth",
      origin: "http://localhost",
      href: "http://localhost/auth",
      replace,
      reload,
    },
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const show = () => render(<AuthPage />);

const type = (placeholder: string, value: string) =>
  fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });

/** Submits the form as it stands (whether or not the button is enabled; the page itself refuses a busy submit). */
const submit = () =>
  act(async () => {
    fireEvent.submit(screen.getByPlaceholderText("Email").closest("form")!);
  });

const signIn = async (email: string, password = "secret123") => {
  type("Email", email);
  type("Password", password);
  await submit();
};

const sessionFor = (email: string) => {
  const user = { id: `user-${email}`, email, user_metadata: {} };
  return { user, access_token: "t" };
};

const fire = async (event: string, session: unknown) => {
  await act(async () => {
    for (const l of [...h.listeners]) l(event, session);
  });
  await advance(0);
};

/** Resolves a grant as supabase-js usually does on success: SIGNED_IN to every listener first, then the caller. */
const land = async (g: Grant) => {
  const session = sessionFor(g.email);
  await act(async () => {
    for (const l of [...h.listeners]) l("SIGNED_IN", session);
    g.resolve({ data: { user: session.user, session }, error: null });
  });
  await advance(0);
};

/** Resolves a grant with a session but holds SIGNED_IN back; returns the session, for fire("SIGNED_IN", ...). */
const answerSignedIn = async (g: Grant) => {
  const session = sessionFor(g.email);
  await act(async () => {
    g.resolve({ data: { user: session.user, session }, error: null });
  });
  await advance(0);
  return session;
};

const refuseGrant = async (g: Grant, message = "Invalid login credentials", status = 400) => {
  await act(async () => {
    g.resolve({ data: { user: null, session: null }, error: { message, status } });
  });
  await advance(0);
};

const alertText = () => screen.queryByRole("alert")?.textContent ?? null;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

const fillSignUp = (email: string) => {
  fireEvent.click(button("Pick player"));
  fireEvent.click(button("Continue"));
  fireEvent.change(screen.getByLabelText("Birth month"), { target: { value: "5" } });
  fireEvent.change(screen.getByLabelText("Birth day"), { target: { value: "10" } });
  fireEvent.change(screen.getByLabelText("Birth year"), { target: { value: "1990" } });
  type("Email", email);
  type("Password", "secret123");
};

const startSignUp = async (email: string) => {
  fireEvent.click(button("New to BallaCity? Create an account"));
  fillSignUp(email);
  await submit();
};

describe("at the deadline", () => {
  it("says so at exactly 15 s, naming the account, and gives the form back", async () => {
    show();
    await signIn(A);
    await advance(14_999);
    expect(alertText()).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(button("Please wait…").disabled).toBe(true);
    expect(button("Forgot password?").disabled).toBe(true);

    await advance(1);
    expect(alertText()).toBe(SLOW_A);
    expect(h.toast.error).toHaveBeenCalledWith(SLOW_A);
    expect(button("Sign in").disabled).toBe(false);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
  });

  it("names the account trimmed and lowercased, however it was typed", async () => {
    show();
    await signIn(" A@Example.com ");
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);
  });

  it("says nothing once this tab has signed in", async () => {
    show();
    await signIn(A);
    await advance(10_000);
    await fire("SIGNED_IN", { user: { id: "u", user_metadata: {} } });
    await advance(5_000);
    expect(alertText()).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("toasts nothing for a page that is gone", async () => {
    const page = show();
    await signIn(A);
    await advance(5_000);
    page.unmount();

    await advance(15_000);
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("a late answer", () => {
  it("a success takes them on through the page's redirect and clears the slow message", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);

    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    expect(alertText()).toBeNull();
    expect(screen.queryByText(ENDED_A)).toBeNull();
  });

  it("a refusal replaces the slow message", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);

    await refuseGrant(h.grants[0]);
    expect(alertText()).toBe(INCORRECT);
    expect(h.toast.error).toHaveBeenLastCalledWith(INCORRECT, expect.anything());
    expect(screen.queryByText(ENDED_A)).toBeNull();
  });

  it("a network failure replaces the slow message, and never says the sign-in ended", async () => {
    show();
    await signIn(A);
    await advance(15_000);

    await act(async () => {
      h.grants[0].reject(new TypeError("Failed to fetch"));
    });
    await advance(0);
    expect(alertText()).toBe(OFFLINE);
    expect(screen.queryByText(ENDED_A)).toBeNull();
  });

  it("a refusal is dropped once the email field holds another account", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    h.toast.error.mockClear();

    type("Email", B);
    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(screen.queryByText("Confirm your email first, then sign in.")).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("a late refusal dropped because the field holds another account is replaced by the ended status, focus staying in the field", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);

    type("Email", B);
    screen.getByPlaceholderText("Email").focus();
    await refuseGrant(h.grants[0]);
    expect(alertText()).toBeNull();
    expect(screen.getByText(ENDED_A).getAttribute("role")).toBe("status");
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Email"));
  });

  it("a refusal still shows while the field holds the same account, however it is typed", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);
    type("Email", "A@EXAMPLE.COM");

    await refuseGrant(h.grants[0], "Email not confirmed");
    expect(alertText()).toContain("Confirm your email first, then sign in.");
  });

  it("a refusal after this tab signed in another way never says the sign-in ended", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    expect(alertText()).toBe(SLOW_A);

    await fire("SIGNED_IN", sessionFor("g@example.com"));
    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(ENDED_A)).toBeNull();
    expect(screen.queryByText(INCORRECT)).toBeNull();
  });
});

describe("one account at a time", () => {
  it("the same account may try again; the older answer changes nothing and the newer one counts", async () => {
    show();
    await signIn(A);
    await advance(15_000);

    await signIn(" A@Example.com ");
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
    expect(button("Please wait…").disabled).toBe(true);

    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(button("Please wait…").disabled).toBe(true);

    await land(h.grants[1]);
    expect(replace).toHaveBeenCalledWith("/feed");
  });

  it.each([
    ["answers with a network error", (g: Grant) => refuseGrant(g, "Failed to fetch", 0)],
    [
      "rejects (auth-js rethrows what is not an AuthError)",
      async (g: Grant) => {
        await act(async () => {
          g.reject(new TypeError("Failed to fetch"));
        });
        await advance(0);
      },
    ],
  ])("an older try that %s shows nothing and toasts nothing", async (_how, fail) => {
    show();
    await signIn(A);
    await advance(15_000);
    await signIn(A);
    h.toast.error.mockClear();

    await fail(h.grants[0]);
    expect(alertText()).toBeNull();
    expect(screen.queryByText(/We couldn't (connect|sign you in)/)).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(button("Please wait…").disabled).toBe(true);
  });

  it("once an older try for the same account has signed in, the newer try's refusal shows and toasts nothing", async () => {
    show();
    await signIn(A, "right-pass");
    await advance(15_000);
    await signIn(A, "wrong-pass");
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
    h.toast.error.mockClear();

    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    await refuseGrant(h.grants[1]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(screen.queryByText(ENDED_A)).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("a newer try's refusal shows nothing when an older try's answer carried a session but SIGNED_IN has not arrived", async () => {
    show();
    await signIn(A, "right-pass");
    await advance(15_000);
    await signIn(A, "wrong-pass");
    h.toast.error.mockClear();

    await answerSignedIn(h.grants[0]);
    await refuseGrant(h.grants[1]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(screen.queryByText(ENDED_A)).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it.each(["TOKEN_REFRESHED", "USER_UPDATED"])(
    "a newer try's refusal stays quiet when %s follows an older try's sign-in",
    async (event) => {
      show();
      await signIn(A, "right-pass");
      await advance(15_000);
      await signIn(A, "wrong-pass");
      h.toast.error.mockClear();

      await land(h.grants[0]);
      await fire(event, sessionFor(A));
      await refuseGrant(h.grants[1]);
      expect(screen.queryByText(INCORRECT)).toBeNull();
      expect(h.toast.error).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["with SIGNED_IN", land],
    ["before SIGNED_IN", answerSignedIn],
  ])(
    "a newer try's failure leaves the form once an older try for the same account signs in %s",
    async (_when, signsIn) => {
      show();
      await signIn(A, "right-pass");
      await advance(15_000);
      await signIn(A, "wrong-pass");
      await refuseGrant(h.grants[1]);
      expect(alertText()).toBe(INCORRECT);

      await signsIn(h.grants[0]);
      expect(screen.queryByText(INCORRECT)).toBeNull();
    },
  );

  it("an older try's late answer leaves busy to the newer try, even when the tab had signed in by the deadline", async () => {
    show();
    await signIn(A);
    await advance(10_000);
    await fire("SIGNED_IN", sessionFor("g@example.com"));
    await advance(5_000);
    expect(button("Sign in").disabled).toBe(false);

    await signIn(A);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
    expect(button("Please wait…").disabled).toBe(true);
    await refuseGrant(h.grants[0]);
    expect(button("Please wait…").disabled).toBe(true);
  });

  it("another account is refused while the first is out; once that one is refused the page says so, and the other can start", async () => {
    show();
    await signIn(A);
    await advance(15_000);

    await signIn(B);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(alertText()).toContain(HELD_A);

    await refuseGrant(h.grants[0]);
    expect(alertText()).toBeNull();
    expect(screen.queryByText(HELD_A)).toBeNull();
    expect(screen.getByText(ENDED_A).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
    expect(screen.queryByText(INCORRECT)).toBeNull();
    await advance(120_000);
    expect(screen.getByText(ENDED_A)).toBeTruthy();

    await submit();
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
    expect(h.signInWithPassword).toHaveBeenLastCalledWith({ email: B, password: "secret123" });
  });

  it("when the first account lands instead, the member is taken on as that account, and the refusal stands", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    await signIn(B);
    expect(alertText()).toContain(HELD_A);

    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(ENDED_A)).toBeNull();
    expect(alertText()).toContain(HELD_A);
  });

  it("when the first account's answer signs in before SIGNED_IN arrives, nothing says it ended and the other account still waits", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    await signIn(B);
    expect(alertText()).toContain(HELD_A);

    const session = await answerSignedIn(h.grants[0]);
    expect(screen.queryByText(ENDED_A)).toBeNull();
    expect(alertText()).toContain(HELD_A);

    await signIn(B);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(alertText()).toContain(HELD_A);

    await fire("SIGNED_IN", session);
    expect(replace).toHaveBeenCalledWith("/feed");
  });

  it("Google is refused while a sign-in is out, before the helper runs", async () => {
    show();
    await signIn(A);
    await advance(15_000);

    fireEvent.click(button("Continue with Google"));
    expect(h.signInWithOAuth).not.toHaveBeenCalled();
    expect(alertText()).toContain(HELD_A);
  });

  it("a Google toast's Retry is refused while a sign-in is still in time", async () => {
    h.signInWithOAuth.mockResolvedValueOnce({ error: { message: "Popup blocked" } });
    show();
    await act(async () => {
      fireEvent.click(button("Continue with Google"));
    });
    await advance(0);
    const toastCall = h.toast.error.mock.calls.find(
      ([title]) => title === "Google sign-in popup was blocked",
    );
    const retry = toastCall?.[1]?.action as { label: string; onClick: () => void };
    expect(retry.label).toBe("Retry");

    await signIn(A);
    expect(button("Please wait…").disabled).toBe(true);
    act(() => retry.onClick());
    expect(h.signInWithOAuth).toHaveBeenCalledTimes(1);
    expect(alertText()).toContain(HELD_A);
  });

  it.each([
    ["another email", B],
    ["the same email", A],
  ])(
    "a sign-up for %s is refused while a sign-in is out, before anything is stashed",
    async (_which, email) => {
      show();
      await signIn(A);
      await advance(15_000);

      await startSignUp(email);
      expect(h.signUp).not.toHaveBeenCalled();
      expect(h.stashPendingConsent).not.toHaveBeenCalled();
      expect(h.setPendingAccountType).not.toHaveBeenCalled();
      expect(h.stashPendingDob).not.toHaveBeenCalled();
      expect(alertText()).toContain(HELD_A);
    },
  );

  it("switching to Create account says at once, on the role step, that the sign-in comes first", async () => {
    show();
    await signIn(A);
    await advance(15_000);

    fireEvent.click(button("New to BallaCity? Create an account"));
    expect(button("Pick player")).toBeTruthy();
    expect(alertText()).toContain(HELD_A);
    expect(button("Start over")).toBeTruthy();
    expect(h.stashPendingConsent).not.toHaveBeenCalled();
    expect(h.setPendingAccountType).not.toHaveBeenCalled();
    expect(h.stashPendingDob).not.toHaveBeenCalled();

    fireEvent.click(button("Pick player"));
    fireEvent.click(button("Continue"));
    expect(alertText()).toContain(HELD_A);
  });

  it("a late refusal never shows on the role step, which stops saying the sign-in is out", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    fireEvent.click(button("New to BallaCity? Create an account"));
    fireEvent.click(button("Pick player"));
    expect(alertText()).toContain(HELD_A);

    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(screen.queryByText(HELD_A)).toBeNull();
    expect(alertText()).toBeNull();
    expect(screen.getByText(ENDED_A).getAttribute("role")).toBe("status");

    fireEvent.click(button("Continue"));
    expect(screen.getByText(ENDED_A).getAttribute("role")).toBe("status");
  });

  it("a late sign-in refusal never shows on the sign-up form, with the same email still in the field", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    h.toast.error.mockClear();
    fireEvent.click(button("New to BallaCity? Create an account"));
    fireEvent.click(button("Pick player"));
    fireEvent.click(button("Continue"));
    expect((screen.getByPlaceholderText("Email") as HTMLInputElement).value).toBe(A);

    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("the refusal offers Start over, which reloads the page", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    await signIn(B);

    fireEvent.click(button("Start over"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("the same refusal again takes focus again, so it is announced again", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    await signIn(B);
    expect(alertText()).toContain(HELD_A);
    screen.getByPlaceholderText("Password").focus();

    await submit();
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });

  it("switching to Create account and back to Sign in still names the account being signed in", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    type("Email", B);
    fireEvent.click(button("New to BallaCity? Create an account"));
    expect(alertText()).toContain(HELD_A);

    fireEvent.click(button("Already have an account? Sign in"));
    expect(alertText()).toContain(HELD_A);
    expect(button("Start over")).toBeTruthy();

    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    expect(alertText()).toContain(HELD_A);
  });

  it("switching to Create account and back to Sign in names the held sign-in with its own account still in the field", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    fireEvent.click(button("New to BallaCity? Create an account"));
    fireEvent.click(button("Already have an account? Sign in"));
    expect((screen.getByPlaceholderText("Email") as HTMLInputElement).value).toBe(A);
    expect(alertText()).toContain(HELD_A);
    expect(button("Start over")).toBeTruthy();

    // The same account may still try again.
    await submit();
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
  });
});

describe("after a remount", () => {
  it("another account is still refused, and the page says so on arrival", async () => {
    const first = show();
    await signIn(A);
    first.unmount();

    show();
    await advance(0);
    expect(screen.getByText(HELD_A).getAttribute("role")).toBe("status");
    expect(button("Start over")).toBeTruthy();

    await signIn(B);
    expect(alertText()).toContain(HELD_A);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
  });

  it("a Create account link names the held sign-in on the role step, before they pick a role", async () => {
    const first = show();
    await signIn(A);
    first.unmount();

    h.search = { mode: "signup" };
    show();
    await advance(0);
    expect(button("Pick player")).toBeTruthy();
    expect(screen.getByText(HELD_A).getAttribute("role")).toBe("status");
    expect(button("Start over")).toBeTruthy();
  });

  it("the notice on arrival is taken back once the held sign-in is refused", async () => {
    const first = show();
    await signIn(A);
    first.unmount();

    show();
    await advance(0);
    expect(screen.getByText(HELD_A).getAttribute("role")).toBe("status");

    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(HELD_A)).toBeNull();
    expect(screen.getByText(ENDED_A).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("a held sign-in that lands takes them on and never says it ended", async () => {
    const first = show();
    await signIn(A);
    first.unmount();

    show();
    await advance(0);
    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    expect(screen.queryByText(ENDED_A)).toBeNull();
  });

  it("a sign-in that signed in after the page was left stops refusing once that session has ended", async () => {
    const first = show();
    await signIn(A);
    first.unmount();
    const session = await answerSignedIn(h.grants[0]);
    await fire("SIGNED_IN", session);
    await fire("SIGNED_OUT", null);

    show();
    await advance(0);
    expect(screen.queryByText(HELD_A)).toBeNull();
    await signIn(B);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
  });
});

describe("Forgot password", () => {
  it("holds the form while it is out, as before", async () => {
    show();
    type("Email", A);
    await act(async () => {
      fireEvent.click(button("Forgot password?"));
    });
    expect(h.resetPasswordForEmail).toHaveBeenCalledTimes(1);
    expect(button("Forgot password?").disabled).toBe(true);
    expect(button("Please wait…").disabled).toBe(true);
    expect(button("Continue with Google").disabled).toBe(true);

    await act(async () => {
      h.resets[0].resolve({ data: {}, error: null });
    });
    await advance(0);
    expect(screen.getByText(RESET_SENT_A)).toBeTruthy();
    expect(button("Sign in").disabled).toBe(false);
    expect(button("Forgot password?").disabled).toBe(false);
  });

  it("a late sign-in refusal does not replace what it says", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    await act(async () => {
      fireEvent.click(button("Forgot password?"));
    });
    await act(async () => {
      h.resets[0].resolve({ data: {}, error: null });
    });
    await advance(0);

    await refuseGrant(h.grants[0]);
    expect(screen.queryByText(INCORRECT)).toBeNull();
    expect(screen.getByText(RESET_SENT_A)).toBeTruthy();
  });

  it("is refused for another account while a sign-in is out, and the page keeps naming the account being signed in", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    type("Email", B);
    await act(async () => {
      fireEvent.click(button("Forgot password?"));
    });
    expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
    expect(alertText()).toContain(HELD_A);
    expect(button("Forgot password?").disabled).toBe(false);

    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    expect(alertText()).toContain(HELD_A);
  });

  it("after Create account and back, a reset link sent for the held account stays when the sign-in is refused", async () => {
    show();
    await signIn(A);
    await advance(15_000);
    fireEvent.click(button("New to BallaCity? Create an account"));
    fireEvent.click(button("Already have an account? Sign in"));
    await act(async () => {
      fireEvent.click(button("Forgot password?"));
    });
    expect(h.resetPasswordForEmail).toHaveBeenCalledTimes(1);
    await act(async () => {
      h.resets[0].resolve({ data: {}, error: null });
    });
    await advance(0);
    expect(screen.getByText(RESET_SENT_A)).toBeTruthy();

    // The role step's line, hidden on the sign-in form, must not still name the sign-in and replace the link's notice.
    await refuseGrant(h.grants[0]);
    expect(screen.getByText(RESET_SENT_A)).toBeTruthy();
    expect(screen.queryByText(ENDED_A)).toBeNull();
  });
});

describe("sign-up", () => {
  it("stashes consent, account type and birth date once each, before it is sent", async () => {
    show();
    await startSignUp(A);
    expect(h.signUp).toHaveBeenCalledTimes(1);
    const sent = h.signUp.mock.invocationCallOrder[0];
    for (const stash of [h.stashPendingConsent, h.setPendingAccountType, h.stashPendingDob]) {
      expect(stash).toHaveBeenCalledTimes(1);
      expect(stash.mock.invocationCallOrder[0]).toBeLessThan(sent);
    }
  });

  it("past the deadline stays locked, with a status that names the reload, then shows the late answer", async () => {
    show();
    await startSignUp(A);
    expect(h.signUp).toHaveBeenCalledTimes(1);

    await advance(14_999);
    expect(screen.queryByText(SIGN_UP_SLOW)).toBeNull();
    await advance(1);
    expect(screen.getByText(SIGN_UP_SLOW).getAttribute("role")).toBe("status");
    expect(button("Please wait…").disabled).toBe(true);
    expect(button("Continue with Google").disabled).toBe(true);
    expect(button("Continue with Apple").disabled).toBe(true);
    expect(button("Change").disabled).toBe(true);
    expect(button("Back to role").disabled).toBe(true);
    const toggle = button("Already have an account? Sign in");
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(button("Please wait…")).toBeTruthy();
    expect(h.signUp).toHaveBeenCalledTimes(1);

    await act(async () => {
      h.signUps[0].resolve({ data: { user: { identities: [{}] }, session: null }, error: null });
    });
    await advance(0);
    expect(screen.getByRole("heading", { name: "Check your inbox" })).toBeTruthy();
    expect(screen.queryByText(SIGN_UP_SLOW)).toBeNull();
  });

  it("clears its status when it fails, and shows the failure", async () => {
    show();
    await startSignUp(A);
    await advance(15_000);

    await act(async () => {
      h.signUps[0].resolve({
        data: { user: null, session: null },
        error: { message: "boom", status: 500, code: "weak_password" } as never,
      });
    });
    await advance(0);
    expect(screen.queryByText(SIGN_UP_SLOW)).toBeNull();
    expect(alertText()).toContain("That password is too easy to guess.");
  });

  it("clears its status when the account already exists, and says so", async () => {
    show();
    await startSignUp(A);
    await advance(15_000);
    expect(screen.getByText(SIGN_UP_SLOW)).toBeTruthy();

    await act(async () => {
      h.signUps[0].resolve({ data: { user: { identities: [] }, session: null }, error: null });
    });
    await advance(0);
    expect(alertText()).toBe(EXISTS);
    expect(screen.queryByText(SIGN_UP_SLOW)).toBeNull();
  });

  it("refuses a sign-in after a remount, naming the reload and the confirmation email, without offering Start over", async () => {
    const first = show();
    await startSignUp(A);
    first.unmount();

    show();
    await advance(0);
    expect(screen.getByText(HELD_SIGNUP_A)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();

    await signIn(A);
    expect(h.signInWithPassword).not.toHaveBeenCalled();
    expect(alertText()).toBe(HELD_SIGNUP_A);
  });

  it("after a remount, says it has finished once it answers, still pointing to the confirmation email", async () => {
    const first = show();
    await startSignUp(A);
    first.unmount();

    show();
    await advance(0);
    await signIn(A);
    expect(alertText()).toBe(HELD_SIGNUP_A);

    await act(async () => {
      h.signUps[0].resolve({ data: { user: { identities: [{}] }, session: null }, error: null });
    });
    await advance(0);
    expect(alertText()).toBeNull();
    expect(screen.queryByText(HELD_SIGNUP_A)).toBeNull();
    expect(screen.getByText(ENDED_SIGNUP_A).getAttribute("role")).toBe("status");
    expect(h.toast.error).not.toHaveBeenCalled();

    await signIn(A);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(1);
  });

  it("toasts nothing for its late answer once the page is gone", async () => {
    const page = show();
    await startSignUp(A);
    page.unmount();

    await act(async () => {
      h.signUps[0].resolve({ data: { user: { identities: [] }, session: null }, error: null });
    });
    await advance(20_000);
    expect(h.toast.error).not.toHaveBeenCalled();
  });
});

describe("answers in time are unchanged", () => {
  it("a refusal at 1 s shows once; the deadline is cleared", async () => {
    show();
    await signIn(A);
    await advance(1_000);
    await refuseGrant(h.grants[0]);
    expect(alertText()).toBe(INCORRECT);

    await advance(60_000);
    expect(screen.queryByText(SLOW_A)).toBeNull();
    expect(h.toast.error).toHaveBeenCalledTimes(1);
    expect(h.toast.error).toHaveBeenCalledWith(INCORRECT, expect.anything());
  });

  it("a refusal within the deadline shows even once the email field holds another account", async () => {
    show();
    await signIn(A);
    await advance(1_000);
    type("Email", B);
    await refuseGrant(h.grants[0]);
    expect(alertText()).toBe(INCORRECT);
    expect(h.toast.error).toHaveBeenCalledWith(INCORRECT, expect.anything());
  });

  it("an unconfirmed email asks them to confirm it, with the resend link", async () => {
    show();
    await signIn(A);
    await refuseGrant(h.grants[0], "Email not confirmed");
    expect(alertText()).toContain("Confirm your email first, then sign in.");
    expect(button("Send the confirmation email again")).toBeTruthy();
  });

  it("a network error shows the plain sentence", async () => {
    show();
    await signIn(A);
    await refuseGrant(h.grants[0], "Failed to fetch", 0);
    expect(alertText()).toBe(OFFLINE);
    expect(h.toast.error).toHaveBeenCalledTimes(1);
  });

  it("a success takes them on, and nothing is said at 15 s", async () => {
    show();
    await signIn(A);
    await land(h.grants[0]);
    expect(replace).toHaveBeenCalledWith("/feed");
    await advance(20_000);
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(alertText()).toBeNull();
  });

  it("a second account after the first answered starts normally", async () => {
    show();
    await signIn(A);
    await refuseGrant(h.grants[0]);
    await signIn(B);
    expect(h.signInWithPassword).toHaveBeenCalledTimes(2);
  });

  it("a refusal shows again once SIGNED_OUT has followed an earlier SIGNED_IN", async () => {
    show();
    await fire("SIGNED_IN", sessionFor(B));
    await fire("SIGNED_OUT", null);
    await signIn(A);
    await refuseGrant(h.grants[0]);
    expect(alertText()).toBe(INCORRECT);
  });
});
