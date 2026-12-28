import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { requestPushPermission } from "@/lib/notifications";
import { MEMBER_PUSH_COPY, PUSH_UNREACHABLE_NOTE_MS } from "@/lib/push-prompt";

/** The Alerts tab's wording for this names its own "Turn on" button, which this page does not have. */
const STILL_OFF = "Push notifications are still off on this device. Tap the button to try again.";

/**
 * Operations: turns push on for this device from the push delivery test, through the app's one enable path.
 * Unlike the member prompt in Notifications it ignores that prompt's dismissal, so an operator who once
 * dismissed it can still opt this device in.
 */
export function PushOptInButton({ onDone }: { onDone?: (subscribed: boolean) => void }) {
  const [busy, setBusy] = useState(false);

  const enable = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const { permission, subscribed, unreachable } = await requestPushPermission();
      if (subscribed) toast.success(MEMBER_PUSH_COPY.enabled);
      else if (permission === "denied") toast.error(MEMBER_PUSH_COPY.blockedToast);
      else if (permission === "unsupported")
        toast.error("This browser doesn't support push notifications.");
      // Nothing failed: the browser's question went unanswered, or could not be put up this time.
      else if (permission === "default") toast(STILL_OFF);
      // "Try again" would fail the same way each time: name the likely causes, as the Alerts tab does, and for
      // as long.
      else if (unreachable) {
        toast.error(MEMBER_PUSH_COPY.unreachable, { duration: PUSH_UNREACHABLE_NOTE_MS });
      } else toast.error(MEMBER_PUSH_COPY.failed);
      onDone?.(subscribed);
    } catch {
      toast.error(MEMBER_PUSH_COPY.failed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button size="sm" variant="outline" onClick={enable} disabled={busy}>
      {busy ? "Turning on…" : "Turn on push on this device"}
    </Button>
  );
}
