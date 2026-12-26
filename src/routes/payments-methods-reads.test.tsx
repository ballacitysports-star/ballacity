// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * The Methods tab on /payments when the read of the host's payment methods fails. A failed read used to show "No
 * payment methods yet" and was never tried again, so a host with saved methods saw none and could add the same one
 * again (adding is an insert, so a second copy). The read is now tried until it answers (src/lib/read-retry.ts), the
 * panel says it is loading or trying again meanwhile, and the empty state waits for an answer. A refresh after an add
 * stops those tries, so a slower one cannot put back the list from before. Rendered, with the stores stubbed.
 */
const VENMO = {
  id: "m-venmo",
  host_id: "host-1",
  payment_type: "venmo",
  label: "Venmo",
  username: "@host",
  payment_url: null,
  contact_info: null,
  instructions: null,
  is_enabled: true,
};
const CASHAPP = {
  ...VENMO,
  id: "m-cashapp",
  payment_type: "cashapp",
  label: "Cash App",
  username: "$host",
};

const env = vi.hoisted(() => ({
  user: { id: "host-1" } as { id: string } | null,
  navigate: vi.fn(),
  listMethods: vi.fn(),
  createMethod: vi.fn(),
  updateMethod: vi.fn(),
  deleteMethod: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    options: opts,
    useSearch: () => ({ tab: "", verify: "", requests: "" }),
  }),
  useNavigate: () => env.navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("@tanstack/zod-adapter", () => ({
  zodValidator: (schema: unknown) => schema,
  fallback: (schema: unknown) => schema,
}));
vi.mock("@/lib/seo", () => ({ pageHead: () => ({}) }));
vi.mock("@/lib/sample-data", () => ({ GAMES: [] }));
vi.mock("@/lib/format", () => ({ formatGameWhen: () => "" }));
vi.mock("@/lib/managed-profile-names", () => ({ fetchProfileNameBits: vi.fn() }));
vi.mock("@/components/UserAvatar", () => ({ UserAvatar: () => null }));
vi.mock("@/components/payments/UnpaidPlayersPanel", () => ({ UnpaidPlayersPanel: () => null }));
vi.mock("@/components/LegalNotice", () => ({ LegalNotice: () => null }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: env.user, loading: false }) }));
vi.mock("@/lib/payments", () => ({
  PAYMENT_TYPES: [
    { id: "venmo", name: "Venmo", emoji: "$", fields: { username: "Venmo username" } },
  ],
  paymentTypeMeta: () => ({ emoji: "$", name: "Venmo", fields: { username: "Venmo username" } }),
  listMyPaymentMethods: env.listMethods,
  createPaymentMethod: env.createMethod,
  updatePaymentMethod: env.updateMethod,
  deletePaymentMethod: env.deleteMethod,
  listHostSubmissions: vi.fn(async () => []),
  saveReviewerNote: vi.fn(),
  getSignedProofUrl: vi.fn(),
  listHostJoinRequests: vi.fn(async () => []),
  reviewJoinRequest: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { Route } = await import("@/routes/payments");
const { toast } = await import("sonner");
const {
  READ_RETRY_FIRST_MS,
  READ_RETRY_MAX_MS,
  READ_TRY_FIRST_DEADLINE_MS,
  READ_TRY_MAX_DEADLINE_MS,
} = await import("@/lib/read-retry");
const PaymentsHub = (Route as unknown as { options: { component: () => ReactNode } }).options
  .component;

const LOADING = "Loading your payment methods…";
const METHODS_RETRYING = "Couldn't load your payment methods yet. Trying again…";
const EMPTY = "No payment methods yet";

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const status = () => screen.queryByRole("status")?.textContent ?? null;

/** A read that answers only when the test says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  env.user = { id: "host-1" };
  env.navigate.mockReset();
  env.listMethods.mockReset();
  env.listMethods.mockResolvedValue([VENMO]);
  env.createMethod.mockReset();
  env.createMethod.mockResolvedValue(CASHAPP);
  env.updateMethod.mockReset();
  env.updateMethod.mockResolvedValue(undefined);
  env.deleteMethod.mockReset();
  env.deleteMethod.mockResolvedValue(undefined);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("payments: the Methods tab read", () => {
  it("says it is loading, not that there are no methods, while the read has not answered", async () => {
    env.listMethods.mockReturnValue(new Promise(() => {}));
    render(<PaymentsHub />);
    await advance(0);
    expect(status()).toBe(LOADING);
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("tries a failed read again, says so meanwhile, and shows the methods once it answers", async () => {
    env.listMethods
      .mockRejectedValueOnce(new Error("Sign in to see your payment methods."))
      .mockResolvedValueOnce([VENMO]);
    render(<PaymentsHub />);
    expect(screen.queryByText(EMPTY)).toBeNull();
    await advance(0);
    expect(status()).toBe(METHODS_RETRYING);
    expect(screen.queryByText(EMPTY)).toBeNull();
    // The status line says it; no toast on top.
    expect(toast.error).not.toHaveBeenCalled();
    await advance(READ_RETRY_FIRST_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(status()).toBeNull();
    expect(screen.getByText("@host")).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("shows the empty state once a read answers with no methods, and does not read again", async () => {
    env.listMethods.mockResolvedValue([]);
    render(<PaymentsHub />);
    await advance(0);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(status()).toBeNull();
    await advance(READ_RETRY_MAX_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(1);
  });

  it("keeps the list a refresh after an add read when the first read answers later", async () => {
    const firstTry = deferred<(typeof VENMO)[]>();
    env.listMethods.mockReturnValueOnce(firstTry.promise).mockResolvedValueOnce([VENMO, CASHAPP]);
    render(<PaymentsHub />);
    await advance(0);
    expect(status()).toBe(LOADING);

    fireEvent.click(screen.getByRole("button", { name: "Add payment method" }));
    fireEvent.change(screen.getByPlaceholderText("Venmo username"), {
      target: { value: "$host" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save method" }));
    await advance(0);
    expect(env.createMethod).toHaveBeenCalledTimes(1);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(status()).toBeNull();
    expect(screen.getByText("$host")).toBeTruthy();

    // The refresh answered, so the first read's late answer (the list from before the add) is not shown, and that read
    // starts no more tries.
    await act(async () => {
      firstTry.resolve([VENMO]);
    });
    await advance(0);
    expect(screen.getByText("@host")).toBeTruthy();
    expect(screen.getByText("$host")).toBeTruthy();
    await advance(READ_TRY_MAX_DEADLINE_MS);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(screen.getByText("$host")).toBeTruthy();
  });

  it("stops trying once the tab is closed", async () => {
    env.listMethods.mockRejectedValue(new Error("Failed to fetch"));
    const { unmount } = render(<PaymentsHub />);
    await advance(READ_RETRY_FIRST_MS * 3);
    const calls = env.listMethods.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    unmount();
    await advance(READ_RETRY_MAX_MS * 4);
    expect(env.listMethods).toHaveBeenCalledTimes(calls);
  });

  it("cancels the request of each try that is let go, and the one still out when the tab is closed", async () => {
    // Each try hands its request its AbortSignal (src/lib/read-retry.ts). While every request is lost, tries start at
    // 0, 8 and 24 s, and the one at 40 s lets the third go.
    env.listMethods.mockImplementation(() => new Promise(() => {}));
    const { unmount } = render(<PaymentsHub />);
    await advance(READ_TRY_FIRST_DEADLINE_MS + 2 * READ_TRY_MAX_DEADLINE_MS);
    const cancelled = () =>
      env.listMethods.mock.calls.map((c) => (c[0] as AbortSignal | undefined)?.aborted);
    expect(cancelled()).toEqual([false, false, true, false]);
    unmount();
    expect(cancelled()).toEqual([true, true, true, true]);
  });
});

/**
 * Turning a payment method off, or deleting it (a wrong or compromised handle, say). A failed write was an unhandled
 * rejection with no message, and a write that matched no row counted as done (updatePaymentMethod and
 * deletePaymentMethod now throw for that), so the host was not told the handle was still live on players' pay page.
 * After a failed write the list is read again, so a method removed elsewhere (in another tab, say) leaves the screen
 * instead of failing on every tap; that read says nothing more if it fails too.
 */
describe("payments: changing or deleting a method", () => {
  const SAVE_FAILED = "Couldn't save this payment method. Please try again.";
  // The method card's toggle and delete buttons, which are icons only.
  const iconButtons = () => screen.getAllByRole("button").filter((b) => !b.textContent?.trim());
  beforeEach(() => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });
  afterEach(() => {
    vi.mocked(window.confirm).mockRestore();
  });

  async function openMethods() {
    render(<PaymentsHub />);
    await advance(0);
    expect(screen.getByText("@host")).toBeTruthy();
    expect(env.listMethods).toHaveBeenCalledTimes(1);
  }

  it("says so when turning a method off fails, and reads the list again", async () => {
    env.updateMethod.mockRejectedValue(new Error(SAVE_FAILED));
    await openMethods();
    fireEvent.click(iconButtons()[0]!);
    await advance(0);
    expect(env.updateMethod).toHaveBeenCalledWith("m-venmo", { is_enabled: false });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    // The read answered with the method still there, so it stays.
    expect(screen.getByText("@host")).toBeTruthy();
  });

  it("a method removed elsewhere leaves the screen when turning it off finds no row", async () => {
    env.updateMethod.mockRejectedValue(new Error(SAVE_FAILED));
    await openMethods();
    env.listMethods.mockResolvedValue([]);
    fireEvent.click(iconButtons()[0]!);
    await advance(0);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("@host")).toBeNull();
    expect(screen.getByText(EMPTY)).toBeTruthy();
  });

  it("a method removed elsewhere leaves the screen when deleting it finds no row", async () => {
    env.deleteMethod.mockRejectedValue(new Error(SAVE_FAILED));
    await openMethods();
    env.listMethods.mockResolvedValue([]);
    fireEvent.click(iconButtons()[1]!);
    await advance(0);
    expect(env.deleteMethod).toHaveBeenCalledWith("m-venmo");
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
    expect(env.listMethods).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("@host")).toBeNull();
    expect(screen.getByText(EMPTY)).toBeTruthy();
  });

  it.each([
    ["turning it off", 0],
    ["deleting it", 1],
  ])(
    "when %s fails and the read after it fails too, keeps the list and shows only the change's message",
    async (_action, button) => {
      env.updateMethod.mockRejectedValue(new Error(SAVE_FAILED));
      env.deleteMethod.mockRejectedValue(new Error(SAVE_FAILED));
      await openMethods();
      env.listMethods.mockRejectedValue(new Error("Failed to fetch"));
      fireEvent.click(iconButtons()[button]!);
      await advance(0);
      expect(env.listMethods).toHaveBeenCalledTimes(2);
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(SAVE_FAILED);
      expect(screen.getByText("@host")).toBeTruthy();
    },
  );

  it("says so when turning a method off fails, never with the database's text", async () => {
    env.updateMethod.mockRejectedValue(
      Object.assign(new Error('permission denied for table "host_payment_methods"'), {
        code: "PGRST000",
      }),
    );
    await openMethods();
    fireEvent.click(iconButtons()[0]!);
    await advance(0);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(toast.error).mock.calls[0]![0])).not.toContain("host_payment_methods");
    expect(env.listMethods).toHaveBeenCalledTimes(2);
  });

  it("says so when deleting a method fails, never with the database's text", async () => {
    env.deleteMethod.mockRejectedValue(
      Object.assign(new Error('permission denied for table "host_payment_methods"'), {
        code: "PGRST000",
      }),
    );
    await openMethods();
    fireEvent.click(iconButtons()[1]!);
    await advance(0);
    expect(env.deleteMethod).toHaveBeenCalledWith("m-venmo");
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(toast.error).mock.calls[0]![0])).not.toContain("host_payment_methods");
    expect(env.listMethods).toHaveBeenCalledTimes(2);
  });

  it("reads the list again once a change is saved", async () => {
    await openMethods();
    fireEvent.click(iconButtons()[0]!);
    await advance(0);
    fireEvent.click(iconButtons()[1]!);
    await advance(0);
    expect(env.updateMethod).toHaveBeenCalledTimes(1);
    expect(env.deleteMethod).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(env.listMethods).toHaveBeenCalledTimes(3);
  });

  // The read after a saved change is not quiet (only the read after a failed change is): nothing else has told the
  // host anything, so a list that could not be read again says so.
  it.each([
    ["turning it off", 0],
    ["deleting it", 1],
  ])(
    "when %s is saved and the read after it fails, says the list could not be loaded",
    async (_action, button) => {
      await openMethods();
      env.listMethods.mockRejectedValue(new Error("boom: list read failed"));
      fireEvent.click(iconButtons()[button]!);
      await advance(0);
      expect(env.updateMethod).toHaveBeenCalledTimes(button === 0 ? 1 : 0);
      expect(env.deleteMethod).toHaveBeenCalledTimes(button === 1 ? 1 : 0);
      expect(env.listMethods).toHaveBeenCalledTimes(2);
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't load your payment methods. Please try again.",
      );
      expect(String(vi.mocked(toast.error).mock.calls[0]![0])).not.toContain("boom");
      // The list shown before stays.
      expect(screen.getByText("@host")).toBeTruthy();
    },
  );
});
