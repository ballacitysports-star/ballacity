// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  CHECKOUT_UNCONFIRMED_MESSAGE,
  GUARDIAN_PAYMENT_MESSAGE,
  PAYMENT_PRECONDITION_MESSAGES,
  PAYMENT_REFUNDED_MESSAGE,
} from "@/lib/payments-policy";

/**
 * PayPal reports a failed createOrder only through onError, with its own generic
 * error. When the server refused to start the checkout for a reason written for
 * the player (a guardian has to approve the game first), that is what they see.
 */

const h = vi.hoisted(() => ({
  createOrder: vi.fn(),
  captureOrder: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  buttons: null as null | {
    createOrder: () => Promise<string>;
    onApprove: (data: { orderID: string }) => Promise<void>;
    onError: (err: unknown) => void;
  },
  loadSdk: vi.fn(),
  close: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: h.toastError, success: h.toastSuccess } }));
vi.mock("@/lib/paypal.functions", () => ({
  createGamePayPalOrder: h.createOrder,
  captureGamePayPalOrder: h.captureOrder,
}));
vi.mock("@/lib/paypal-sdk", () => ({ loadPayPalSdk: h.loadSdk }));

import { PayPalCheckoutButton } from "./PayPalCheckoutButton";

afterEach(() => {
  cleanup();
  h.toastError.mockReset();
  h.toastSuccess.mockReset();
  h.createOrder.mockReset();
  h.captureOrder.mockReset();
  h.buttons = null;
  h.loadSdk.mockReset();
  h.close.mockReset();
});

/** The SDK the loader hands back for a merchant: its Buttons keep the options they were made with. */
function sdkFor(
  merchantId: string,
  made: Array<{ merchantId: string; opts: NonNullable<typeof h.buttons> }> = [],
) {
  return {
    Buttons: (opts: NonNullable<typeof h.buttons>) => {
      h.buttons = opts;
      made.push({ merchantId, opts });
      return { render: () => Promise.resolve(), close: h.close };
    },
  };
}

async function renderButton() {
  h.close.mockResolvedValue(undefined);
  h.loadSdk.mockImplementation(async (_clientId: string, merchantId: string) => sdkFor(merchantId));
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(
    <PayPalCheckoutButton
      gameId="g1"
      clientId="client"
      merchantId="HOSTMERCHANT1"
      feeLabel="$10"
      onPaid={() => {}}
    />,
  );
  await waitFor(() => expect(h.buttons).not.toBeNull());
}

async function startCheckout(refusal: Error) {
  h.close.mockResolvedValue(undefined);
  h.loadSdk.mockImplementation(async (_clientId: string, merchantId: string) => sdkFor(merchantId));
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.createOrder.mockRejectedValue(refusal);
  render(
    <PayPalCheckoutButton
      gameId="g1"
      clientId="client"
      merchantId="HOSTMERCHANT1"
      feeLabel="$10"
      onPaid={() => {}}
    />,
  );
  await waitFor(() => expect(h.buttons).not.toBeNull());
  // What the PayPal SDK does: call createOrder, and on a rejection call onError with its own error.
  await expect(h.buttons!.createOrder()).rejects.toBe(refusal);
  h.buttons!.onError(new Error("Expected an order id to be passed"));
}

