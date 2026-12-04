/**
 * PayPal's JavaScript SDK, loaded for one host's PayPal account at a time.
 *
 * The money goes straight to the game's host: the server creates the order with the host as its payee. PayPal's
 * buttons check that payee against the merchant-id the SDK script was loaded with, and refuse the checkout when they
 * differ ("Payee(s) passed in transaction does not match expected merchant id"). The app stays loaded from one pay page
 * to the next, so a player can pay two hosts in one visit: each (client id, merchant id) gets its own copy of the SDK.
 *
 * Each copy lives under its own global (the script's data-namespace), never `window.paypal`. Loading the SDK again
 * into a namespace that already holds one destroys the first copy and every button made from it, and two scripts
 * loading at once can run in either order; separate namespaces never touch each other. A load that fails is undone
 * (script removed, global deleted, forgotten), so the next call starts a clean one.
 */

export type PayPalButtons = {
  render: (container: HTMLElement) => Promise<void>;
  close?: () => Promise<void>;
};

export type PayPalSdk = {
  Buttons: (options: Record<string, unknown>) => PayPalButtons;
};

type Loading = { namespace: string; sdk: Promise<PayPalSdk> };

const loads = new Map<string, Loading>();
let namespacesUsed = 0;

/** The SDK script's address for one host's PayPal account. */
export function payPalSdkUrl(clientId: string, merchantId: string): string {
  return `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=USD&intent=capture&merchant-id=${encodeURIComponent(merchantId)}&enable-funding=card,venmo&components=buttons`;
}

const globals = () => window as unknown as Record<string, unknown>;

/**
 * The SDK loaded with exactly this client id and merchant id. Calls for the same pair share one load and one copy;
 * a call for another merchant loads another copy beside it.
 */
export function loadPayPalSdk(clientId: string, merchantId: string): Promise<PayPalSdk> {
  const key = `${clientId}\u0000${merchantId}`;
  const loading = loads.get(key);
  if (loading) return loading.sdk;

  namespacesUsed += 1;
  const namespace = `ballacity_paypal_${namespacesUsed}`;
  const script = document.createElement("script");
  script.src = payPalSdkUrl(clientId, merchantId);
  script.async = true;
  script.setAttribute("data-namespace", namespace);

  const sdk = new Promise<PayPalSdk>((resolve, reject) => {
    const undo = (why: string) => {
      script.remove();
      delete globals()[namespace];
      if (loads.get(key)?.namespace === namespace) loads.delete(key);
      reject(new Error(why));
    };
    script.onload = () => {
      const loaded = globals()[namespace] as Partial<PayPalSdk> | undefined;
      if (typeof loaded?.Buttons === "function") resolve(loaded as PayPalSdk);
      else undo("PayPal loaded without its buttons.");
    };
    script.onerror = () => undo("PayPal failed to load.");
  });
  loads.set(key, { namespace, sdk });
  document.head.appendChild(script);
  return sdk;
}

/** Tests only: forget every load (the scripts and globals stay where they are). */
export function forgetPayPalSdks(): void {
  loads.clear();
}
