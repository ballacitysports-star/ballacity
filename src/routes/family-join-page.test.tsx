// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The family invitation page (/family/join/:token), opened by the minor a parent or guardian invited. A lookup that
 * failed, or one React Query held while the device was offline, used to say "This invitation link isn't valid." and
 * never offered Accept, so a family asked for a new link that was never needed. It now says it is checking until the
 * lookup answers and offers Try again when it failed; the invalid, expired, cancelled and used sentences come only
 * from an answer (or a link the server refuses as malformed). Rendered, not read from source.
 */
const env = vi.hoisted(() => ({ lookup: vi.fn(), redeem: vi.fn(), navigate: vi.fn() }));
const TOKEN = "f".repeat(48);

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useParams: () => ({ token: TOKEN }),
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/family-invites.functions", () => ({
  lookupMinorInvite: (arg: unknown) => env.lookup(arg),
  redeemMinorInvite: (arg: unknown) => env.redeem(arg),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "m1" }, loading: false }) }));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { Route } from "@/routes/family.join.$token";

const JoinPage = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const CHECKING = "Checking your invitation…";
const CHECK_FAILED = "Couldn't check this invitation.";
const NOT_VALID = "This invitation link isn't valid.";
const ACCEPT = { name: "Accept invitation" };
const KEY = ["minor-invite", TOKEN];

const pending = {
  state: "pending",
  childName: "Sam",
  relationship: "parent",
  parentName: "Alex",
  expiresAt: "2026-12-20T00:00:00Z",
};
const answer = (state: string) => ({
  state,
  childName: null,
  relationship: null,
  parentName: null,
  expiresAt: null,
});

let qc: QueryClient;
function show() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <JoinPage />
    </QueryClientProvider>,
  );
}

/** Nothing on screen says the link is dead, and nothing can be accepted. */
function expectNoVerdict() {
  expect(screen.queryByText(NOT_VALID)).toBeNull();
  expect(screen.queryByText(/expired|cancelled|already used/)).toBeNull();
  expect(screen.queryByRole("button", ACCEPT)).toBeNull();
}

beforeEach(() => {
  env.lookup.mockReset();
  env.redeem.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  onlineManager.setOnline(true);
});

describe("family invitation page: looking up the link", () => {
  it("offers Try again, never 'isn't valid', when the lookup fails, and offers Accept once a retry answers", async () => {
    env.lookup.mockRejectedValueOnce(new Error("Something went wrong. Please try again."));
    let reply: (v: typeof pending) => void = () => {};
    env.lookup.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    show();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(CHECK_FAILED);
    expectNoVerdict();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(CHECKING)).toBeTruthy();
    expectNoVerdict();
    await act(async () => reply(pending));

    expect(await screen.findByRole("button", ACCEPT)).toBeTruthy();
    expect(screen.queryByText(CHECK_FAILED)).toBeNull();
    expect(env.lookup).toHaveBeenCalledTimes(2);
    expect(env.lookup).toHaveBeenLastCalledWith({ data: { token: TOKEN } });
  });

  it("never shows the server's text on a failed lookup", async () => {
    env.lookup.mockRejectedValue(new Error("permission denied for function lookup_minor_invite"));
    show();
    expect(await screen.findByText(CHECK_FAILED)).toBeTruthy();
    expect(document.body.textContent).not.toContain("permission denied");
  });

  it("says it is checking, never 'isn't valid', while React Query holds the lookup offline, and goes on once back", async () => {
    onlineManager.setOnline(false);
    env.lookup.mockResolvedValue(pending);
    show();

    expect(await screen.findByText(CHECKING)).toBeTruthy();
    expect(qc.getQueryState(KEY)?.fetchStatus).toBe("paused");
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoVerdict();
    expect(env.lookup).not.toHaveBeenCalled();

    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("button", ACCEPT)).toBeTruthy();
    expect(env.lookup).toHaveBeenCalledTimes(1);
  });

  it("keeps the invitation on screen when a later refresh fails", async () => {
    env.lookup.mockResolvedValueOnce(pending);
    show();
    expect(await screen.findByRole("button", ACCEPT)).toBeTruthy();

    env.lookup.mockRejectedValueOnce(new Error("Something went wrong. Please try again."));
    await act(async () => {
      await qc.refetchQueries();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(qc.getQueryState(KEY)?.status).toBe("error");
    expect(screen.getByRole("button", ACCEPT)).toBeTruthy();
    expect(screen.queryByText(CHECK_FAILED)).toBeNull();
    expect(screen.queryByText(NOT_VALID)).toBeNull();
  });
});

describe("family invitation page: what an answer says", () => {
  it.each([
    ["invalid", NOT_VALID],
    ["expired", "This invitation has expired. Ask your parent or guardian for a new link."],
    ["revoked", "This invitation was cancelled."],
    ["redeemed", "This invitation was already used."],
  ])("an answer of %s says so, with nothing to accept or retry", async (state, words) => {
    env.lookup.mockResolvedValue(answer(state));
    show();
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByRole("button", ACCEPT)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("still says 'isn't valid' for a malformed link, which the server refuses as bad input", async () => {
    env.lookup.mockRejectedValue(
      new Error(
        JSON.stringify([
          {
            origin: "string",
            code: "too_small",
            minimum: 16,
            inclusive: true,
            path: ["token"],
            message: "Too small: expected string to have >=16 characters",
          },
        ]),
      ),
    );
    show();
    expect(await screen.findByText(NOT_VALID)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("family invitation page: accepting", () => {
  it("accepts with the link's token, as before, and says the family is connected", async () => {
    env.lookup.mockResolvedValue(pending);
    env.redeem.mockResolvedValue({ consentRecorded: true });
    show();

    expect(await screen.findByText(/Alex invited you as their minor \(Sam\)\./)).toBeTruthy();
    expect(
      screen.getByText(/If you're under 13, accepting also records their consent/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", ACCEPT));

    expect(await screen.findByText("You're all set")).toBeTruthy();
    expect(env.redeem).toHaveBeenCalledTimes(1);
    expect(env.redeem).toHaveBeenCalledWith({ data: { token: TOKEN } });
  });

  it("keeps Accept on screen with words when accepting fails", async () => {
    const { toast } = await import("sonner");
    env.lookup.mockResolvedValue(pending);
    env.redeem.mockRejectedValue(new Error("network down"));
    show();

    fireEvent.click(await screen.findByRole("button", ACCEPT));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith("Couldn't accept that invitation. Please try again.");
    expect(screen.getByRole("button", ACCEPT)).toBeTruthy();
    expect(screen.queryByText("You're all set")).toBeNull();
  });
});