describe("PayPalCheckoutButton: which PayPal it pays through", () => {
  it("draws its buttons from the SDK loaded for this game's host", async () => {
    await renderButton();
    expect(h.loadSdk).toHaveBeenCalledWith("client", "HOSTMERCHANT1");
  });

  it("on another host's game, draws buttons from that host's SDK and closes the last ones", async () => {
    const made: Array<{ merchantId: string; opts: NonNullable<typeof h.buttons> }> = [];
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockImplementation(async (_clientId: string, merchantId: string) =>
      sdkFor(merchantId, made),
    );
    const props = { clientId: "client", feeLabel: "$10", onPaid: () => {} };
    const view = render(<PayPalCheckoutButton gameId="g1" merchantId="HOSTMERCHANT1" {...props} />);
    await waitFor(() => expect(made).toHaveLength(1));

    view.rerender(<PayPalCheckoutButton gameId="g2" merchantId="HOSTMERCHANT2" {...props} />);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(h.loadSdk).toHaveBeenLastCalledWith("client", "HOSTMERCHANT2");
    expect(made[1].merchantId).toBe("HOSTMERCHANT2");
    expect(h.close).toHaveBeenCalledTimes(1);

    // The new buttons start their order for the new game.
    h.createOrder.mockResolvedValue({ orderId: "ORDER-2" });
    await expect(made[1].opts.createOrder()).resolves.toBe("ORDER-2");
    expect(h.createOrder).toHaveBeenCalledWith({ data: { gameId: "g2" } });
  });

  it("on the same game, a host who connected another PayPal account gets buttons from that account's SDK", async () => {
    const made: Array<{ merchantId: string; opts: NonNullable<typeof h.buttons> }> = [];
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockImplementation(async (_clientId: string, merchantId: string) =>
      sdkFor(merchantId, made),
    );
    const props = { gameId: "g1", clientId: "client", feeLabel: "$10", onPaid: () => {} };
    const view = render(<PayPalCheckoutButton merchantId="HOSTMERCHANT1" {...props} />);
    await waitFor(() => expect(made).toHaveLength(1));
    view.rerender(<PayPalCheckoutButton merchantId="HOSTMERCHANT9" {...props} />);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(made.map((m) => m.merchantId)).toEqual(["HOSTMERCHANT1", "HOSTMERCHANT9"]);
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("another game of the same host gets buttons that start their order for that game", async () => {
    const made: Array<{ merchantId: string; opts: NonNullable<typeof h.buttons> }> = [];
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockImplementation(async (_clientId: string, merchantId: string) =>
      sdkFor(merchantId, made),
    );
    const props = {
      clientId: "client",
      merchantId: "HOSTMERCHANT1",
      feeLabel: "$10",
      onPaid: () => {},
    };
    const view = render(<PayPalCheckoutButton gameId="g1" {...props} />);
    await waitFor(() => expect(made).toHaveLength(1));
    view.rerender(<PayPalCheckoutButton gameId="g2" {...props} />);
    await waitFor(() => expect(made).toHaveLength(2));
    h.createOrder.mockResolvedValue({ orderId: "ORDER-2" });
    await made[1].opts.createOrder();
    expect(h.createOrder).toHaveBeenCalledWith({ data: { gameId: "g2" } });
  });

  it("a slow first host's PayPal that arrives after the next host's draws nothing", async () => {
    // Loads for two merchants are separate, so they can finish in either order.
    const made: Array<{ merchantId: string; opts: NonNullable<typeof h.buttons> }> = [];
    const pending = new Map<string, (sdk: unknown) => void>();
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockImplementation(
      (_clientId: string, merchantId: string) =>
        new Promise((resolve) => pending.set(merchantId, resolve)),
    );
    const props = { clientId: "client", feeLabel: "$10", onPaid: () => {} };
    const view = render(<PayPalCheckoutButton gameId="g1" merchantId="HOSTMERCHANT1" {...props} />);
    view.rerender(<PayPalCheckoutButton gameId="g2" merchantId="HOSTMERCHANT2" {...props} />);
    await waitFor(() => expect(pending.size).toBe(2));
    pending.get("HOSTMERCHANT2")!(sdkFor("HOSTMERCHANT2", made));
    await waitFor(() => expect(made).toHaveLength(1));
    pending.get("HOSTMERCHANT1")!(sdkFor("HOSTMERCHANT1", made));
    await new Promise((r) => setTimeout(r, 0));
    expect(made.map((m) => m.merchantId)).toEqual(["HOSTMERCHANT2"]);
  });

  it("buttons that fail to draw are reported, not left as an unhandled rejection", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    error.mockClear(); // the spy is shared with earlier tests
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockResolvedValue({
      Buttons: () => ({ render: () => Promise.reject(new Error("render failed")), close: h.close }),
    });
    render(
      <PayPalCheckoutButton
        gameId="g1"
        clientId="client"
        merchantId="HOSTMERCHANT1"
        feeLabel="$10"
        onPaid={() => {}}
      />,
    );
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("[paypal] buttons failed to render", expect.any(Error)),
    );
  });

  it("buttons closed before they were drawn (the player left) report nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    error.mockClear(); // the spy is shared with earlier tests
    let failRender: (e: Error) => void = () => {};
    h.close.mockResolvedValue(undefined);
    h.loadSdk.mockResolvedValue({
      Buttons: () => ({
        render: () => new Promise<void>((_resolve, reject) => (failRender = reject)),
        close: h.close,
      }),
    });
    render(
      <PayPalCheckoutButton
        gameId="g1"
        clientId="client"
        merchantId="HOSTMERCHANT1"
        feeLabel="$10"
        onPaid={() => {}}
      />,
    );
    await waitFor(() => expect(h.loadSdk).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    cleanup();
    failRender(new Error("Component closed"));
    await new Promise((r) => setTimeout(r, 0));
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalledWith("[paypal] buttons failed to render", expect.anything());
  });

  it("closes its buttons when it leaves the page", async () => {
    await renderButton();
    cleanup();
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("shows nothing when PayPal fails to load", async () => {
    h.loadSdk.mockRejectedValue(new Error("PayPal failed to load."));
    render(
      <PayPalCheckoutButton
        gameId="g1"
        clientId="client"
        merchantId="HOSTMERCHANT1"
        feeLabel="$10"
        onPaid={() => {}}
      />,
    );
    await waitFor(() => expect(screen.queryByLabelText("Pay with PayPal or card")).toBeNull());
  });
});

describe("PayPalCheckoutButton", () => {
  it("shows the guardian message when the server refuses to start the checkout", async () => {
    await startCheckout(new Error(GUARDIAN_PAYMENT_MESSAGE));
    expect(h.toastError).toHaveBeenCalledWith(GUARDIAN_PAYMENT_MESSAGE);
  });

  it("keeps the generic message for any other failure", async () => {
    await startCheckout(new Error("PayPal order failed (422)."));
    expect(h.toastError).toHaveBeenCalledWith("PayPal checkout hit a problem. Try another method.");
  });

  it("shows a payment-rule message when the server refuses to start the checkout", async () => {
    await startCheckout(new Error(PAYMENT_PRECONDITION_MESSAGES.HOST_APPROVAL_REQUIRED));
    expect(h.toastError).toHaveBeenCalledWith(PAYMENT_PRECONDITION_MESSAGES.HOST_APPROVAL_REQUIRED);
  });

  it("after approval, shows the server's message for the player when the capture is refused", async () => {
    await renderButton();
    h.captureOrder.mockRejectedValue(new Error(PAYMENT_REFUNDED_MESSAGE));
    await h.buttons!.onApprove({ orderID: "ORDER-1" });
    expect(h.toastError).toHaveBeenCalledWith(PAYMENT_REFUNDED_MESSAGE);
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("never shows PayPal's own error text after approval", async () => {
    await renderButton();
    h.captureOrder.mockRejectedValue(new Error("PayPal capture failed (422)."));
    await h.buttons!.onApprove({ orderID: "ORDER-1" });
    expect(h.toastError).toHaveBeenCalledWith(CHECKOUT_UNCONFIRMED_MESSAGE);
  });

  it("does not say the player is in when the roster place was not given", async () => {
    await renderButton();
    h.captureOrder.mockResolvedValue({ ok: true, already: false, rostered: false });
    await h.buttons!.onApprove({ orderID: "ORDER-1" });
    // The place was not given (game full, ended, closed or cancelled, or a host's block): no promise that the host
    // will confirm it, which is not true in any of those cases.
    expect(h.toastSuccess).toHaveBeenCalledWith("Payment confirmed, but you're not on the roster.");
    expect(JSON.stringify(h.toastSuccess.mock.calls)).not.toMatch(/host will confirm|you're in/i);
  });

  it("says the player is in only when the server says so, not when it could not tell (re-review)", async () => {
    await renderButton();
    h.captureOrder.mockResolvedValue({ ok: true, already: true, rostered: null });
    await h.buttons!.onApprove({ orderID: "ORDER-1" });
    expect(h.toastSuccess).toHaveBeenCalledWith(
      "Payment confirmed. Check the game page for your spot on the roster.",
    );
    h.captureOrder.mockResolvedValue({ ok: true, already: false, rostered: true });
    await h.buttons!.onApprove({ orderID: "ORDER-1" });
    expect(h.toastSuccess).toHaveBeenLastCalledWith("Payment confirmed — you're in!");
  });
});
