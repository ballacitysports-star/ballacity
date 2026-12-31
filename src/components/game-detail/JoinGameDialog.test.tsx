// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { JoinGameDialog } from "./JoinGameDialog";
import { RiskAcknowledgmentDialog } from "@/components/safety/RiskAcknowledgmentDialog";
import { LEGAL_REVIEW_LABEL, RISK_ACKNOWLEDGMENT } from "@/lib/safety";
import { isLegalReviewed } from "@/lib/legal-review";
import { endDialogExit, holdDialogExitAnimation } from "@/components/ui/hold-dialog-exit.testutil";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderJoin(props: Partial<Parameters<typeof JoinGameDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onOpenChange = vi.fn();
  const utils = render(
    <JoinGameDialog
      open
      onOpenChange={onOpenChange}
      gameTitle="Friday pickup"
      rosterNote="You'll be added to the roster. Cancel any time."
      outcome="join"
      summary={<div data-testid="summary">Tomorrow · 6:00 PM</div>}
      needsAck
      onConfirm={onConfirm}
      {...props}
    />,
  );
  return { ...utils, onConfirm, onOpenChange };
}

const box = () => screen.getByRole("checkbox", { name: RISK_ACKNOWLEDGMENT.checkboxLabel });
const following = (a: Node, b: Node) =>
  !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("JoinGameDialog (free game, one dialog)", () => {
  it("is a single role=dialog: the game's facts, the roster note and the risk acknowledgment", () => {
    renderJoin();
    const dialog = screen.getByRole("dialog", { name: /join this game\?/i });
    expect(dialog.textContent).toContain("You'll be added to the roster. Cancel any time.");
    expect(following(screen.getByTestId("summary"), box())).toBe(true);
    expect(dialog.textContent).toContain(RISK_ACKNOWLEDGMENT.title);
    expect(dialog.textContent).toContain(RISK_ACKNOWLEDGMENT.text);
    for (const p of RISK_ACKNOWLEDGMENT.points) expect(dialog.textContent).toContain(p);
    expect(dialog.textContent).toContain(RISK_ACKNOWLEDGMENT.disclaimer);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the LEGAL REVIEW REQUIRED tag while the acknowledgments are unreviewed", () => {
    renderJoin();
    const dialog = screen.getByRole("dialog");
    if (isLegalReviewed("safetyAcknowledgments")) {
      expect(dialog.textContent).not.toContain(LEGAL_REVIEW_LABEL);
    } else {
      expect(dialog.textContent).toContain(LEGAL_REVIEW_LABEL);
    }
  });

  it("starts unticked; a tap without the tick joins nothing, goes to the box and says to tick it", () => {
    const { onConfirm } = renderJoin();
    const scrolled = vi.fn();
    box().scrollIntoView = scrolled;
    const agree = screen.getByRole("button", { name: /^agree & join$/i });
    expect(box().getAttribute("aria-checked")).toBe("false");
    // A grey button said nothing: this one can be tapped, and answers.
    expect((agree as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("Tick the box to join")).toBeNull();

    fireEvent.click(agree);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(box());
    expect(scrolled).toHaveBeenCalledTimes(1);
    const hint = screen.getByRole("alert");
    expect(hint.textContent).toBe("Tick the box to join");
    expect(box().getAttribute("aria-describedby")).toBe(hint.id);
    expect(box().getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(agree);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(box());
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box().hasAttribute("aria-describedby")).toBe(false);
    expect(box().hasAttribute("aria-invalid")).toBe(false);
    fireEvent.click(agree);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("opens with the focus on the dialog, so it is read from its title and not from the box", () => {
    renderJoin();
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("keeps the buttons in one row at the bottom that stays in view, and the box out of it", () => {
    renderJoin();
    const agree = screen.getByRole("button", { name: /^agree & join$/i });
    const row = agree.parentElement!;
    expect(row).toBe(screen.getByRole("dialog").lastElementChild!.previousElementSibling);
    expect(row.contains(screen.getByRole("button", { name: /^cancel$/i }))).toBe(true);
    for (const cls of ["sticky", "bottom-0"]) expect(row.className.split(" ")).toContain(cls);
    // The tick is given under the risk text, never beside a button that is always in view.
    expect(row.contains(box())).toBe(false);
    for (const b of row.querySelectorAll("button")) {
      expect(b.className.split(" ")).toContain("min-h-11");
    }
  });

  it("follows a rule the host changes while it is open, and stops promising a place", () => {
    const { rerender, onConfirm, onOpenChange } = renderJoin();
    rerender(
      <JoinGameDialog
        open
        onOpenChange={onOpenChange}
        gameTitle="Friday pickup"
        rosterNote="You'll be added to the roster. Cancel any time."
        outcome="request"
        needsAck
        onConfirm={onConfirm}
      >
        <p>The host will see your name</p>
      </JoinGameDialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Request a spot?" });
    expect(dialog.textContent).not.toContain("You'll be added to the roster");
    // What the page adds for a request reads before the button that sends it.
    const ask = screen.getByRole("button", { name: "Agree & request spot" });
    expect(following(screen.getByText("The host will see your name"), ask)).toBe(true);
    fireEvent.click(ask);
    expect(screen.getByRole("alert").textContent).toBe("Tick the box to request a spot");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("starts over on every opening: no tick, and no reminder to tick", () => {
    const { rerender, onConfirm, onOpenChange } = renderJoin();
    fireEvent.click(screen.getByRole("button", { name: /^agree & join$/i }));
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(box());
    expect(box().getAttribute("aria-checked")).toBe("true");
    const again = (open: boolean) => (
      <JoinGameDialog
        open={open}
        onOpenChange={onOpenChange}
        gameTitle="Friday pickup"
        rosterNote="You'll be added to the roster."
        outcome="join"
        needsAck
        onConfirm={onConfirm}
      />
    );
    rerender(again(false));
    rerender(again(true));
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^agree & join$/i }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps the acknowledgment and its button while closing, when the caller has cleared needsAck", () => {
    holdDialogExitAnimation();
    const { rerender, onConfirm, onOpenChange } = renderJoin();
    fireEvent.click(box());
    // The route closes with open=false and needsAck falling back to false in the same render, and the game may have
    // changed with it.
    rerender(
      <JoinGameDialog
        open={false}
        onOpenChange={onOpenChange}
        gameTitle="Friday pickup"
        rosterNote="You'll be added to the roster."
        outcome="request"
        needsAck={false}
        onConfirm={onConfirm}
      />,
    );
    // Radix keeps the content mounted for the exit animation: it must not change during it.
    const closing = screen.getByRole("dialog", { hidden: true });
    expect(closing.getAttribute("data-state")).toBe("closed");
    expect(closing.textContent).toContain(RISK_ACKNOWLEDGMENT.title);
    expect(closing.textContent).toContain("Tomorrow · 6:00 PM");
    expect(screen.queryByRole("button", { name: /^request spot$/i, hidden: true })).toBeNull();
    // Nothing more goes out from a dialog that is on its way out.
    fireEvent.click(screen.getByRole("button", { name: /^agree & join$/i, hidden: true }));
    expect(onConfirm).not.toHaveBeenCalled();
    endDialogExit();
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    // Reopened without the acknowledgment due: the new state shows at once.
    rerender(
      <JoinGameDialog
        open
        onOpenChange={onOpenChange}
        gameTitle="Friday pickup"
        rosterNote="You'll be added to the roster."
        outcome="join"
        needsAck={false}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^join game$/i })).toBeTruthy();
  });

  it("Cancel closes without confirming", () => {
    const { onConfirm, onOpenChange } = renderJoin();
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disables both the tick and the confirm while submitting", () => {
    renderJoin({ submitting: true });
    expect((screen.getByRole("checkbox") as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^agree & join$/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("with the current version already on file: no checkbox, Join game is enabled", () => {
    const { onConfirm } = renderJoin({ needsAck: false });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("dialog").textContent).not.toContain(RISK_ACKNOWLEDGMENT.text);
    const join = screen.getByRole("button", { name: /^join game$/i });
    expect((join as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(join);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

// Measured in a browser at 360 px: the game's title is kept to one line, and a title longer than the phone made every
// row of the dialog as wide as the title (572 px of text in a 360 px dialog, the buttons off the right edge). The
// header has to be allowed to shrink for the title to be cut instead.
describe("a game title longer than the phone is cut, and does not widen the dialog", () => {
  const LONG =
    "Early Bird Small-Sided 5v5 With A Very Long Title That Should Wrap Or Truncate Gracefully";

  it.each([
    [
      "the join dialog",
      () => renderJoin({ gameTitle: LONG }),
      () => screen.getByRole("dialog", { name: /join this game/i }),
    ],
    [
      "Before you join",
      () =>
        render(
          <RiskAcknowledgmentDialog
            open
            onOpenChange={() => {}}
            gameTitle={LONG}
            outcome="request"
            onConfirm={() => {}}
          />,
        ),
      () => screen.getByRole("dialog", { name: /before you join/i }),
    ],
  ])("%s", (_name, show, find) => {
    show();
    const dialog = find();
    const title = screen.getByText(LONG);
    expect(title.className.split(" ")).toContain("truncate");
    // The dialog's own child that holds the title: it may be narrower than its one-line content.
    const row = [...dialog.children].find((child) => child.contains(title));
    expect(row).toBeTruthy();
    expect(row!.className.split(" ")).toContain("min-w-0");
  });
});

describe("RiskAcknowledgmentDialog (request, parent ask and pay page)", () => {
  it.each([
    ["request", "Agree & request spot", "Tick the box to request a spot"],
    ["parent", "Agree & ask parent", "Tick the box to ask your parent"],
    ["pay", "Agree & continue", "Tick the box to continue"],
  ] as const)(
    "%s: named Before you join, unticked, and its button says what it does",
    (outcome, label, hint) => {
      const onConfirm = vi.fn();
      render(
        <RiskAcknowledgmentDialog
          open
          onOpenChange={() => {}}
          gameTitle="Friday pickup"
          outcome={outcome}
          onConfirm={onConfirm}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: /before you join/i });
      const agree = screen.getByRole("button", { name: label });
      expect(screen.queryByRole("button", { name: /^agree & join$/i })).toBeNull();
      expect(dialog.textContent).toContain(RISK_ACKNOWLEDGMENT.text);
      expect(dialog.textContent).toContain(RISK_ACKNOWLEDGMENT.disclaimer);
      expect(box().getAttribute("aria-checked")).toBe("false");
      fireEvent.click(agree);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toBe(hint);
      fireEvent.click(box());
      fireEvent.click(agree);
      expect(onConfirm).toHaveBeenCalledTimes(1);
    },
  );

  it("shows a line it is given under the acknowledgment and above the buttons, and changes nothing else", () => {
    render(
      <RiskAcknowledgmentDialog
        open
        onOpenChange={() => {}}
        gameTitle="Friday pickup"
        outcome="request"
        onConfirm={() => {}}
      >
        <p role="note">The host will see your name on this request.</p>
      </RiskAcknowledgmentDialog>,
    );
    const dialog = screen.getByRole("dialog", { name: /before you join/i });
    const note = screen.getByRole("note");
    expect(dialog.contains(note)).toBe(true);
    expect(following(box(), note)).toBe(true);
    expect(following(note, screen.getByRole("button", { name: "Agree & request spot" }))).toBe(
      true,
    );
    expect(box().getAttribute("aria-checked")).toBe("false");
  });

  it("given nothing, or a condition that does not hold, shows nothing extra", () => {
    render(
      <RiskAcknowledgmentDialog
        open
        onOpenChange={() => {}}
        gameTitle="Friday pickup"
        outcome="request"
        onConfirm={() => {}}
      >
        {false}
      </RiskAcknowledgmentDialog>,
    );
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByRole("button", { name: "Agree & request spot" })).toBeTruthy();
  });
});
