// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * The Verify and Requests tabs on /payments, and approving a payment there.
 *
 * Both lists used to start empty and drop a failed read into a toast, so a host saw "No pending submissions." or "No
 * pending requests." while proofs and requests waited, and after a filter switch the previous filter's rows stayed
 * under the new tab until an answer. They now show rows and the empty sentence only from an answer for the filter on
 * screen, offer Try again on a failure, and keep the rows they have when a later refresh fails.
 *
 * Approve and Reject used a bare update with no expected status and no roster place, then told the player "You're on
 * the roster". They now go through reviewPaymentAction, as the game page does, and word the toast and the player's
 * notice from what it answers. Rendered, with the stores stubbed.
 */
const CLAIM = {
  id: "s1",
  game_id: "g1",
  player_id: "p1",
  host_id: "host-1",
  status: "pending",
  submitted_at: "2026-12-01T00:00:00Z",
  paid_amount: 10,
  paid_at: null,
  payment_type: null,
  transaction_reference: null,
  notes: null,
  reviewer_notes: null,
  screenshot_path: null,
};
const REQUEST = {
  id: "r1",
  game_id: "g1",
  player_id: "p1",
  host_id: "host-1",
  status: "pending",
  message: "Can I join?",
  reviewer_notes: null,
  created_at: "2026-12-01T00:00:00Z",
  reviewed_at: null,
};

const env = vi.hoisted(() => ({
  search: { tab: "verify", verify: "", requests: "" } as Record<string, string>,
  listSubs: vi.fn(),
  listReqs: vi.fn(),
  review: vi.fn(),
  saveNote: vi.fn(),
  reviewReq: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => env.search,
  }),
  useNavigate:
    () =>
    ({ search }: { search: (p: Record<string, string>) => Record<string, string> }) => {
      env.search = search(env.search);
    },
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/zod-adapter", () => ({
  zodValidator: (schema: unknown) => schema,
  fallback: (schema: unknown) => schema,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/sample-data", () => ({ GAMES: [] }));
vi.mock("@/lib/format", () => ({ formatGameWhen: () => "" }));
vi.mock("@/lib/managed-profile-names", () => ({
  fetchProfileNameBits: vi.fn(async () => ({
    display_name: "Pat",
    username: null,
    avatar_initials: "PA",
    avatar_url: null,
  })),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/components/payments/UnpaidPlayersPanel", () => ({ UnpaidPlayersPanel: () => null }));
vi.mock("@/components/LegalNotice", () => ({ LegalNotice: () => null }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "host-1" }, loading: false }),
}));
vi.mock("@/lib/payments", () => ({
  PAYMENT_TYPES: [],
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo", fields: {} }),
  listMyPaymentMethods: vi.fn(async () => []),
  createPaymentMethod: vi.fn(),
  updatePaymentMethod: vi.fn(),
  deletePaymentMethod: vi.fn(),
  listHostSubmissions: env.listSubs,
  saveReviewerNote: env.saveNote,
  getSignedProofUrl: vi.fn(async () => null),
  listHostJoinRequests: env.listReqs,
  reviewJoinRequest: env.reviewReq,
}));
vi.mock("@/lib/payments.functions", () => ({ reviewPaymentAction: env.review }));
vi.mock("@/lib/notifications", () => ({ createNotification: env.notify }));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { Route } = await import("@/routes/payments");
const { toast } = await import("sonner");
const { PAID_NOT_PLACED_MESSAGE } = await import("@/lib/payments-policy");
const PaymentsHub = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
const never = () => new Promise<never>(() => {});
const FAILED = Object.assign(new Error("boom: relation payment_submissions"), { code: "PGRST000" });

/** Every call of a list read held until the test answers it, in the order sent. */
function holdReads(fn: typeof env.listSubs) {
  const sent: { status: string; resolve: (v: unknown[]) => void; reject: (e: unknown) => void }[] =
    [];
  fn.mockImplementation(
    (status: string) =>
      new Promise((resolve, reject) => {
        sent.push({ status, resolve, reject });
      }),
  );
  return sent;
}
const switchTo = async (view: ReturnType<typeof render>, name: RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
  view.rerender(<PaymentsHub />);
  await flush();
};
const settle = async (run: () => void) => {
  await act(async () => run());
  await flush();
};

