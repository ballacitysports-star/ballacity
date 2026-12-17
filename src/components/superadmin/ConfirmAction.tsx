import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type ConfirmActionProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** When set, the user must type this word to enable the confirm button. */
  confirmWord?: string;
  requireReason?: boolean;
  confirmLabel?: string;
  pending?: boolean;
  onConfirm: (reason: string) => void;
  /** Shown in the dialog as an alert, e.g. what an attempt that failed partway already did. */
  notice?: string | null;
  /** Each change clears the typed confirm word (the reason stays), so the next confirm needs it typed again. */
  confirmWordResetKey?: number;
};

export function ConfirmAction({
  open,
  onOpenChange,
  title,
  description,
  confirmWord,
  requireReason = true,
  confirmLabel = "Confirm",
  pending,
  onConfirm,
  notice,
  confirmWordResetKey,
}: ConfirmActionProps) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [seenResetKey, setSeenResetKey] = useState(confirmWordResetKey);
  if (confirmWordResetKey !== seenResetKey) {
    setSeenResetKey(confirmWordResetKey);
    setTyped("");
  }
  // Closed by anything (Cancel, Escape, or the caller after the action worked): the next opening starts empty, so the
  // next action needs its word and reason typed again.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setReason("");
      setTyped("");
    }
  }

  const ready =
    (!confirmWord || typed.trim().toUpperCase() === confirmWord.toUpperCase()) &&
    (!requireReason || reason.trim().length >= 3);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {notice ? (
          <p className="text-xs text-destructive" role="alert">
            {notice}
          </p>
        ) : null}
        <div className="space-y-3">
          {requireReason ? (
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground">
                Reason (required, at least 3 characters; recorded in audit log)
              </label>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why are you doing this?"
                rows={3}
              />
            </div>
          ) : null}
          {confirmWord ? (
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground">
                Type <span className="font-mono font-semibold">{confirmWord}</span> to confirm
              </label>
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} />
            </div>
          ) : null}
        </div>
        {!ready && !pending ? (
          <p className="text-xs text-muted-foreground" role="status" data-testid="confirm-hint">
            {requireReason && reason.trim().length < 3 ? "Enter a reason to continue. " : ""}
            {confirmWord && typed.trim().toUpperCase() !== confirmWord.toUpperCase()
              ? `Type ${confirmWord} to continue.`
              : ""}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!ready || pending} onClick={() => onConfirm(reason.trim())}>
            {pending ? "Working…" : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
