import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { createGamePayPalOrder, captureGamePayPalOrder } from "@/lib/paypal.functions";
import { CHECKOUT_UNCONFIRMED_MESSAGE, paymentPolicyMessageOf } from "@/lib/payments-policy";
import { loadPayPalSdk, type PayPalButtons } from "@/lib/paypal-sdk";
import { recordFirstSuccess } from "@/lib/install-offer-store";

/**
 * Renders PayPal's own checkout button. Money goes straight to the host's
 * PayPal account; on capture the server marks the player paid automatically.
 */
export function PayPalCheckoutButton(props: {
  gameId: string;
  clientId: string;
  merchantId: string;
  feeLabel: string;
  onPaid: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let buttons: PayPalButtons | null = null;
    // Why the server refused to start a checkout (say, a guardian has to approve the game first). PayPal reports a
    // failed createOrder only through onError, with its own generic error.
    let startRefusal: string | null = null;
    // The SDK loaded for this game's host: PayPal refuses an order whose payee is not the merchant its SDK was loaded
    // for, and the next pay page can be another host's (paypal-sdk).
    loadPayPalSdk(props.clientId, props.merchantId)
      .then((paypal) => {
        if (cancelled || !ref.current) return;
        ref.current.innerHTML = "";
        buttons = paypal.Buttons({
          style: { layout: "vertical", shape: "pill", label: "pay" },
          createOrder: async () => {
            startRefusal = null;
            try {
              const { orderId } = await createGamePayPalOrder({ data: { gameId: props.gameId } });
              return orderId;
            } catch (e) {
              startRefusal = paymentPolicyMessageOf(e);
              throw e;
            }
          },
          onApprove: async (data: { orderID: string }) => {
            try {
              const res = await captureGamePayPalOrder({ data: { orderId: data.orderID } });
              // "You're in" only when the server says the player is on the roster; null means it could not tell.
              toast.success(
                res.rostered === true
                  ? "Payment confirmed — you're in!"
                  : res.rostered === false
                    ? "Payment confirmed, but you're not on the roster."
                    : "Payment confirmed. Check the game page for your spot on the roster.",
              );
              if (res.rostered === true) recordFirstSuccess();
              props.onPaid();
            } catch (e) {
              // Only messages written for the player; never PayPal's own error text.
              toast.error(paymentPolicyMessageOf(e) ?? CHECKOUT_UNCONFIRMED_MESSAGE);
            }
          },
          onError: (err: unknown) => {
            console.error("[paypal] button error", err);
            toast.error(startRefusal ?? "PayPal checkout hit a problem. Try another method.");
            startRefusal = null;
          },
        });
        buttons.render(ref.current).catch((e: unknown) => {
          // Buttons closed before they were drawn (the player left) need nothing.
          if (!cancelled) console.error("[paypal] buttons failed to render", e);
        });
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      // What PayPal's own React buttons do when they leave the page.
      buttons?.close?.()?.catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.gameId, props.clientId, props.merchantId]);

  if (failed) return null;
  return (
    <div className="rounded-2xl border border-border bg-surface p-3">
      <div className="mb-2 flex items-center justify-between">
        <div className="text-sm font-semibold">Pay {props.feeLabel} — PayPal or card</div>
        <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
          Instant confirmation
        </span>
      </div>
      <p className="mb-2 text-xs text-muted-foreground">
        No PayPal account? Tap{" "}
        <span className="font-semibold text-foreground">Debit or Credit Card</span> below.
      </p>
      <div ref={ref} aria-label="Pay with PayPal or card" />
      {!ready && (
        <div className="py-3 text-center text-xs text-muted-foreground">Loading checkout…</div>
      )}
      <p className="mt-2 text-center text-[11px] text-muted-foreground">
        Goes straight to the host — no proof upload needed.
      </p>
    </div>
  );
}
