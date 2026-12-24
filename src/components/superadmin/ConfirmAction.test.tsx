// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmAction } from "./ConfirmAction";

afterEach(cleanup);

const open = (over: Partial<Parameters<typeof ConfirmAction>[0]> = {}) =>
  render(
    <ConfirmAction
      open
      onOpenChange={() => {}}
      title="Delete account permanently"
      confirmWord="DELETE"
      confirmLabel="Confirm"
      onConfirm={() => {}}
      {...over}
    />,
  );

const confirmButton = () => screen.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
const boxes = () => screen.getAllByRole("textbox") as (HTMLInputElement | HTMLTextAreaElement)[];

describe("ConfirmAction", () => {
  it("typing the word alone does not enable the button, and the hint says a reason is needed", () => {
    open();
    const [reason, word] = boxes();
    fireEvent.change(word!, { target: { value: "DELETE" } });
    expect(confirmButton().disabled).toBe(true);
    expect(screen.getByTestId("confirm-hint").textContent).toMatch(/Enter a reason/);
    expect(screen.getByTestId("confirm-hint").textContent).not.toMatch(/Type DELETE/);
    expect(reason).toBeTruthy();
  });

  it("the reason label says it is required", () => {
    open();
    expect(screen.getByText(/Reason \(required, at least 3 characters/)).toBeTruthy();
  });

  it("a reason alone does not enable it and the hint asks for the word", () => {
    open();
    const [reason] = boxes();
    fireEvent.change(reason!, { target: { value: "spam account" } });
    expect(confirmButton().disabled).toBe(true);
    expect(screen.getByTestId("confirm-hint").textContent).toMatch(/Type DELETE to continue/);
  });

  it("with both, the button is enabled, the hint is gone and confirming passes the reason", () => {
    const onConfirm = vi.fn();
    open({ onConfirm });
    const [reason, word] = boxes();
    fireEvent.change(reason!, { target: { value: "  spam account " } });
    fireEvent.change(word!, { target: { value: "delete" } });
    expect(confirmButton().disabled).toBe(false);
    expect(screen.queryByTestId("confirm-hint")).toBeNull();
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith("spam account");
  });

  it("shows a notice as an alert, and none without one", () => {
    const { rerender } = open({ notice: "Sent to 10 of 20 accounts, then sending failed." });
    expect(screen.getByRole("alert").textContent).toBe(
      "Sent to 10 of 20 accounts, then sending failed.",
    );
    rerender(
      <ConfirmAction
        open
        onOpenChange={() => {}}
        title="Delete account permanently"
        confirmWord="DELETE"
        confirmLabel="Confirm"
        onConfirm={() => {}}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a new reset key clears the typed word but keeps the reason; the same key keeps both", () => {
    const props = {
      open: true,
      onOpenChange: () => {},
      title: "Send announcement",
      confirmWord: "SEND",
      confirmLabel: "Confirm",
      onConfirm: () => {},
    };
    const { rerender } = render(<ConfirmAction {...props} confirmWordResetKey={0} />);
    const [reason, word] = boxes();
    fireEvent.change(reason!, { target: { value: "Facility notice" } });
    fireEvent.change(word!, { target: { value: "SEND" } });
    rerender(<ConfirmAction {...props} confirmWordResetKey={0} />);
    expect(word!.value).toBe("SEND");
    expect(confirmButton().disabled).toBe(false);
    rerender(<ConfirmAction {...props} confirmWordResetKey={1} />);
    expect(word!.value).toBe("");
    expect(reason!.value).toBe("Facility notice");
    expect(confirmButton().disabled).toBe(true);
    expect(screen.getByTestId("confirm-hint").textContent).toBe("Type SEND to continue.");
  });

  describe("a reopened dialog starts empty, whatever closed it", () => {
    /** A caller that opens the dialog from a button and closes it when the action works, as the staff tabs do. */
    function Caller({ onConfirm }: { onConfirm: (reason: string) => void }) {
      const [isOpen, setIsOpen] = useState(false);
      return (
        <>
          <button onClick={() => setIsOpen(true)}>Open</button>
          <ConfirmAction
            open={isOpen}
            onOpenChange={setIsOpen}
            title="Send announcement"
            confirmWord="SEND"
            confirmLabel="Confirm"
            onConfirm={(reason) => {
              onConfirm(reason);
              setIsOpen(false);
            }}
          />
        </>
      );
    }

    const fillAndOpen = () => {
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      const [reason, word] = boxes();
      fireEvent.change(reason!, { target: { value: "Facility notice" } });
      fireEvent.change(word!, { target: { value: "SEND" } });
      expect(confirmButton().disabled).toBe(false);
    };
    const expectEmptyOnReopen = async () => {
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      const [reason, word] = boxes();
      expect(word!.value).toBe("");
      expect(reason!.value).toBe("");
      expect(confirmButton().disabled).toBe(true);
      expect(screen.getByTestId("confirm-hint").textContent).toBe(
        "Enter a reason to continue. Type SEND to continue.",
      );
    };

    it("after the action worked and the caller closed it", async () => {
      const onConfirm = vi.fn();
      render(<Caller onConfirm={onConfirm} />);
      fillAndOpen();
      fireEvent.click(confirmButton());
      expect(onConfirm).toHaveBeenCalledWith("Facility notice");
      await expectEmptyOnReopen();
    });

    it("after Cancel", async () => {
      const onConfirm = vi.fn();
      render(<Caller onConfirm={onConfirm} />);
      fillAndOpen();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await expectEmptyOnReopen();
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it("after Escape", async () => {
      render(<Caller onConfirm={() => {}} />);
      fillAndOpen();
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await expectEmptyOnReopen();
    });
  });

  it("a dialog that needs no word or reason shows no hint", () => {
    open({ confirmWord: undefined, requireReason: false });
    expect(confirmButton().disabled).toBe(false);
    expect(screen.queryByTestId("confirm-hint")).toBeNull();
  });
});
