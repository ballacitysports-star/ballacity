// @vitest-environment jsdom
import type { ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  lookup: vi.fn(),
  complete: vi.fn(),
  verifyOtp: vi.fn(),
  updateUser: vi.fn(),
  takeParked: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/managed-handover.functions", () => ({
  lookupManagedHandover: (...a: unknown[]) => h.lookup(...a),
  completeManagedHandover: (...a: unknown[]) => h.complete(...a),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      verifyOtp: (...a: unknown[]) => h.verifyOtp(...a),
      updateUser: (...a: unknown[]) => h.updateUser(...a),
    },
  },
}));
vi.mock("@/lib/managed-session", () => ({ takeParkedGuardianSession: () => h.takeParked() }));
vi.mock("@/lib/per-user-state", () => ({ resetPerUserClientState: () => h.reset() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { HandoverClaim } from "./HandoverClaim";

const TOKEN = "t".repeat(64);
const VALID = {
  valid: true,
  childName: "Jake S.",
  guardianName: "Alex",
  emailMasked: "j***@example.test",
  expiresAt: "2026-11-28T10:00:00Z",
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HandoverClaim token={TOKEN} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.lookup.mockResolvedValue(VALID);
  h.complete.mockResolvedValue({ recoveryTokenHash: "rh" });
  h.verifyOtp.mockResolvedValue({ data: { user: { id: "c1" } }, error: null });
  h.updateUser.mockResolvedValue({ error: null });
  h.reset.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

const NOT_VALID = /this link isn't valid any more/i;
const CHECK_FAILED = "Couldn't check this link.";
const NOTHING_CHANGED = /nothing was changed/;

/** Nothing on screen says the link is dead or sends the adult to sign in, and nothing can be confirmed. */
function expectNoVerdict() {
  expect(screen.queryByText(NOT_VALID)).toBeNull();
  expect(screen.queryByRole("link", { name: "Go to sign in" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Take over my account" })).toBeNull();
}

describe("HandoverClaim", () => {
  it("asks the server about the link, and shows who is handing over what, with a masked address", async () => {
    mount();
    expect(await screen.findByText("Jake S.")).toBeTruthy();
    expect(h.lookup).toHaveBeenCalledWith({ data: { token: TOKEN } });
    expect(screen.getByText(/Alex has been managing/)).toBeTruthy();
    expect(screen.getByText(/j\*\*\*@example\.test/)).toBeTruthy();
    expect(screen.getByText(/nothing\s+changes unless you continue/)).toBeTruthy();
  });

  it("changes nothing until the adult ticks 'this is my account' and presses the button", async () => {
    mount();
    const go = (await screen.findByRole("button", {
      name: "Take over my account",
    })) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(go);
    expect(h.complete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(go.disabled).toBe(false);
  });

  it("confirms on the server, signs in with the one-time link, drops a parked guardian session, then asks for a password", async () => {
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    await screen.findByLabelText("New password");
    expect(h.complete).toHaveBeenCalledWith({ data: { token: TOKEN, confirmed: true } });
    expect(h.verifyOtp).toHaveBeenCalledWith({ token_hash: "rh", type: "recovery" });
    expect(h.takeParked).toHaveBeenCalledTimes(1);
    expect(h.reset).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByLabelText("Type it again"), {
      target: { value: "correct horse" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    await screen.findByText(/This account is yours/);
    // The password goes to the sign-in service in the browser, never to our server.
    expect(h.updateUser).toHaveBeenCalledWith({ password: "correct horse" });
    expect(h.complete.mock.calls.flat().join(" ")).not.toContain("correct horse");
  });

  it("does not save a short password or two that differ", async () => {
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    await screen.findByLabelText("New password");
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "short" } });
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "short" } });
    fireEvent.submit(screen.getByRole("button", { name: "Save password" }).closest("form")!);
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "long enough one" },
    });
    fireEvent.change(screen.getByLabelText("Type it again"), {
      target: { value: "long enough two" },
    });
    fireEvent.submit(screen.getByRole("button", { name: "Save password" }).closest("form")!);
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it("sends the adult to sign in with 'Forgot password' when the one-time sign-in could not be made (the account is already theirs)", async () => {
    h.complete.mockResolvedValue({ recoveryTokenHash: null });
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    expect(await screen.findByText(/Your account is yours now/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe("/auth");
    expect(h.verifyOtp).not.toHaveBeenCalled();
  });

  it("does the same when the browser sign-in is refused", async () => {
    h.verifyOtp.mockResolvedValue({ data: { user: null }, error: { message: "otp expired" } });
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    expect(await screen.findByText(/Your account is yours now/)).toBeTruthy();
    expect(h.takeParked).not.toHaveBeenCalled();
  });

  it("stays on the confirmation with words, not raw text, when the server refuses; nothing was changed", async () => {
    h.complete.mockRejectedValue(
      new Error("Something went wrong and nothing was changed. Please try again."),
    );
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/nothing was changed/);
    expect(h.verifyOtp).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Take over my account" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("says a link that is not valid, expired or already used is no longer valid, and offers sign-in", async () => {
    h.lookup.mockResolvedValue({ valid: false, code: "HANDOVER_EXPIRED" });
    mount();
    expect(await screen.findByText(/This link has expired/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to sign in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take over my account" })).toBeNull();
    cleanup();
    h.lookup.mockResolvedValue({ valid: false, code: "HANDOVER_INVALID" });
    mount();
    expect(await screen.findByText(/isn't valid any more/)).toBeTruthy();
  });
});

describe("HandoverClaim: a lookup with no answer is never 'not valid'", () => {
  it("offers Try again when the lookup fails, and shows the account once a retry answers", async () => {
    h.lookup.mockRejectedValueOnce(new Error("Couldn't check this link. Please try again."));
    let answer: (v: typeof VALID) => void = () => {};
    h.lookup.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mount();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(CHECK_FAILED);
    expectNoVerdict();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Checking your link…")).toBeTruthy();
    expectNoVerdict();
    await act(async () => answer(VALID));

    expect(await screen.findByRole("button", { name: "Take over my account" })).toBeTruthy();
    expect(screen.queryByText(CHECK_FAILED)).toBeNull();
    expect(h.lookup).toHaveBeenCalledTimes(2);
  });

  it("never shows the server's text on a failed lookup", async () => {
    h.lookup.mockRejectedValue(new Error('relation "managed_handovers" does not exist'));
    mount();
    expect(await screen.findByText(CHECK_FAILED)).toBeTruthy();
    expect(document.body.textContent).not.toContain("relation");
  });

  it("says it is checking while the page is offline, and looks the link up once back online", async () => {
    onlineManager.setOnline(false);
    mount();
    expect(await screen.findByText("Checking your link…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoVerdict();
    expect(h.lookup).not.toHaveBeenCalled();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("button", { name: "Take over my account" })).toBeTruthy();
    expect(h.lookup).toHaveBeenCalledTimes(1);
  });

  it("still says a link that was never issued is not valid, offers sign-in, and offers nothing to confirm", async () => {
    // The answer e2e/managed-handover.spec.ts relies on.
    h.lookup.mockResolvedValue({ valid: false, code: "HANDOVER_INVALID" });
    mount();
    expect(await screen.findByText(NOT_VALID)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe("/auth");
    expect(screen.queryByRole("button", { name: "Take over my account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("still says not valid for a malformed link, which the server refuses as bad input", async () => {
    h.lookup.mockRejectedValue(
      new Error(
        JSON.stringify([
          {
            origin: "string",
            code: "too_small",
            minimum: 32,
            inclusive: true,
            path: ["token"],
            message: "Too small: expected string to have >=32 characters",
          },
        ]),
      ),
    );
    mount();
    expect(await screen.findByText(NOT_VALID)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to sign in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("HandoverClaim: a confirmation with no answer is never 'nothing was changed'", () => {
  it("does not say nothing was changed when the answer was lost on the way: it may have finished", async () => {
    h.complete.mockRejectedValue(new TypeError("Failed to fetch"));
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/did not finish cleanly/);
    expect(alert.textContent).not.toMatch(NOTHING_CHANGED);
    expect(alert.textContent).not.toContain("Failed to fetch");
    expect(h.verifyOtp).not.toHaveBeenCalled();
  });

  it("sends the adult to sign in, never 'nothing was changed', when a step after the server finished fails", async () => {
    h.reset.mockRejectedValue(new Error("storage unavailable"));
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    expect(await screen.findByText(/Your account is yours now/)).toBeTruthy();
    expect(screen.queryByText(NOTHING_CHANGED)).toBeNull();
    expect(h.complete).toHaveBeenCalledTimes(1);
    cleanup();

    h.verifyOtp.mockRejectedValue(new Error("network down"));
    mount();
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Take over my account" }));
    expect(await screen.findByText(/Your account is yours now/)).toBeTruthy();
    expect(screen.queryByText(NOTHING_CHANGED)).toBeNull();
  });
});
