import { useEffect, useState } from "react";
import { getPayPalCheckoutConfig } from "@/lib/paypal.functions";

export type PayPalCheckoutConfig = { clientId: string; merchantId: string };

type FetchConfig = (
  gameId: string,
) => Promise<{ clientId: string | null; merchantId: string | null }>;

const fetchFromServer: FetchConfig = (gameId) => getPayPalCheckoutConfig({ data: { gameId } });

/** How long the lookup may take before the pay screen stops waiting for it. */
export const PAYPAL_CONFIG_DEADLINE_MS = 6000;

export type PayPalCheckoutConfigState = {
  /** The PayPal button's config, or null when PayPal is not set up, failed, or has not answered yet. */
  config: PayPalCheckoutConfig | null;
  /** True once the lookup answered, failed or ran past its deadline. */
  settled: boolean;
  /** True when the lookup failed or ran past its deadline without an answer (a late answer clears it). */
  failed: boolean;
};

/**
 * The PayPal button's public config for a game's pay screen.
 *
 * It loads beside the screen's own reads and has its own deadline. The pay page
 * used to await it, with no deadline, before leaving its loading state, so a
 * slow answer from the server held the whole screen on "Loading payment
 * options…". It must still not be treated as "no PayPal" before it settles: for
 * a host who only takes PayPal, that would tell the player the host hasn't set
 * up payment and to arrange it directly. So the page waits on `settled` only
 * when there is nothing else to show. A late answer after the deadline still
 * shows the PayPal button. A lookup that failed, or has not answered by its
 * deadline, is `failed`: not "no PayPal" either.
 *
 * `retryKey` re-runs the lookup (the screen's Retry button).
 */
export function usePayPalCheckoutConfig(
  gameId: string | undefined,
  fetchConfig: FetchConfig = fetchFromServer,
  retryKey: number = 0,
  deadlineMs: number = PAYPAL_CONFIG_DEADLINE_MS,
): PayPalCheckoutConfigState {
  const [config, setConfig] = useState<PayPalCheckoutConfig | null>(null);
  const [settled, setSettled] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setConfig(null);
    setSettled(!gameId);
    setFailed(false);
    if (!gameId) return;
    let cancelled = false;
    const deadline = setTimeout(() => {
      if (cancelled) return;
      setSettled(true);
      setFailed(true);
    }, deadlineMs);
    fetchConfig(gameId)
      .then((cfg) => {
        clearTimeout(deadline);
        if (cancelled) return;
        setFailed(false);
        if (cfg.clientId && cfg.merchantId) {
          setConfig({ clientId: cfg.clientId, merchantId: cfg.merchantId });
        }
      })
      .catch(() => {
        // Not "PayPal not set up": the server could not say.
        clearTimeout(deadline);
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setSettled(true);
      });
    return () => {
      cancelled = true;
      clearTimeout(deadline);
    };
    // fetchConfig is a dependency in name only: callers pass a stable function.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, retryKey, deadlineMs]);

  return { config, settled, failed };
}

/**
 * What the pay screen shows once its own reads are done: the payment options, the "host hasn't set up payment"
 * empty state, or still "Loading payment options…". With no other method to offer it waits for PayPal to settle,
 * so a PayPal-only host's players are never told to arrange payment directly just because PayPal was slow. A PayPal
 * lookup that failed or ran past its deadline is "failed" (the page's "Couldn't reach the payment service." and
 * Retry): only an answer is "empty".
 */
export function payOptionsView(input: {
  hasOtherMethods: boolean;
  paypal: PayPalCheckoutConfigState;
}): "options" | "empty" | "loading" | "failed" {
  if (input.hasOtherMethods || input.paypal.config) return "options";
  if (input.paypal.failed) return "failed";
  return input.paypal.settled ? "empty" : "loading";
}
