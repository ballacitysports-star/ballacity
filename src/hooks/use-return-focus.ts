import { useCallback, useEffect, useRef, type RefObject } from "react";

/**
 * Where the focus goes when one of a page's dialogs closes: back to the button that opened it, or to `fallback` when
 * that button is gone or off ("Join Game" once the player is in, "Leave game" once they have left). Radix only returns
 * it to a dialog's own trigger, and a dialog opened from code has none: the focus was dropped, and a screen reader
 * started again at the top of the page.
 *
 * Pass the result to the dialog's onCloseAutoFocus.
 */
export function useReturnFocus(fallback: RefObject<HTMLElement | null>): (event: Event) => void {
  // The last button or link pressed on the page itself. What has the focus as a dialog opens is not enough: Safari
  // does not focus a button that is tapped.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const pressed =
        e.target instanceof Element ? e.target.closest<HTMLElement>("button, a") : null;
      if (!pressed || pressed.closest('[role="dialog"], [role="alertdialog"]')) return;
      opener.current = pressed;
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  return useCallback(
    (event: Event) => {
      event.preventDefault();
      const from = opener.current;
      const target = from?.isConnected && !from.matches(":disabled") ? from : fallback.current;
      target?.focus({ preventScroll: true });
    },
    [fallback],
  );
}
