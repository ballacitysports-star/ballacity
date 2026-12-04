// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { forgetPayPalSdks, loadPayPalSdk, payPalSdkUrl } from "./paypal-sdk";

/**
 * PayPal's buttons refuse an order whose payee is not the merchant the SDK was loaded for, and every game's payee is
 * its host. jsdom does not fetch the script: each test plays the browser, putting the SDK under the script's
 * namespace and then firing its load (or error).
 */

const globals = window as unknown as Record<string, unknown>;
const scripts = () =>
  Array.from(document.head.querySelectorAll<HTMLScriptElement>("script[data-namespace]"));
const fakeSdk = () => ({ Buttons: () => ({ render: () => Promise.resolve() }) });

function finishLoad(script: HTMLScriptElement, sdk: unknown = fakeSdk()) {
  globals[script.dataset.namespace!] = sdk;
  script.onload?.(new Event("load"));
  return sdk;
}

const param = (script: HTMLScriptElement, name: string) =>
  new URL(script.src).searchParams.get(name);

afterEach(() => {
  for (const s of scripts()) {
    delete globals[s.dataset.namespace!];
    s.remove();
  }
  forgetPayPalSdks();
});

describe("loadPayPalSdk", () => {
  it("loads the SDK for the host's merchant id under its own namespace, never window.paypal", async () => {
    const sdk = loadPayPalSdk("client", "MERCHANT1");
    expect(scripts()).toHaveLength(1);
    const [script] = scripts();
    expect(script.src).toBe(payPalSdkUrl("client", "MERCHANT1"));
    expect(param(script, "client-id")).toBe("client");
    expect(param(script, "merchant-id")).toBe("MERCHANT1");
    expect(param(script, "intent")).toBe("capture");
    expect(param(script, "currency")).toBe("USD");
    expect(script.dataset.namespace).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    expect(script.dataset.namespace).not.toBe("paypal");
    const loaded = finishLoad(script);
    await expect(sdk).resolves.toBe(loaded);
  });

  it("shares one load for the same client and merchant, at once and later", async () => {
    const a = loadPayPalSdk("client", "MERCHANT1");
    const b = loadPayPalSdk("client", "MERCHANT1");
    expect(scripts()).toHaveLength(1);
    const loaded = finishLoad(scripts()[0]);
    await expect(a).resolves.toBe(loaded);
    await expect(b).resolves.toBe(loaded);
    await expect(loadPayPalSdk("client", "MERCHANT1")).resolves.toBe(loaded);
    expect(scripts()).toHaveLength(1);
  });

  it("loads another copy for another host's merchant id, and leaves the first one where it is", async () => {
    const first = loadPayPalSdk("client", "MERCHANT1");
    const firstSdk = finishLoad(scripts()[0]);
    await expect(first).resolves.toBe(firstSdk);

    const second = loadPayPalSdk("client", "MERCHANT2");
    expect(scripts()).toHaveLength(2);
    const [s1, s2] = scripts();
    expect(param(s2, "merchant-id")).toBe("MERCHANT2");
    expect(s2.dataset.namespace).not.toBe(s1.dataset.namespace);
    const secondSdk = finishLoad(s2);
    await expect(second).resolves.toBe(secondSdk);
    expect(globals[s1.dataset.namespace!]).toBe(firstSdk);

    // Back on the first host's game: its own copy, with no new script.
    await expect(loadPayPalSdk("client", "MERCHANT1")).resolves.toBe(firstSdk);
    expect(scripts()).toHaveLength(2);
  });

  it("a client id of its own is another copy too", () => {
    void loadPayPalSdk("client", "MERCHANT1");
    void loadPayPalSdk("other-client", "MERCHANT1");
    expect(scripts().map((s) => param(s, "client-id"))).toEqual(["client", "other-client"]);
  });

  it("two hosts' copies loading at once each get their own, whichever finishes first", async () => {
    const first = loadPayPalSdk("client", "MERCHANT1");
    const second = loadPayPalSdk("client", "MERCHANT2");
    const [s1, s2] = scripts();
    const secondSdk = finishLoad(s2);
    const firstSdk = finishLoad(s1);
    await expect(second).resolves.toBe(secondSdk);
    await expect(first).resolves.toBe(firstSdk);
  });

  it("a load that fails is undone, and the next call starts a clean one", async () => {
    const failed = loadPayPalSdk("client", "MERCHANT1");
    const [script] = scripts();
    script.onerror?.(new Event("error"));
    await expect(failed).rejects.toThrow("PayPal failed to load.");
    expect(scripts()).toHaveLength(0);

    const retry = loadPayPalSdk("client", "MERCHANT1");
    expect(scripts()).toHaveLength(1);
    const loaded = finishLoad(scripts()[0]);
    await expect(retry).resolves.toBe(loaded);
  });

  it("a script that loads without the buttons is undone too", async () => {
    const load = loadPayPalSdk("client", "MERCHANT1");
    const [script] = scripts();
    const namespace = script.dataset.namespace!;
    globals[namespace] = {};
    script.onload?.(new Event("load"));
    await expect(load).rejects.toThrow("PayPal loaded without its buttons.");
    expect(scripts()).toHaveLength(0);
    expect(globals[namespace]).toBeUndefined();
  });
});
