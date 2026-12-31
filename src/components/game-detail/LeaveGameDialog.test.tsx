// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LeaveGameDialog } from "./LeaveGameDialog";
import { endDialogExit, holdDialogExitAnimation } from "@/components/ui/hold-dialog-exit.testutil";

type Props = Parameters<typeof LeaveGameDialog>[0];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ask(props: Partial<Props> = {}) {
  const onLeave = vi.fn();
  const onClose = vi.fn();
  const dialog = (over: Partial<Props> = {}) => (
    <LeaveGameDialog
      open
      onClose={onClose}
      onLeave={onLeave}
      spot="in"
      approved={false}
      late={false}
      cutoffMin={120}
      busy={false}
      onCloseAutoFocus={() => {}}
      {...props}
      {...over}
    />
  );
  const { rerender } = render(dialog());
  return { onLeave, onClose, now: (over: Partial<Props>) => rerender(dialog(over)) };
}
const text = () => screen.getByRole("alertdialog", { hidden: true }).textContent!;
const button = (name: string) => screen.getByRole("button", { name, hidden: true });

describe("LeaveGameDialog", () => {
  it("says what leaving gives up, and leaves on a yes", () => {
    const { onLeave, onClose } = ask();
    expect(screen.getByRole("alertdialog", { name: "Leave this game?" })).toBeTruthy();
    expect(text()).toContain("Your spot will open up for someone else.");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(button("Leave game"));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the safe answer leaves nothing", () => {
    const { onLeave, onClose } = ask({ spot: "approved_off_roster" });
    expect(text()).toContain("Leaving gives up the host's approval.");
    fireEvent.click(button("Go back"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it("warns when leaving now is recorded", () => {
    ask({ late: true });
    expect(screen.getByRole("alert").textContent).toMatch(/^It's less than 2 hours before start/);
    expect(button("Leave anyway")).toBeTruthy();
  });

  it("does nothing while a join or a leave is on its way", () => {
    const { onLeave } = ask({ busy: true });
    fireEvent.click(button("Leave game"));
    expect(onLeave).not.toHaveBeenCalled();
  });

  // The page drops the player's place in the same moment.
  it("keeps its words while it closes, and leaves once", () => {
    holdDialogExitAnimation();
    const { onLeave, now } = ask({ spot: "paid_off_roster", approved: true, late: true });
    const said = text();
    now({ open: false, spot: null, approved: false, late: false });
    expect(text()).toBe(said);
    fireEvent.click(button("Leave anyway"));
    expect(onLeave).not.toHaveBeenCalled();
    endDialogExit();
    expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull();
    now({ open: true, spot: "in", late: false });
    expect(text()).toContain("Your spot will open up for someone else.");
  });
});