beforeEach(() => {
  env.search = { tab: "verify", verify: "", requests: "" };
  env.listSubs.mockReset();
  env.listSubs.mockResolvedValue([]);
  env.listReqs.mockReset();
  env.listReqs.mockResolvedValue([]);
  env.review.mockReset();
  env.saveNote.mockReset();
  env.saveNote.mockResolvedValue(undefined);
  env.reviewReq.mockReset();
  env.reviewReq.mockResolvedValue(undefined);
  env.notify.mockReset();
  env.notify.mockResolvedValue(undefined);
  for (const fn of [toast.error, toast.success, toast.info, toast.warning])
    vi.mocked(fn).mockClear();
});
afterEach(() => cleanup());

describe("payments: the Verify tab read", () => {
  it("says it is loading, not that there is nothing to verify, until a read answers", async () => {
    env.listSubs.mockImplementation(never);
    render(<PaymentsHub />);
    await flush();
    expect(screen.getByText("Loading payments…")).toBeTruthy();
    expect(screen.queryByText("No pending submissions.")).toBeNull();
  });

  it("a failed first read offers Try again, never 'No pending submissions.'", async () => {
    env.listSubs.mockImplementation(async (status: string) => {
      if (status === "pending") throw FAILED;
      return [];
    });
    const view = render(<PaymentsHub />);
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load payments.");
    expect(screen.queryByText("No pending submissions.")).toBeNull();
    expect(view.container.textContent).not.toContain("boom");

    env.listSubs.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("No pending submissions.")).toBeTruthy();
  });

  it("after a filter switch shows neither the previous filter's rows nor an empty state until its own answer", async () => {
    env.listSubs.mockResolvedValue([CLAIM]);
    const view = render(<PaymentsHub />);
    await flush();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();

    env.listSubs.mockImplementation(async (status: string) =>
      status === "verified" ? never() : [CLAIM],
    );
    fireEvent.click(screen.getByRole("button", { name: /^verified/ }));
    view.rerender(<PaymentsHub />);
    await flush();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.queryByText("No verified submissions.")).toBeNull();
    expect(screen.getByText("Loading payments…")).toBeTruthy();
  });

  it("a failure is the filter's own: another filter that answers shows its answer", async () => {
    env.listSubs.mockImplementation(async (status: string) => {
      if (status === "pending") throw FAILED;
      return [];
    });
    env.search = { tab: "verify", verify: "verified", requests: "" };
    const view = render(<PaymentsHub />);
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("No verified submissions.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^pending/ }));
    view.rerender(<PaymentsHub />);
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("No pending submissions.")).toBeNull();
  });

  it("keeps the rows it has when a later refresh fails", async () => {
    env.listSubs.mockResolvedValue([CLAIM]);
    env.review.mockRejectedValue(new Error("Failed to fetch"));
    render(<PaymentsHub />);
    await flush();
    env.listSubs.mockRejectedValue(FAILED);
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await flush();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // Each refresh reads its filter's list, then the pending count: calls 0 and 4 are the pending lists below.
  it("after a failed read, a switch away and back says it is loading while the new read is out", async () => {
    const sent = holdReads(env.listSubs);
    const view = render(<PaymentsHub />);
    await flush();
    await settle(() => sent[0]!.reject(FAILED));
    expect(screen.getByRole("alert")).toBeTruthy();

    await switchTo(view, /^verified/);
    await switchTo(view, /^pending/);
    expect(sent.map((c) => c.status)).toEqual([
      "pending",
      "pending",
      "verified",
      "pending",
      "pending",
      "pending",
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Loading payments…")).toBeTruthy();
    await settle(() => sent[4]!.resolve([CLAIM]));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });

  it("an older read that answers after a newer one does not replace it", async () => {
    const sent = holdReads(env.listSubs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^verified/);
    await switchTo(view, /^pending/);
    await settle(() => sent[4]!.resolve([CLAIM]));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();

    // The read sent on open, before the claim came in, answers last.
    await settle(() => sent[0]!.resolve([]));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(screen.queryByText("No pending submissions.")).toBeNull();
  });

  it("an older read that fails once a newer one is out is not the panel's failure", async () => {
    const sent = holdReads(env.listSubs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^verified/);
    await switchTo(view, /^pending/);
    await settle(() => sent[0]!.reject(FAILED));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText("Loading payments…")).toBeTruthy();

    await settle(() => sent[4]!.resolve([CLAIM]));
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });

  it("an older read for another filter that answers after this filter's read failed leaves Try again", async () => {
    const sent = holdReads(env.listSubs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^verified/);
    expect(sent.map((c) => c.status)).toEqual(["pending", "pending", "verified", "pending"]);
    await settle(() => sent[2]!.reject(FAILED));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load payments.");

    // The pending read sent on open answers last: it is not the verified list's answer.
    await settle(() => sent[0]!.resolve([CLAIM]));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load payments.");
    expect(screen.queryByText("Loading payments…")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("a review that answers after a filter switch reads the filter on screen", async () => {
    const sent = holdReads(env.listSubs);
    let answerReview: (v: unknown) => void = () => {};
    env.review.mockImplementation(() => new Promise((resolve) => (answerReview = resolve)));
    const view = render(<PaymentsHub />);
    await flush();
    await settle(() => sent[0]!.resolve([CLAIM]));
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await flush();

    await switchTo(view, /^verified/);
    await settle(() => sent[2]!.resolve([]));
    expect(screen.getByText("No verified submissions.")).toBeTruthy();

    await settle(() =>
      answerReview({
        ok: true,
        changed: true,
        placed: true,
        submission: { ...CLAIM, status: "verified" },
      }),
    );
    // The refresh after the review is the newest read: it reads the verified list, not the pending one.
    await settle(() => sent[4]!.resolve([]));
    expect(screen.getByText("No verified submissions.")).toBeTruthy();
    expect(screen.queryByText("Loading payments…")).toBeNull();
    expect(sent.map((c) => c.status)).toEqual([
      "pending",
      "pending",
      "verified",
      "pending",
      "verified",
      "pending",
    ]);
  });

  it("an older pending-count read never overwrites a newer one", async () => {
    const sent = holdReads(env.listSubs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^verified/);
    const badge = () => screen.getByRole("button", { name: /^pending/ }).textContent;
    await settle(() => sent[3]!.resolve([CLAIM, { ...CLAIM, id: "s2" }]));
    expect(badge()).toBe("pending2");

    // The count read sent on open answers last, with the one claim there was then.
    await settle(() => sent[1]!.resolve([CLAIM]));
    expect(badge()).toBe("pending2");
  });
});

describe("payments: the Requests tab read", () => {
  beforeEach(() => {
    env.search = { tab: "requests", verify: "", requests: "" };
  });

  it("says it is loading, not that there are no requests, until a read answers", async () => {
    env.listReqs.mockImplementation(never);
    render(<PaymentsHub />);
    await flush();
    expect(screen.getByText("Loading requests…")).toBeTruthy();
    expect(screen.queryByText("No pending requests.")).toBeNull();
  });

  it("a failed first read offers Try again, never 'No pending requests.'", async () => {
    env.listReqs.mockRejectedValue(FAILED);
    render(<PaymentsHub />);
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load join requests.");
    expect(screen.queryByText("No pending requests.")).toBeNull();

    env.listReqs.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("No pending requests.")).toBeTruthy();
  });

  it("shows the requests a read answers", async () => {
    env.listReqs.mockResolvedValue([REQUEST]);
    render(<PaymentsHub />);
    await flush();
    expect(screen.getByText('"Can I join?"')).toBeTruthy();
    expect(screen.queryByText("No pending requests.")).toBeNull();
  });

  it("after a filter switch shows neither the previous filter's requests nor an empty state until its own answer", async () => {
    env.listReqs.mockResolvedValue([REQUEST]);
    const view = render(<PaymentsHub />);
    await flush();
    expect(screen.getByText('"Can I join?"')).toBeTruthy();

    env.listReqs.mockImplementation(async (status: string) =>
      status === "approved" ? never() : [REQUEST],
    );
    await switchTo(view, /^approved/);
    expect(screen.queryByText('"Can I join?"')).toBeNull();
    expect(screen.queryByText("No approved requests.")).toBeNull();
    expect(screen.getByText("Loading requests…")).toBeTruthy();
  });

  it("keeps the requests it has when a later refresh fails", async () => {
    env.listReqs.mockResolvedValue([REQUEST]);
    render(<PaymentsHub />);
    await flush();
    env.listReqs.mockRejectedValue(FAILED);
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await flush();
    expect(env.reviewReq).toHaveBeenCalledWith("r1", "approved");
    expect(env.listReqs).toHaveBeenCalledTimes(2);
    expect(screen.getByText('"Can I join?"')).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("after a failed read, a switch away and back says it is loading while the new read is out", async () => {
    const sent = holdReads(env.listReqs);
    const view = render(<PaymentsHub />);
    await flush();
    await settle(() => sent[0]!.reject(FAILED));
    expect(screen.getByRole("alert")).toBeTruthy();

    await switchTo(view, /^approved/);
    await switchTo(view, /^pending/);
    expect(sent.map((c) => c.status)).toEqual(["pending", "approved", "pending"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Loading requests…")).toBeTruthy();
    await settle(() => sent[2]!.resolve([REQUEST]));
    expect(screen.getByText('"Can I join?"')).toBeTruthy();
  });

  it("an older read that answers after a newer one does not replace it", async () => {
    const sent = holdReads(env.listReqs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^approved/);
    await switchTo(view, /^pending/);
    await settle(() => sent[2]!.resolve([REQUEST]));
    expect(screen.getByText('"Can I join?"')).toBeTruthy();

    // The read sent on open, before the request came in, answers last.
    await settle(() => sent[0]!.resolve([]));
    expect(screen.getByText('"Can I join?"')).toBeTruthy();
    expect(screen.queryByText("No pending requests.")).toBeNull();
  });

  it("an older read that fails once a newer one is out is not the panel's failure", async () => {
    const sent = holdReads(env.listReqs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^approved/);
    await switchTo(view, /^pending/);
    await settle(() => sent[0]!.reject(FAILED));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText("Loading requests…")).toBeTruthy();

    await settle(() => sent[2]!.resolve([REQUEST]));
    expect(screen.getByText('"Can I join?"')).toBeTruthy();
  });

  it("an older read for another filter that answers after this filter's read failed leaves Try again", async () => {
    const sent = holdReads(env.listReqs);
    const view = render(<PaymentsHub />);
    await flush();
    await switchTo(view, /^approved/);
    expect(sent.map((c) => c.status)).toEqual(["pending", "approved"]);
    await settle(() => sent[1]!.reject(FAILED));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load join requests.");

    // The pending read sent on open answers last: it is not the approved list's answer.
    await settle(() => sent[0]!.resolve([REQUEST]));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load join requests.");
    expect(screen.queryByText("Loading requests…")).toBeNull();
    expect(screen.queryByText('"Can I join?"')).toBeNull();
  });

  it("a review that answers after a filter switch reads the filter on screen", async () => {
    const sent = holdReads(env.listReqs);
    let answerReview: () => void = () => {};
    env.reviewReq.mockImplementation(
      () => new Promise<void>((resolve) => (answerReview = () => resolve())),
    );
    const view = render(<PaymentsHub />);
    await flush();
    await settle(() => sent[0]!.resolve([REQUEST]));
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await flush();

    await switchTo(view, /^approved/);
    await settle(() => sent[1]!.resolve([]));
    expect(screen.getByText("No approved requests.")).toBeTruthy();

    await settle(() => answerReview());
    // The refresh after the review is the newest read: it reads the approved list, not the pending one.
    await settle(() => sent[2]!.resolve([]));
    expect(screen.getByText("No approved requests.")).toBeTruthy();
    expect(screen.queryByText("Loading requests…")).toBeNull();
    expect(sent.map((c) => c.status)).toEqual(["pending", "approved", "approved"]);
  });
});

describe("payments: approving or rejecting a payment from the Verify tab", () => {
  const approve = async (note?: string) => {
    env.listSubs.mockResolvedValue([CLAIM]);
    render(<PaymentsHub />);
    await flush();
    if (note) {
      fireEvent.change(screen.getByPlaceholderText(/Optional note to the player/), {
        target: { value: note },
      });
    }
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await flush();
  };
  const answer = (over: Record<string, unknown>) => ({
    ok: true,
    changed: true,
    submission: { ...CLAIM, status: "verified" },
    ...over,
  });

  it("goes through reviewPaymentAction with the claim on the card and the status the host saw", async () => {
    env.review.mockResolvedValue(answer({ placed: true }));
    await approve();
    expect(env.review).toHaveBeenCalledWith({
      data: {
        gameId: "g1",
        playerId: "p1",
        next: "verified",
        expectedFrom: "pending",
        expectedId: "s1",
      },
    });
  });

  it("tells the player they are on the roster only when the server placed them", async () => {
    env.review.mockResolvedValue(answer({ placed: true }));
    await approve();
    expect(toast.success).toHaveBeenCalledWith("Payment approved");
    expect(env.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "p1",
        type: "payment_verified",
        body: "You're on the roster. See you there!",
      }),
    );
  });

  it("never says 'all set' or 'on the roster' when the place is not known", async () => {
    env.review.mockResolvedValue(answer({ placed: null }));
    await approve();
    expect(toast.success).toHaveBeenCalledWith("Payment approved");
    expect(env.notify).toHaveBeenCalledTimes(1);
    const body = String(env.notify.mock.calls[0]![0].body);
    expect(body).toBe(
      "The host confirmed your payment. Check the game page for your spot on the roster.",
    );
    expect(body).not.toContain("all set");
    expect(body).not.toContain("You're on the roster");
  });

  it("never says 'all set' or 'on the roster' when the answer does not say whether they were placed", async () => {
    const res = answer({});
    expect(res).not.toHaveProperty("placed");
    env.review.mockResolvedValue(res);
    await approve();
    expect(toast.success).toHaveBeenCalledWith("Payment approved");
    expect(env.notify).toHaveBeenCalledTimes(1);
    const body = String(env.notify.mock.calls[0]![0].body);
    expect(body).toBe(
      "The host confirmed your payment. Check the game page for your spot on the roster.",
    );
    expect(body).not.toContain("all set");
    expect(body).not.toContain("You're on the roster");
  });

  it("warns the host, and sends no notice of its own, when the player could not be placed", async () => {
    env.review.mockResolvedValue(answer({ placed: false }));
    await approve();
    expect(toast.warning).toHaveBeenCalledWith(PAID_NOT_PLACED_MESSAGE);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.notify).not.toHaveBeenCalled();
  });

  it("sends no notice, and writes no note, when nothing changed", async () => {
    env.review.mockResolvedValue(answer({ changed: false }));
    await approve("Thanks, got it");
    expect(toast.info).toHaveBeenCalledWith("Already up to date.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.notify).not.toHaveBeenCalled();
    expect(env.saveNote).not.toHaveBeenCalled();
  });

  it("on a refusal shows an error, never a success or a notice, and reads the list again", async () => {
    env.review.mockRejectedValue(
      new Error("Payment status changed since you loaded the page (now rejected). Please refresh."),
    );
    await approve();
    expect(toast.error).toHaveBeenCalledWith(
      "This payment changed since you loaded the page. Refresh and try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.notify).not.toHaveBeenCalled();
    // The read on open, the pending badge read, and the same two again after the refusal.
    expect(env.listSubs).toHaveBeenCalledTimes(4);
  });

  it("never shows raw error text", async () => {
    env.review.mockRejectedValue(new Error('duplicate key value violates "payment_pkey"'));
    await approve();
    const shown = String(vi.mocked(toast.error).mock.calls[0]![0]);
    expect(shown).not.toContain("payment_pkey");
  });

  it("keeps the host's note for the player: on the claim it reviewed, and as the notice", async () => {
    env.review.mockResolvedValue(
      answer({ placed: true, submission: { ...CLAIM, id: "s9", status: "verified" } }),
    );
    await approve("Thanks, got it");
    expect(env.saveNote).toHaveBeenCalledWith("s9", "Thanks, got it");
    expect(env.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: "payment_verified", body: "Thanks, got it" }),
    );
  });

  it("says so when the note could not be saved, and still reports the review", async () => {
    env.review.mockResolvedValue(answer({ placed: true }));
    env.saveNote.mockRejectedValue(new Error("Couldn't save your note. Please try again."));
    await approve("Thanks");
    expect(toast.success).toHaveBeenCalledWith("Payment approved");
    expect(toast.error).toHaveBeenCalledWith("Couldn't save your note.");
    expect(env.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "Thanks" }));
  });

  it("rejects through reviewPaymentAction and tells the player only when it changed", async () => {
    env.listSubs.mockResolvedValue([CLAIM]);
    env.review.mockResolvedValue(answer({ submission: { ...CLAIM, status: "rejected" } }));
    render(<PaymentsHub />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await flush();
    expect(env.review).toHaveBeenCalledWith({
      data: {
        gameId: "g1",
        playerId: "p1",
        next: "rejected",
        expectedFrom: "pending",
        expectedId: "s1",
      },
    });
    expect(toast.success).toHaveBeenCalledWith("Payment rejected");
    expect(env.notify).toHaveBeenCalledWith(expect.objectContaining({ type: "payment_rejected" }));
  });
});
