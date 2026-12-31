// @vitest-environment jsdom
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useReturnFocus } from "./use-return-focus";

afterEach(cleanup);

/** The game page in small: a bar button that opens a dialog, and leaves the page or is off once it has done its job. */
function Page({ after }: { after: "stays" | "gone" | "off" }) {
  const fallback = useRef<HTMLElement>(null);
  const returnFocus = useReturnFocus(fallback);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <div>
      <section ref={fallback} tabIndex={-1} data-testid="block">
        when and where
      </section>
      {!(done && after === "gone") && (
        <button type="button" disabled={done && after === "off"} onClick={() => setOpen(true)}>
          Join Game
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} onCloseAutoFocus={returnFocus}>
          <DialogTitle>Join this game?</DialogTitle>
          <button
            type="button"
            onClick={() => {
              setDone(true);
              setOpen(false);
            }}
          >
            Agree
          </button>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const join = () => screen.getByRole("button", { name: "Join Game" });

describe("useReturnFocus", () => {
  // fireEvent.click does not move the focus, and neither does a tap in Safari.
  it("returns to the button that opened the dialog, though the tap never focused it", async () => {
    render(<Page after="stays" />);
    fireEvent.click(join());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(join());
  });

  it("a tap inside the dialog is not what opened it", async () => {
    render(<Page after="stays" />);
    fireEvent.click(join());
    fireEvent.click(screen.getByRole("button", { name: "Agree" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(join());
  });

  it.each(["gone", "off"] as const)(
    "goes to the block when that button is %s, never to the top of the page",
    async (after) => {
      render(<Page after={after} />);
      const scroll = vi.fn();
      const focus = HTMLElement.prototype.focus;
      vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, o) {
        scroll(this.dataset.testid, o?.preventScroll);
        focus.call(this, o);
      });
      fireEvent.click(join());
      fireEvent.click(screen.getByRole("button", { name: "Agree" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(document.activeElement).toBe(screen.getByTestId("block"));
      // The block can be off the screen; the player's place on the page is theirs.
      expect(scroll).toHaveBeenLastCalledWith("block", true);
      vi.restoreAllMocks();
    },
  );

  it("serves the leave question too", async () => {
    function Leave() {
      const fallback = useRef<HTMLElement>(null);
      const returnFocus = useReturnFocus(fallback);
      const [open, setOpen] = useState(false);
      return (
        <section ref={fallback} tabIndex={-1}>
          <button type="button" onClick={() => setOpen(true)}>
            Leave game
          </button>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogContent onCloseAutoFocus={returnFocus}>
              <AlertDialogTitle>Leave this game?</AlertDialogTitle>
              <AlertDialogDescription>Your spot opens up.</AlertDialogDescription>
              <AlertDialogCancel>Keep my spot</AlertDialogCancel>
              <AlertDialogAction>Leave</AlertDialogAction>
            </AlertDialogContent>
          </AlertDialog>
        </section>
      );
    }
    render(<Leave />);
    fireEvent.click(screen.getByRole("button", { name: "Leave game" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep my spot" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Leave game" }));
  });

  it("listens only while the page is there", () => {
    const off = vi.spyOn(document, "removeEventListener");
    const { unmount } = render(<Page after="stays" />);
    unmount();
    expect(off).toHaveBeenCalledWith("click", expect.any(Function), true);
    off.mockRestore();
  });
});
