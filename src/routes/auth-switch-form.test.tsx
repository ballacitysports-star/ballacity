// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultParseSearch } from "@tanstack/react-router";
import { AVAILABILITY_POST_RETURN } from "@/lib/profile-return";

/**
 * The switch between "Sign in" and "Create account" on /auth. It was one line of small grey text, and for a visitor
 * who landed on "Sign in" it was the only way to a new account. It is a full-width outlined button now, the same on
 * both forms and on the role step, and the landing page's posting buttons open "Create account" directly
 * (`mode=signup`), keeping the posting page as the way on.
 */

const h = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  signInWithOAuth: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  // The real parser is kept: the links are checked as the address bar would hand them over.
  defaultParseSearch: (await importOriginal<typeof import("@tanstack/react-router")>())
    .defaultParseSearch,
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
      getSession: () => Promise.resolve({ data: { session: null } }),
      resend: vi.fn(() => Promise.resolve({ error: null })),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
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
vi.mock("@/lib/legal-consent", () => ({
  currentAcceptances: () => [],
  stashPendingConsent: vi.fn(),
  usePublishedLegalDocuments: () => ({ published: [] }),
}));
vi.mock("@/components/legal/LegalConsent", () => ({
  LegalConsent: () => null,
  allAccepted: () => true,
  emptyConsentValue: {},
}));
vi.mock("@/components/RolePicker", () => ({
  RolePicker: ({ onChange }: { onChange: (setup: string) => void }) => (
    <>
      <button type="button" onClick={() => onChange("player")}>
        Pick player
      </button>
      {/* "child" is what a Parent / Guardian sets up: the one role that needs an adult. */}
      <button type="button" onClick={() => onChange("child")}>
        Pick parent
      </button>
    </>
  ),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { Route } from "@/routes/auth";

const options = (
  Route as unknown as {
    options: {
      component: () => ReactElement;
      validateSearch: (s: Record<string, unknown>) => { next?: string; mode?: "signup" };
    };
  }
).options;
const AuthPage = options.component;

const TO_CREATE = "New to BallaCity? Create an account";
const TO_SIGN_IN = "Already have an account? Sign in";

const h1 = () => screen.getByRole("heading", { level: 1 });
const heading = () => h1().textContent;
const theSwitch = (name: string) => screen.getByRole("button", { name });
/** Every button on the page whose words offer the other form. */
const switches = () =>
  screen
    .getAllByRole("button")
    .filter((b) => b.textContent === TO_CREATE || b.textContent === TO_SIGN_IN);

/** Fills in what both forms ask for, and for sign-up a birth date `age` years back. */
const fillForm = (age?: number) => {
  if (age !== undefined) {
    // The first of January: that many years old all year, whatever day the test runs.
    fireEvent.change(screen.getByLabelText("Birth month"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Birth day"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Birth year"), {
      target: { value: String(new Date().getFullYear() - age) },
    });
  }
  fireEvent.change(screen.getByPlaceholderText("Email"), { target: { value: "dana@example.com" } });
  fireEvent.change(screen.getByPlaceholderText("Password"), {
    target: { value: "a-long-enough-password" },
  });
};

/** A full-width outlined button a thumb can hit, not a line of small grey text. */
const expectOutlinedButton = (el: HTMLElement) => {
  const classes = el.className.split(/\s+/);
  expect(el.tagName).toBe("BUTTON");
  expect(el.getAttribute("type")).toBe("button");
  for (const needed of ["w-full", "min-h-11", "rounded-full", "border", "border-border"]) {
    expect(classes, `the switch is missing ${needed}`).toContain(needed);
  }
  expect(classes).toContain("text-sm");
  expect(classes).not.toContain("text-xs");
  expect(classes).not.toContain("text-muted-foreground");
};

beforeEach(() => {
  h.search = {};
  for (const fn of [
    h.signInWithPassword,
    h.signUp,
    h.resetPasswordForEmail,
    h.signInWithOAuth,
    h.toast.error,
    h.toast.success,
    h.toast.message,
    h.toast.dismiss,
  ]) {
    fn.mockReset();
  }
});
afterEach(cleanup);

describe("/auth: the switch between Sign in and Create account", () => {
  it("on Sign in, the way to a new account is a full-width outlined button", () => {
    render(<AuthPage />);
    expect(heading()).toBe("Sign in");
    expectOutlinedButton(theSwitch(TO_CREATE));
    expect(switches()).toHaveLength(1);
  });

  it("it opens Create account at the role step, which offers Sign in the same way", () => {
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    expect(heading()).toBe("Create account");
    expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
    expectOutlinedButton(theSwitch(TO_SIGN_IN));
    expect(switches()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: TO_CREATE })).toBeNull();
  });

  it("the role step's switch goes back to Sign in", () => {
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    fireEvent.click(theSwitch(TO_SIGN_IN));
    expect(heading()).toBe("Sign in");
    expectOutlinedButton(theSwitch(TO_CREATE));
  });

  it("the sign-up form offers Sign in the same way, and going back starts sign-up over at the role step", () => {
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    // The form step: the email field is there, the role picker is not.
    expect(heading()).toBe("Create account");
    expect(screen.queryByRole("button", { name: "Pick player" })).toBeNull();
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
    expectOutlinedButton(theSwitch(TO_SIGN_IN));
    expect(switches()).toHaveLength(1);

    fireEvent.click(theSwitch(TO_SIGN_IN));
    expect(heading()).toBe("Sign in");
    fireEvent.click(theSwitch(TO_CREATE));
    expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
  });

  it("the switch sits below the form and above the legal links, and is no part of the form", () => {
    const { container } = render(<AuthPage />);
    const form = container.querySelector("form");
    const button = theSwitch(TO_CREATE);
    expect(form).toBeTruthy();
    expect(form!.contains(button)).toBe(false);
    expect(form!.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const legal = screen.getByRole("link", { name: "Terms of Service" });
    expect(button.compareDocumentPosition(legal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("switching sends nothing: no sign-in, no sign-up, no reset email, no toast", () => {
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    fireEvent.click(theSwitch(TO_SIGN_IN));
    fireEvent.click(theSwitch(TO_CREATE));
    expect(h.signInWithPassword).not.toHaveBeenCalled();
    expect(h.signUp).not.toHaveBeenCalled();
    expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
    expect(h.signInWithOAuth).not.toHaveBeenCalled();
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it("switching clears a message left by the form it leaves", () => {
    render(<AuthPage />);
    // An empty sign-in is refused inline.
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    fireEvent.click(theSwitch(TO_CREATE));
    expect(screen.queryAllByRole("alert")).toEqual([]);
    fireEvent.click(theSwitch(TO_SIGN_IN));
    expect(screen.queryAllByRole("alert")).toEqual([]);
  });

  // The switch replaces the page's content, and on the role step the pressed button with it. Without a place to
  // go, the keyboard fell back to the document and a screen reader said nothing.
  describe("where the keyboard goes", () => {
    it("is left alone on first load, whichever form opens", () => {
      render(<AuthPage />);
      expect(document.activeElement).toBe(document.body);
      cleanup();
      h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
      render(<AuthPage />);
      expect(document.activeElement).toBe(document.body);
    });

    it("from Sign in to the role step: the heading, which now reads Create account", () => {
      render(<AuthPage />);
      const pressed = theSwitch(TO_CREATE);
      pressed.focus();
      fireEvent.click(pressed);
      expect(pressed.isConnected).toBe(false);
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Create account");
      expect(h1().getAttribute("tabindex")).toBe("-1");
    });

    it("from the role step back to Sign in: the heading again, each time", () => {
      h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
      render(<AuthPage />);
      const pressed = theSwitch(TO_SIGN_IN);
      pressed.focus();
      fireEvent.click(pressed);
      expect(pressed.isConnected).toBe(false);
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Sign in");
      // And once more the other way: the same place every time.
      const again = theSwitch(TO_CREATE);
      again.focus();
      fireEvent.click(again);
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Create account");
    });

    it("from the sign-up form to Sign in, where the pressed button stays: the heading as well", () => {
      render(<AuthPage />);
      fireEvent.click(theSwitch(TO_CREATE));
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      const pressed = theSwitch(TO_SIGN_IN);
      pressed.focus();
      fireEvent.click(pressed);
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Sign in");
    });

    it("the heading shows where the keyboard is, and takes no place in the tab order", () => {
      render(<AuthPage />);
      const classes = h1().className.split(/\s+/);
      expect(classes).toContain("focus-visible:ring-2");
      expect(classes).toContain("outline-none");
      expect(h1().tabIndex).toBe(-1);
    });
  });

  // Sign-up's own two steps replace each other the same way. The landing page's buttons now open the role step, so
  // "Continue" is on every new account's way. The two steps used to share a place on the page, and the pressed
  // "Continue" was reused for the button at the same position in the form: it became "Continue with Apple" and
  // kept the keyboard, past the consent boxes, where a second Enter started an Apple sign-up.
  describe("where the keyboard goes between sign-up's two steps", () => {
    const toRoleStep = () => {
      h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
      render(<AuthPage />);
    };
    const toFormStep = () => {
      toRoleStep();
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    };

    it("Continue: the heading, and the pressed button is gone, not turned into another one", () => {
      toRoleStep();
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      const pressed = screen.getByRole("button", { name: "Continue" });
      pressed.focus();
      fireEvent.click(pressed);
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
      expect(pressed.isConnected).toBe(false);
      expect(pressed.textContent).toBe("Continue");
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Create account");
      // Nothing was started by the tap.
      expect(h.signInWithOAuth).not.toHaveBeenCalled();
      expect(h.signUp).not.toHaveBeenCalled();
    });

    it("no button of the role step is reused for one of the form, or the other way round", () => {
      toRoleStep();
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      const roleStep = screen.getAllByRole("button");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      const form = screen.getAllByRole("button");
      for (const b of roleStep) expect(b.isConnected, b.textContent ?? "").toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      // "Back to role" in the header is no part of either step: it gives way to the link home by itself.
      for (const b of form) expect(b.isConnected, b.textContent ?? "").toBe(false);
    });

    it("Continue with no role picked changes nothing: the message shows and the keyboard stays on Continue", () => {
      toRoleStep();
      const pressed = screen.getByRole("button", { name: "Continue" });
      pressed.focus();
      fireEvent.click(pressed);
      expect(screen.getByRole("alert").textContent).toBe("Pick a role to continue.");
      expect(pressed.isConnected).toBe(true);
      expect(document.activeElement).toBe(pressed);
      expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
    });

    it("Change: back at the role step, on the heading", () => {
      toFormStep();
      const pressed = screen.getByRole("button", { name: "Change" });
      pressed.focus();
      fireEvent.click(pressed);
      expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
      expect(pressed.isConnected).toBe(false);
      expect(document.activeElement).toBe(h1());
      expect(heading()).toBe("Create account");
    });

    it("Back to role, in the header: the same", () => {
      toFormStep();
      const pressed = screen.getByRole("button", { name: "Back to role" });
      pressed.focus();
      fireEvent.click(pressed);
      expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
      expect(pressed.isConnected).toBe(false);
      // The header has the link home again (the stand-in for a link carries no label to ask for it by).
      expect(screen.queryByRole("button", { name: "Back to role" })).toBeNull();
      expect(document.activeElement).toBe(h1());
    });

    it("each time, not only the first: forward, back and forward again", () => {
      toFormStep();
      expect(document.activeElement).toBe(h1());
      const email = screen.getByLabelText("Email");
      email.focus();
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(document.activeElement).toBe(h1());
      const again = screen.getByRole("button", { name: "Continue" });
      again.focus();
      fireEvent.click(again);
      expect(document.activeElement).toBe(h1());
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
    });

    it("the role that was picked is kept across the steps", () => {
      toFormStep();
      expect(screen.getByText(/Signing up as/).textContent).toMatch(/Signing up as\s+\S/);
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      // Continue goes on without picking again.
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
    });
  });

  // The role is checked against the birth date on "Create account", and the refusal sends the visitor back to
  // pick another role. It used to be standing under the date when they came back with one that is allowed, as if
  // that one had been refused too.
  describe("a message belongs to the step it was shown on", () => {
    const REFUSAL = "Parent / Guardian accounts are for adults. Choose another role to continue.";
    const DATE_FIELDS = ["Birth month", "Birth day", "Birth year"];

    /** A 16-year-old picks Parent / Guardian, fills in the form and presses Create account. */
    const refusedAsParent = async () => {
      h.search = { mode: "signup" };
      render(<AuthPage />);
      fireEvent.click(screen.getByRole("button", { name: "Pick parent" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fillForm(16);
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
      const refusal = await screen.findByText(REFUSAL);
      expect(refusal.getAttribute("role")).toBe("alert");
      for (const label of DATE_FIELDS) {
        expect(screen.getByLabelText(label).getAttribute("aria-invalid")).toBe("true");
      }
      expect(h.signUp).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy(),
      );
    };

    it.each(["Change", "Back to role"])(
      "a role refused for the birth date: after %s and another role, the refusal is gone",
      async (wayBack) => {
        await refusedAsParent();
        fireEvent.click(screen.getByRole("button", { name: wayBack }));
        // The role step shows none of the form's messages.
        expect(screen.queryByRole("alert")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        expect(screen.getByText(/Signing up as/).textContent).toContain("Player");
        expect(screen.queryByText(REFUSAL)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        for (const label of DATE_FIELDS) {
          const field = screen.getByLabelText(label);
          expect(field.getAttribute("aria-invalid")).toBeNull();
          expect(field.getAttribute("aria-describedby")).toBe("dob-hint");
        }
        // Only the message went: what they typed is still there.
        expect((screen.getByLabelText("Birth year") as HTMLInputElement).value).toBe(
          String(new Date().getFullYear() - 16),
        );
        expect((screen.getByPlaceholderText("Email") as HTMLInputElement).value).toBe(
          "dana@example.com",
        );
      },
    );

    it("the same role again is refused again, on the next try and not before", async () => {
      await refusedAsParent();
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.queryByText(REFUSAL)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
      expect(await screen.findByText(REFUSAL)).toBeTruthy();
    });

    it("a sign-up the server refused: its summary goes with the step too", async () => {
      h.signUp.mockResolvedValue({ data: { user: null, session: null }, error: new Error("x") });
      h.search = { mode: "signup" };
      render(<AuthPage />);
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fillForm(30);
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
      await screen.findByRole("alert");
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("the role step's own message goes once a role is picked and Continue pressed", () => {
      h.search = { mode: "signup" };
      render(<AuthPage />);
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByRole("alert").textContent).toBe("Pick a role to continue.");
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  // "Check your inbox" replaces the whole form, the pressed button with it. The keyboard was left nowhere, and a
  // screen reader said "Submitting, please wait." and then nothing: not that the account exists, nor that there
  // is an email to open.
  describe("where the keyboard goes when the form gives way to Check your inbox", () => {
    const inboxPanel = () => screen.findByRole("heading", { level: 2, name: "Check your inbox" });

    it("after Create account, for an account that still needs its email confirmed: the heading, which says so", async () => {
      h.signUp.mockResolvedValue({
        data: { user: { id: "u1", identities: [{ id: "i1" }] }, session: null },
        error: null,
      });
      h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
      render(<AuthPage />);
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fillForm(30);
      const pressed = screen.getByRole("button", { name: "Create account" });
      pressed.focus();
      fireEvent.click(pressed);
      await inboxPanel();
      expect(h.signUp).toHaveBeenCalledTimes(1);
      expect(pressed.isConnected).toBe(false);
      expect(heading()).toBe("Confirm your email");
      // The focus follows in an effect, which on a busy machine runs a moment after the panel can be found.
      await waitFor(() => expect(document.activeElement).toBe(h1()));
      // The address is there to be read next.
      expect(screen.getByText("dana@example.com")).toBeTruthy();
    });

    it("an account created with a session shows no such panel, and the keyboard is left where it is", async () => {
      h.signUp.mockResolvedValue({
        data: { user: { id: "u1", identities: [{ id: "i1" }] }, session: { access_token: "t" } },
        error: null,
      });
      h.search = { mode: "signup" };
      render(<AuthPage />);
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fillForm(30);
      const pressed = screen.getByRole("button", { name: "Create account" });
      pressed.focus();
      fireEvent.click(pressed);
      await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith("Account created!"));
      expect(screen.queryByRole("heading", { level: 2, name: "Check your inbox" })).toBeNull();
      expect(document.activeElement).not.toBe(h1());
    });

    it("after Send the confirmation email again, on Sign in: the same", async () => {
      h.signInWithPassword.mockResolvedValue({
        data: { user: null, session: null },
        error: { message: "Email not confirmed" },
      });
      render(<AuthPage />);
      fillForm();
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      const again = await screen.findByRole("button", {
        name: "Send the confirmation email again",
      });
      again.focus();
      fireEvent.click(again);
      await inboxPanel();
      expect(again.isConnected).toBe(false);
      expect(heading()).toBe("Confirm your email");
      // The focus follows in an effect, which on a busy machine runs a moment after the panel can be found.
      await waitFor(() => expect(document.activeElement).toBe(h1()));
    });
  });

  // A sign-in refused for its email or password raises a toast that offers "Forgot password" for eight seconds.
  // Tapped after the visitor had gone on to Create account, it asked for the reset email and said nothing there;
  // its "a reset link is on its way" then turned up on the sign-up form.
  describe("a refused sign-in's offer of a reset stays with the Sign in form", () => {
    const REFUSED = "Email or password is incorrect.";
    const ON_ITS_WAY = "If dana@example.com has an account, a reset link is on its way.";

    /** A sign-in with a wrong password; gives back what the toast was raised with. */
    const refusedSignIn = async () => {
      h.signInWithPassword.mockResolvedValue({
        data: { user: null, session: null },
        error: { message: "Invalid login credentials" },
      });
      render(<AuthPage />);
      fireEvent.change(screen.getByPlaceholderText("Email"), {
        target: { value: "dana@example.com" },
      });
      fireEvent.change(screen.getByPlaceholderText("Password"), {
        target: { value: "wrong-password" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await waitFor(() => expect(h.toast.error).toHaveBeenCalledTimes(1));
      const [words, options] = h.toast.error.mock.calls[0] as [
        string,
        { id: string; action: { label: string; onClick: () => void } },
      ];
      expect(words).toBe(REFUSED);
      expect(options.action.label).toBe("Forgot password");
      return options;
    };

    it("the switch to Create account takes that toast down, and no other", async () => {
      const raised = await refusedSignIn();
      expect(h.toast.dismiss).not.toHaveBeenCalled();
      fireEvent.click(theSwitch(TO_CREATE));
      expect(h.toast.dismiss).toHaveBeenCalledTimes(1);
      expect(h.toast.dismiss).toHaveBeenCalledWith(raised.id);
      expect(raised.id).toBeTruthy();
    });

    it("on Sign in the toast's offer still works, and its answer is said on that form", async () => {
      const raised = await refusedSignIn();
      h.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
      await act(async () => raised.action.onClick());
      expect((await screen.findByText(ON_ITS_WAY)).getAttribute("role")).toBe("status");
      expect(h.toast.dismiss).not.toHaveBeenCalled();
    });

    it("leaving the page takes that toast down too: it is mounted beside the page, and would outlive it", async () => {
      const raised = await refusedSignIn();
      expect(h.toast.dismiss).not.toHaveBeenCalled();
      cleanup();
      expect(h.toast.dismiss).toHaveBeenCalledTimes(1);
      expect(h.toast.dismiss).toHaveBeenCalledWith(raised.id);
    });

    // The back arrow works while a sign-in is out: the refusal can arrive after the only time the toast is
    // taken down.
    describe("a sign-in that is refused only after the page was left", () => {
      /** Sign in is pressed and its answer held; gives back the way to refuse it. */
      const heldSignIn = async () => {
        let refuse = () => {};
        h.signInWithPassword.mockReturnValue(
          new Promise((resolve) => {
            refuse = () =>
              resolve({
                data: { user: null, session: null },
                error: { message: "Invalid login credentials" },
              });
          }),
        );
        render(<AuthPage />);
        fireEvent.change(screen.getByPlaceholderText("Email"), {
          target: { value: "dana@example.com" },
        });
        fireEvent.change(screen.getByPlaceholderText("Password"), {
          target: { value: "wrong-password" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        await waitFor(() => expect(h.signInWithPassword).toHaveBeenCalledTimes(1));
        return () => act(async () => refuse());
      };

      it("is still said, but with no offer of a reset: there is no form left to ask from", async () => {
        const refuse = await heldSignIn();
        cleanup();
        await refuse();
        expect(h.toast.error).toHaveBeenCalledTimes(1);
        // The words alone: no "Forgot password" on it, no sentence about one, and nothing to take down later.
        expect(h.toast.error.mock.calls[0]).toEqual([REFUSED]);
        expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
      });

      it("answered while the form is still there, it offers the reset as before", async () => {
        const refuse = await heldSignIn();
        await refuse();
        expect(h.toast.error).toHaveBeenCalledTimes(1);
        const [words, options] = h.toast.error.mock.calls[0] as [
          string,
          { id: string; description: string; action: { label: string } },
        ];
        expect(words).toBe(REFUSED);
        expect(options.id).toBeTruthy();
        expect(options.action.label).toBe("Forgot password");
        expect(options.description).toContain("Forgot password");
        expect(screen.getByRole("alert").textContent).toContain(REFUSED);
      });
    });

    it("tapped while it fades, with the page gone: no reset is asked for", async () => {
      const raised = await refusedSignIn();
      cleanup();
      await act(async () => raised.action.onClick());
      expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
    });

    it("tapped while it fades, on Create account: no reset is asked for", async () => {
      const raised = await refusedSignIn();
      fireEvent.click(theSwitch(TO_CREATE));
      await act(async () => raised.action.onClick());
      expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("Check your inbox takes that toast down, and from there its offer asks for nothing", async () => {
      const raised = await refusedSignIn();
      h.signInWithPassword.mockResolvedValue({
        data: { user: null, session: null },
        error: { message: "Email not confirmed" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Send the confirmation email again" }),
      );
      await screen.findByRole("heading", { level: 2, name: "Check your inbox" });
      expect(h.toast.dismiss).toHaveBeenCalledTimes(1);
      expect(h.toast.dismiss).toHaveBeenCalledWith(raised.id);
      await act(async () => raised.action.onClick());
      expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
    });

    // The toast was raised by an earlier render of the page, and the visitor may have corrected the address since.
    it("the offer is for the address in the field now, not the one the refused sign-in was sent with", async () => {
      const raised = await refusedSignIn();
      fireEvent.change(screen.getByPlaceholderText("Email"), {
        target: { value: " dana.lee@example.com " },
      });
      h.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
      await act(async () => raised.action.onClick());
      expect(h.resetPasswordForEmail).toHaveBeenCalledTimes(1);
      expect(h.resetPasswordForEmail.mock.calls[0][0]).toBe("dana.lee@example.com");
      expect(
        await screen.findByText(
          "If dana.lee@example.com has an account, a reset link is on its way.",
        ),
      ).toBeTruthy();
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });

    it("with the field emptied since, it asks for the email and sends nothing", async () => {
      const raised = await refusedSignIn();
      fireEvent.change(screen.getByPlaceholderText("Email"), { target: { value: "  " } });
      await act(async () => raised.action.onClick());
      expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toBe(
        "Enter your email above, then tap Forgot password.",
      );
    });

    type ResetAnswer = { data: object; error: { message: string } | null };
    /** Asks for the reset from the toast, on Sign in, and holds its answer; gives back how to answer it. */
    const resetHeld = (raised: { action: { onClick: () => void } }) => {
      let answer!: (v: ResetAnswer) => void;
      h.resetPasswordForEmail.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      act(() => raised.action.onClick());
      expect(h.resetPasswordForEmail).toHaveBeenCalledTimes(1);
      return (v: ResetAnswer) => act(async () => answer(v));
    };

    it("a reset answered after the switch is not said on the role step, nor on the form that follows", async () => {
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      fireEvent.click(theSwitch(TO_CREATE));
      await answer({ data: {}, error: null });
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });

    it("answered once the visitor is on the Create account form: not said there", async () => {
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      fireEvent.click(theSwitch(TO_CREATE));
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await answer({ data: {}, error: null });
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });

    it("from a guardian's consent link, where the switch opens the form itself: not said there either", async () => {
      h.search = { next: "/parent/consent/tok_123" };
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      fireEvent.click(theSwitch(TO_CREATE));
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
      await answer({ data: {}, error: null });
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });

    it("a reset that failed after the switch leaves no error on Create account", async () => {
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      fireEvent.click(theSwitch(TO_CREATE));
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await answer({ data: {}, error: { message: "over_email_send_rate_limit" } });
      expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("answered once the visitor is back on Sign in: said there", async () => {
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      fireEvent.click(theSwitch(TO_CREATE));
      fireEvent.click(theSwitch(TO_SIGN_IN));
      await answer({ data: {}, error: null });
      expect((await screen.findByText(ON_ITS_WAY)).getAttribute("role")).toBe("status");
    });

    it("a failure answered on Sign in is said there, as before", async () => {
      const raised = await refusedSignIn();
      const answer = resetHeld(raised);
      await answer({ data: {}, error: { message: "over_email_send_rate_limit" } });
      expect(screen.getByRole("alert").textContent).toBeTruthy();
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });

    // The link under the form asks the same way, and nothing stops the switch while its answer is out.
    it("the link under the form is held to the same: answered after the switch, not said on Create account", async () => {
      render(<AuthPage />);
      fireEvent.change(screen.getByPlaceholderText("Email"), {
        target: { value: "dana@example.com" },
      });
      let answer!: (v: ResetAnswer) => void;
      h.resetPasswordForEmail.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      fireEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
      expect(h.resetPasswordForEmail).toHaveBeenCalledTimes(1);
      fireEvent.click(theSwitch(TO_CREATE));
      fireEvent.click(screen.getByRole("button", { name: "Pick player" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await act(async () => answer({ data: {}, error: null }));
      expect(screen.queryByText(ON_ITS_WAY)).toBeNull();
    });
  });

  it("Forgot password stays a quiet link under the Sign in form only", () => {
    render(<AuthPage />);
    const forgot = screen.getByRole("button", { name: "Forgot password?" });
    expect(forgot.className.split(/\s+/)).toContain("underline");
    fireEvent.click(theSwitch(TO_CREATE));
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
  });
});

/**
 * A guardian who opens the consent link from their child's email is never asked "where do you want to start":
 * the account is for supervising the child. The consent page links to /auth with the way on and no mode, so it
 * opens Sign in, and this switch is a new guardian's only way to an account.
 */
describe("/auth from a guardian's consent link: the switch never asks for a role", () => {
  const CONSENT = "/parent/consent/tok_123";
  const FOR_SUPERVISING = /This account is for supervising your child/;

  it("Create an account opens the form itself, with the note for guardians, not the role step", () => {
    h.search = { next: CONSENT };
    render(<AuthPage />);
    expect(heading()).toBe("Sign in");
    fireEvent.click(theSwitch(TO_CREATE));
    expect(heading()).toBe("Create account");
    expect(screen.queryByRole("button", { name: "Pick player" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(screen.getByText(FOR_SUPERVISING)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create account" })).toBeTruthy();
    // No way back to the role step either.
    expect(screen.queryByRole("button", { name: "Back to role" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expectOutlinedButton(theSwitch(TO_SIGN_IN));
  });

  it("back and forth stays on the forms", () => {
    h.search = { next: CONSENT };
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    fireEvent.click(theSwitch(TO_SIGN_IN));
    expect(heading()).toBe("Sign in");
    expect(screen.queryByText(FOR_SUPERVISING)).toBeNull();
    fireEvent.click(theSwitch(TO_CREATE));
    expect(screen.queryByRole("button", { name: "Pick player" })).toBeNull();
    expect(screen.getByText(FOR_SUPERVISING)).toBeTruthy();
    expect(document.activeElement).toBe(h1());
  });

  it.each(["/parent", "/safety/report", "/onboarding/child"])(
    "the same for every way on that skips the role question (%s)",
    (next) => {
      h.search = { next };
      render(<AuthPage />);
      fireEvent.click(theSwitch(TO_CREATE));
      expect(screen.queryByRole("button", { name: "Pick player" })).toBeNull();
      expect(screen.getByText(FOR_SUPERVISING)).toBeTruthy();
    },
  );

  it("any other way on still starts sign-up at the role step", () => {
    h.search = { next: "/games/g1" };
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_CREATE));
    expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
    expect(screen.queryByText(FOR_SUPERVISING)).toBeNull();
  });
});

describe("/auth?mode=signup: the landing page's posting buttons open Create account", () => {
  it("opens on Create account, at the role step", () => {
    h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
    render(<AuthPage />);
    expect(heading()).toBe("Create account");
    expect(screen.getByRole("button", { name: "Pick player" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expectOutlinedButton(theSwitch(TO_SIGN_IN));
  });

  it("a returning member is one tap from Sign in", () => {
    h.search = { next: AVAILABILITY_POST_RETURN, mode: "signup" };
    render(<AuthPage />);
    fireEvent.click(theSwitch(TO_SIGN_IN));
    expect(heading()).toBe("Sign in");
    const form = document.querySelector("form")!;
    expect(within(form).getByLabelText("Email")).toBeTruthy();
  });

  it("without mode, a link with a way on still opens Sign in (other gated links are for returning members)", () => {
    h.search = { next: "/games/g1" };
    render(<AuthPage />);
    expect(heading()).toBe("Sign in");
  });

  it("the link the landing page builds keeps both the mode and the posting page", () => {
    const query = "?" + new URLSearchParams({ next: AVAILABILITY_POST_RETURN, mode: "signup" });
    expect(query).toBe("?next=%2Favailability%3Fcompose%3Dquick&mode=signup");
    expect(options.validateSearch(defaultParseSearch(query))).toEqual({
      next: "/availability?compose=quick",
      mode: "signup",
    });
  });

  it.each(["signin", "SIGNUP", "", "1", "signup "])(
    "mode=%j is not a way to Create account and is dropped",
    (mode) => {
      const query = "?" + new URLSearchParams({ mode });
      expect(options.validateSearch(defaultParseSearch(query))).toEqual({});
    },
  );

  it("a crafted way on is dropped while the mode is kept", () => {
    const query = "?" + new URLSearchParams({ next: "https://example.com/x", mode: "signup" });
    expect(options.validateSearch(defaultParseSearch(query))).toEqual({ mode: "signup" });
  });
});
