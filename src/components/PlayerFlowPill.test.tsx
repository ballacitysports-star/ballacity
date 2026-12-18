// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PlayerFlowPill } from "./PlayerFlowPill";

/**
 * The server can verify a payment and still not place the player (game full, ended or closed, a host's block, a failed
 * placement), and a host can remove a paid player. The pill says "You're In!" for a verified payment only when the
 * flow status's answer found the player on the roster; the status, icon and data-flow-status stay as they are.
 */
afterEach(cleanup);

function pill(ui: React.ReactElement) {
  const { container } = render(ui);
  const el = container.querySelector("[data-flow-status]") as HTMLElement;
  expect(el).not.toBeNull();
  return el;
}

describe("PlayerFlowPill for a verified payment", () => {
  it("a player on the roster: You're In!", () => {
    const el = pill(<PlayerFlowPill status="payment_verified" onRoster />);
    expect(el.getAttribute("aria-label")).toBe("You're In!");
    expect(el.textContent).toBe("You're In!");
    expect(el.getAttribute("title")).toBe("Payment verified — your spot is confirmed.");
    expect(el.getAttribute("data-flow-status")).toBe("payment_verified");
  });

  it("a player on the roster, short: Paid, labelled You're In!", () => {
    const el = pill(<PlayerFlowPill status="payment_verified" onRoster short />);
    expect(el.textContent).toBe("Paid");
    expect(el.getAttribute("aria-label")).toBe("You're In!");
  });

  it("a player not on the roster: Paid · Not on the roster, never You're In", () => {
    const el = pill(<PlayerFlowPill status="payment_verified" onRoster={false} />);
    expect(el.getAttribute("aria-label")).toBe("Paid · Not on the roster");
    expect(el.textContent).toBe("Paid · Not on the roster");
    expect(el.getAttribute("title")).toBe("Payment verified. You're not on the roster.");
    expect(`${el.textContent} ${el.getAttribute("title")}`).not.toMatch(
      /you're in|spot is confirmed/i,
    );
    expect(el.getAttribute("data-flow-status")).toBe("payment_verified");
  });

  it("a player not on the roster, short (the game card): Paid, labelled not on the roster", () => {
    const el = pill(<PlayerFlowPill status="payment_verified" onRoster={false} short />);
    expect(el.textContent).toBe("Paid");
    expect(el.getAttribute("aria-label")).toBe("Paid · Not on the roster");
  });

  it.each([null, undefined])("a place not known (%s): Paid, claiming neither", (onRoster) => {
    const el = pill(<PlayerFlowPill status="payment_verified" onRoster={onRoster} />);
    expect(el.textContent).toBe("Paid");
    expect(el.getAttribute("aria-label")).toBe("Paid");
    expect(el.getAttribute("title")).toBe("Payment verified.");
    expect(`${el.getAttribute("aria-label")} ${el.getAttribute("title")}`).not.toMatch(
      /you're in|roster/i,
    );
    expect(el.getAttribute("data-flow-status")).toBe("payment_verified");
  });

  it("left out, the place is not known", () => {
    const el = pill(<PlayerFlowPill status="payment_verified" />);
    expect(el.getAttribute("aria-label")).toBe("Paid");
    expect(el.getAttribute("title")).toBe("Payment verified.");
  });

  it("keeps the same icon and tone whatever the place", () => {
    const placed = pill(<PlayerFlowPill status="payment_verified" onRoster />);
    const placedSvg = placed.querySelector("svg")!.getAttribute("class");
    const placedClass = placed.getAttribute("class");
    cleanup();
    for (const onRoster of [false, null]) {
      const el = pill(<PlayerFlowPill status="payment_verified" onRoster={onRoster} />);
      expect(el.querySelector("svg")!.getAttribute("class")).toBe(placedSvg);
      expect(el.getAttribute("class")).toBe(placedClass);
      cleanup();
    }
  });
});

describe("PlayerFlowPill for other statuses", () => {
  // A control that the place changes only payment_verified's words. A "confirmed" player off the roster (a free
  // approval game's approved player the game page has not joined yet) still reads "You're In!": that wording is a known
  // follow-up outside this change, so it is not pinned here.
  it.each([true, null])(
    "a confirmed player's pill does not follow the place (place %s)",
    (onRoster) => {
      const el = pill(<PlayerFlowPill status="confirmed" onRoster={onRoster} />);
      expect(el.getAttribute("aria-label")).toBe("You're In!");
      expect(el.getAttribute("data-flow-status")).toBe("confirmed");
    },
  );

  // Every other status keeps its own words whatever the place, including off the roster (false): the verified
  // not-placed wording is only ever for a verified payment.
  it.each([
    "requested",
    "payment_pending",
    "payment_submitted",
    "payment_rejected",
    "rejected",
  ] as const)("a %s player's pill keeps its own words off the roster", (status) => {
    const offRoster = pill(<PlayerFlowPill status={status} onRoster={false} />);
    const label = offRoster.getAttribute("aria-label");
    const title = offRoster.getAttribute("title");
    expect(offRoster.getAttribute("data-flow-status")).toBe(status);
    cleanup();
    const unknown = pill(<PlayerFlowPill status={status} />);
    expect(label).toBe(unknown.getAttribute("aria-label"));
    expect(title).toBe(unknown.getAttribute("title"));
    expect(`${label} ${title}`).not.toMatch(/Not on the roster|Paid ·/);
  });

  it("a confirmed player off the roster never gets the verified-payment words", () => {
    const el = pill(<PlayerFlowPill status="confirmed" onRoster={false} />);
    expect(el.getAttribute("data-flow-status")).toBe("confirmed");
    expect(`${el.getAttribute("aria-label")} ${el.getAttribute("title")}`).not.toMatch(
      /Paid · Not on the roster|Payment verified/,
    );
  });

  it("shows nothing for none", () => {
    const { container } = render(<PlayerFlowPill status="none" onRoster={false} />);
    expect(container.textContent).toBe("");
  });
});
