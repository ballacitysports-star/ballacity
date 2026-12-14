import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Plus,
  Trash2,
  ToggleLeft,
  ToggleRight,
  Inbox,
  Settings as SettingsIcon,
  ShieldCheck,
  ExternalLink,
  UserCheck,
  BellRing,
} from "lucide-react";
import { UserAvatar } from "@/components/UserAvatar";
import { UnpaidPlayersPanel } from "@/components/payments/UnpaidPlayersPanel";
import { ErrorState } from "@/components/ui/error-state";
import { toast } from "sonner";
import { errorText, paymentSubmissionErrorMessage, userErrorMessage } from "@/lib/user-error";
import { useAuth } from "@/hooks/use-auth";
import { readUntilAnswered } from "@/lib/read-retry";
import { claimNewestRead, newReadOrder } from "@/lib/read-order";
import {
  PAYMENT_TYPES,
  paymentTypeMeta,
  type PaymentMethod,
  type PaymentSubmission,
  type PaymentType,
  type JoinRequest,
  listMyPaymentMethods,
  createPaymentMethod,
  updatePaymentMethod,
  deletePaymentMethod,
  listHostSubmissions,
  saveReviewerNote,
  getSignedProofUrl,
  listHostJoinRequests,
  reviewJoinRequest,
} from "@/lib/payments";
import { reviewPaymentAction } from "@/lib/payments.functions";
import { PAID_NOT_PLACED_MESSAGE } from "@/lib/payments-policy";
import {
  CANCELLED_CLAIM_REVIEW_MESSAGE,
  DECLINED_CLAIM_REVIEW_MESSAGE,
} from "@/lib/payment-states";
import { LegalNotice } from "@/components/LegalNotice";
import { GAMES } from "@/lib/sample-data";
import { formatGameWhen } from "@/lib/format";
import { fetchProfileNameBits } from "@/lib/managed-profile-names";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";

export const Route = createFileRoute("/payments")({
  head: () =>
    pageHead({
      path: "/payments",
      title: "Payments — BallaCity",
      description: "Manage payment methods, verify player payments, and review requests.",
      noindex: true,
    }),
  // URL-persisted state: top tab (methods/verify/requests) plus verify-panel
  // and requests-panel filters. Refresh or share preserves the exact view.
  validateSearch: zodValidator(
    z.object({
      tab: fallback(z.string(), "").default(""),
      verify: fallback(z.string(), "").default(""),
      requests: fallback(z.string(), "").default(""),
    }),
  ),
  component: PaymentsHub,
});

function PaymentsHub() {
  const { user, loading } = useAuth();
  const nav = useNavigate();
  const search = Route.useSearch();
  const tab: "methods" | "verify" | "requests" | "unpaid" =
    search.tab === "verify" || search.tab === "requests" || search.tab === "unpaid"
      ? search.tab
      : "methods";
  const setTab = (v: "methods" | "verify" | "requests" | "unpaid") =>
    nav({
      to: "/payments",
      search: (p: any) => ({ ...p, tab: v === "methods" ? "" : v }),
      replace: true,
    });

  useEffect(() => {
    if (!loading && !user) nav({ to: "/auth" });
  }, [loading, user, nav]);

  if (loading) return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  if (!user) return null;

  return (
    <div className="page-shell-narrow pt-6 pb-24">
      <div className="flex items-center gap-3 mb-5">
        <Link
          to="/profile"
          aria-label="Back to profile"
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div>
          <h1 className="page-title">Payments</h1>
          <p className="text-xs text-muted-foreground">
            Direct, peer-to-peer. No fees through BallaCity.
          </p>
        </div>
      </div>

      <div className="flex gap-1 mb-4 rounded-2xl bg-surface p-1 border border-border">
        <TabBtn
          active={tab === "methods"}
          onClick={() => setTab("methods")}
          icon={<SettingsIcon className="h-4 w-4" />}
        >
          Methods
        </TabBtn>
        <TabBtn
          active={tab === "verify"}
          onClick={() => setTab("verify")}
          icon={<Inbox className="h-4 w-4" />}
        >
          Verify
        </TabBtn>
        <TabBtn
          active={tab === "requests"}
          onClick={() => setTab("requests")}
          icon={<UserCheck className="h-4 w-4" />}
        >
          Requests
        </TabBtn>
        <TabBtn
          active={tab === "unpaid"}
          onClick={() => setTab("unpaid")}
          icon={<BellRing className="h-4 w-4" />}
        >
          Unpaid
        </TabBtn>
      </div>

      {tab === "methods" ? (
        <MethodsPanel />
      ) : tab === "verify" ? (
        <VerifyPanel />
      ) : tab === "unpaid" ? (
        <UnpaidPlayersPanel />
      ) : (
        <RequestsPanel />
      )}

      <div className="mt-6">
        <LegalNotice />
      </div>
    </div>
  );
}

function TabBtn({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition-colors ${
        active ? "bg-lime text-primary-foreground" : "text-muted-foreground"
      }`}
    >
      {icon} {children}
    </button>
  );
}

/**
 * What a host sees when saving a payment method fails (WP 4.0): createPaymentMethod's own sign-in sentence, the
 * no_payment_credentials trigger's refusals (it guards host_payment_methods too) worded for a method, else
 * userErrorMessage. Never the raw database text.
 */
const PAYMENT_METHOD_REFUSALS: readonly { when: RegExp; message: string }[] = [
  {
    when: /never enter card, bank, or password details/i,
    message:
      "Remove card, bank or password details. Add your payment app's handle or link instead.",
  },
  {
    when: /looks like a card or bank account number/i,
    message:
      "That looks like a card or bank account number. Use your payment app's handle or link instead.",
  },
];
const SIGN_IN_TO_ADD_METHODS = "Sign in to add payment methods.";

function paymentMethodErrorMessage(err: unknown): string {
  const text = errorText(err) ?? "";
  if (text === SIGN_IN_TO_ADD_METHODS) return text;
  return (
    PAYMENT_METHOD_REFUSALS.find((r) => r.when.test(text))?.message ??
    userErrorMessage(err, "Couldn't save this payment method. Please try again.")
  );
}

/** The host's payment methods could not be read yet; the panel keeps trying. The payment setup page's sentence. */
const METHODS_RETRYING_MESSAGE = "Couldn't load your payment methods yet. Trying again…";

// =============================================================
function MethodsPanel() {
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  // A failed read is not "No payment methods yet": a host who believed it could add a method they already have, as a
  // second copy. The first read is tried until it answers, and the empty state waits for an answer.
  const [methodsRead, setMethodsRead] = useState<"loading" | "retrying" | "read">("loading");
  const [adding, setAdding] = useState(false);
  // Stops the first read's tries. A refresh after an add, change or delete stops them when it answers, so a slower
  // try cannot put back the list from before.
  const stopFirstRead = useRef<() => void>(() => {});

  // `quiet`: the read after a failed change, whose own message already told the host something went wrong.
  const refresh = (quiet = false) =>
    listMyPaymentMethods()
      .then((m) => {
        stopFirstRead.current();
        setMethods(m);
        setMethodsRead("read");
      })
      .catch((e) => {
        if (!quiet) {
          toast.error(userErrorMessage(e, "Couldn't load your payment methods. Please try again."));
        }
      });
  useEffect(() => {
    const stop = readUntilAnswered(
      () => listMyPaymentMethods(),
      (m) => {
        setMethods(m);
        setMethodsRead("read");
      },
      () => setMethodsRead("retrying"),
    );
    stopFirstRead.current = stop;
    return stop;
  }, []);

  return (
    <div className="space-y-3">
      {methodsRead !== "read" ? (
        <p className="text-xs text-muted-foreground" role="status">
          {methodsRead === "retrying" ? METHODS_RETRYING_MESSAGE : "Loading your payment methods…"}
        </p>
      ) : (
        methods.length === 0 &&
        !adding && (
          <div className="rounded-3xl border border-dashed border-border bg-surface/40 p-6 text-center">
            <div className="font-display text-base font-bold">No payment methods yet</div>
            <p className="text-xs text-muted-foreground mt-1">
              Add Venmo, Cash App, Zelle, or others so players can pay you directly.
            </p>
          </div>
        )
      )}
      {methods.map((m) => (
        <MethodCard
          key={m.id}
          method={m}
          onUpdate={async (patch) => {
            try {
              await updatePaymentMethod(m.id, patch);
            } catch (e) {
              toast.error(paymentMethodErrorMessage(e));
              // Read the list again: a change that matched no row may be a method removed elsewhere, which should
              // leave the screen rather than fail on every tap.
              refresh(true);
              return;
            }
            refresh();
          }}
          onDelete={async () => {
            if (confirm("Delete this payment method?")) {
              try {
                await deletePaymentMethod(m.id);
              } catch (e) {
                toast.error(paymentMethodErrorMessage(e));
                // As above: a method already removed elsewhere leaves the screen once the list is read again.
                refresh(true);
                return;
              }
              refresh();
            }
          }}
        />
      ))}

      {adding ? (
        <AddMethodForm
          onCancel={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            refresh();
            toast.success("Payment method added");
          }}
        />
      ) : (
        <button
          onClick={() => setAdding(true)}
          className="w-full rounded-2xl border border-dashed border-lime/40 bg-lime/5 px-4 py-3 text-sm font-bold text-lime inline-flex items-center justify-center gap-2"
        >
          <Plus className="h-4 w-4" /> Add payment method
        </button>
      )}
    </div>
  );
}

function MethodCard({
  method,
  onUpdate,
  onDelete,
}: {
  method: PaymentMethod;
  onUpdate: (p: Partial<PaymentMethod>) => void;
  onDelete: () => void;
}) {
  const meta = paymentTypeMeta(method.payment_type);
  return (
    <div
      className={`rounded-2xl border bg-surface p-4 ${method.is_enabled ? "border-border" : "border-border/40 opacity-60"}`}
    >
      <div className="flex items-start gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-secondary text-lg">
          {meta.emoji}
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm">{method.label || meta.name}</div>
          {method.username && (
            <div className="text-xs text-muted-foreground truncate">{method.username}</div>
          )}
          {method.contact_info && (
            <div className="text-xs text-muted-foreground truncate">{method.contact_info}</div>
          )}
          {method.payment_url && (
            <a
              href={method.payment_url}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-flex items-center gap-1 text-xs text-lime"
            >
              <ExternalLink className="h-3 w-3" /> Payment link
            </a>
          )}
          {method.instructions && (
            <p className="mt-1 text-xs text-muted-foreground">{method.instructions}</p>
          )}
        </div>
        <div className="flex flex-col items-end gap-2">
          <button onClick={() => onUpdate({ is_enabled: !method.is_enabled })} className="text-xs">
            {method.is_enabled ? (
              <ToggleRight className="h-6 w-6 text-lime" />
            ) : (
              <ToggleLeft className="h-6 w-6 text-muted-foreground" />
            )}
          </button>
          <button onClick={onDelete} className="text-muted-foreground hover:text-coral">
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

function AddMethodForm({ onCancel, onSaved }: { onCancel: () => void; onSaved: () => void }) {
  const [type, setType] = useState<PaymentType>("venmo");
  const [label, setLabel] = useState("");
  const [username, setUsername] = useState("");
  const [url, setUrl] = useState("");
  const [contact, setContact] = useState("");
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const meta = paymentTypeMeta(type);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await createPaymentMethod({
        payment_type: type,
        label: label || null,
        username: username || null,
        payment_url: url || null,
        contact_info: contact || null,
        instructions: instructions || null,
      });
      onSaved();
    } catch (err: any) {
      toast.error(paymentMethodErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="rounded-2xl border border-lime/30 bg-surface p-4 space-y-3">
      <div className="grid grid-cols-4 gap-1.5">
        {PAYMENT_TYPES.map((t) => (
          <button
            type="button"
            key={t.id}
            onClick={() => setType(t.id)}
            className={`flex flex-col items-center gap-0.5 rounded-xl border px-1 py-2 text-[10px] font-semibold ${
              type === t.id
                ? "border-lime bg-lime/10 text-lime"
                : "border-border bg-background text-muted-foreground"
            }`}
          >
            <span className="text-lg">{t.emoji}</span>
            <span className="leading-tight text-center">{t.name}</span>
          </button>
        ))}
      </div>
      <Input
        value={label}
        onChange={setLabel}
        placeholder={`Label (optional, e.g. "Personal ${meta.name}")`}
      />
      {meta.fields.username !== undefined && (
        <Input
          value={username}
          onChange={setUsername}
          placeholder={meta.fields.username}
          required
        />
      )}
      {meta.fields.url !== undefined && (
        <Input value={url} onChange={setUrl} placeholder={meta.fields.url} type="url" />
      )}
      {meta.fields.contact !== undefined && (
        <Input value={contact} onChange={setContact} placeholder={meta.fields.contact} required />
      )}
      <textarea
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
        rows={2}
        placeholder="Optional instructions (e.g. include your player name in note)"
        className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none focus:border-lime resize-none"
      />
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 rounded-xl border border-border bg-background py-2 text-sm font-semibold"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="flex-1 rounded-xl bg-lime-gradient py-2 text-sm font-bold text-primary-foreground disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save method"}
        </button>
      </div>
    </form>
  );
}

function Input({
  value,
  onChange,
  placeholder,
  type = "text",
  required,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  type?: string;
  required?: boolean;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      required={required}
      className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none focus:border-lime"
    />
  );
}

// =============================================================
function VerifyPanel() {
  const search = Route.useSearch();
  const nav = useNavigate();
  const filter: "pending" | "verified" | "rejected" =
    search.verify === "verified" || search.verify === "rejected" ? search.verify : "pending";
  const setFilter = (v: "pending" | "verified" | "rejected") =>
    nav({
      to: "/payments",
      search: (p: any) => ({ ...p, verify: v === "pending" ? "" : v }),
      replace: true,
    });
  // The list and the filter it was read for: until a read for this filter answers, the panel says it is loading (or
  // offers Try again), never "No pending submissions." and never the previous filter's rows.
  const [subs, setSubs] = useState<{ filter: typeof filter; list: PaymentSubmission[] } | null>(
    null,
  );
  const [failedFor, setFailedFor] = useState<typeof filter | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const reads = useRef(newReadOrder());
  const refresh = () => {
    const forFilter = filter;
    const readNo = ++reads.current.sent;
    // A new read is loading until it answers, whatever an earlier read for this filter did.
    setFailedFor(null);
    listHostSubmissions(forFilter)
      .then((list) => {
        if (!claimNewestRead(reads.current, readNo)) return;
        setSubs({ filter: forFilter, list });
        setFailedFor((f) => (f === forFilter ? null : f));
      })
      .catch((e) => {
        // Only the latest read says the list failed; a failed refresh keeps the list on screen.
        if (readNo === reads.current.sent) setFailedFor(forFilter);
        toast.error(userErrorMessage(e, "Couldn't load payments. Please try again."));
      });
    listHostSubmissions("pending")
      .then((p) => setPendingCount(p.length))
      .catch(() => {});
  };
  useEffect(() => {
    refresh();
  }, [filter]);
  const shown = subs?.filter === filter ? subs.list : null;

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {(["pending", "verified", "rejected"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            className={`flex-1 rounded-full px-3 py-1.5 text-xs font-bold capitalize inline-flex items-center justify-center gap-1.5 ${
              filter === s
                ? "bg-lime text-primary-foreground"
                : "border border-border bg-surface text-muted-foreground"
            }`}
          >
            {s}
            {s === "pending" && pendingCount > 0 && (
              <span
                className={`rounded-full px-1.5 py-[1px] text-[10px] font-extrabold ${
                  filter === s
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-coral/15 text-coral"
                }`}
              >
                {pendingCount}
              </span>
            )}
          </button>
        ))}
      </div>
      {shown === null ? (
        failedFor === filter ? (
          <ErrorState
            className="rounded-2xl px-4 py-5"
            title="Couldn't load payments."
            description="It's usually temporary — try again in a moment."
            onRetry={() => refresh()}
          />
        ) : (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            Loading payments…
          </p>
        )
      ) : (
        shown.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-6 text-center text-sm text-muted-foreground">
            No {filter} submissions.
          </div>
        )
      )}
      {shown?.map((s) => (
        <SubmissionCard key={s.id} sub={s} onReviewed={refresh} />
      ))}
    </div>
  );
}

/** The sentences reviewPaymentAction words itself for a host; shown as they are. Same list as GamePaymentsPanel. */
const PAYMENT_REVIEW_SENTENCES: readonly string[] = [
  "Only this game's host can review its payments.",
  "This player isn't part of this game.",
  "Payment coordination isn't available for this account yet.",
  "Payment coordination isn't available for this player's account yet.",
  "No payment submission to update.",
  CANCELLED_CLAIM_REVIEW_MESSAGE,
  DECLINED_CLAIM_REVIEW_MESSAGE,
];

/** What a host sees when reviewing a payment fails: our own sentence, else the payment mapper's, never raw text. */
function paymentReviewErrorMessage(e: unknown): string {
  const text = errorText(e) ?? "";
  if (text.startsWith("Payment status changed since you loaded the page")) {
    return "This payment changed since you loaded the page. Refresh and try again.";
  }
  if (PAYMENT_REVIEW_SENTENCES.includes(text)) return text;
  return paymentSubmissionErrorMessage(e);
}

function SubmissionCard({ sub, onReviewed }: { sub: PaymentSubmission; onReviewed: () => void }) {
  const [proofUrl, setProofUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [player, setPlayer] = useState<{
    display_name: string | null;
    username: string | null;
    avatar_initials: string | null;
    avatar_url: string | null;
  } | null>(null);
  const game = GAMES.find((g) => g.id === sub.game_id);
  const meta = sub.payment_type ? paymentTypeMeta(sub.payment_type) : null;

  useEffect(() => {
    if (sub.screenshot_path) getSignedProofUrl(sub.screenshot_path).then(setProofUrl);
  }, [sub.screenshot_path]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { supabase } = await import("@/integrations/supabase/client");
      // A block or a suspension hides the payer's profile row; the host still has to
      // know whose payment they confirm, so the name is filled from managed_profile_names.
      const data = await fetchProfileNameBits(supabase, sub.player_id);
      if (!cancelled) setPlayer(data);
    })();
    return () => {
      cancelled = true;
    };
  }, [sub.player_id]);

  const review = async (status: "verified" | "rejected") => {
    setBusy(true);
    try {
      const trimmed = note.trim();
      // The checked path, as on the game page: the expected status, and a roster place for a verified payment.
      const res = await reviewPaymentAction({
        data: {
          gameId: sub.game_id,
          playerId: sub.player_id,
          next: status,
          expectedFrom: sub.status,
        },
      });
      const notPlaced = status === "verified" && res.placed === false;
      if (!res.changed) toast.info("Already up to date.");
      else if (notPlaced) toast.warning(PAID_NOT_PLACED_MESSAGE);
      else toast.success(status === "verified" ? "Payment approved" : "Payment rejected");
      // Keep the host's note on the claim the server reviewed: the player's payment card shows it.
      if (res.changed && trimmed) {
        await saveReviewerNote(res.submission.id, trimmed).catch(() =>
          toast.error("Couldn't save your note."),
        );
      }
      // Only a change is news to the player. A verified payment without a place: the server already told them, so
      // no "see you there"; "on the roster" only when the server placed them, and never "all set" when it could not
      // tell (null).
      if (res.changed && !notPlaced) {
        const { createNotification } = await import("@/lib/notifications");
        if (status === "verified") {
          void createNotification({
            user_id: sub.player_id,
            type: "payment_verified",
            title: `Payment verified for ${game?.title ?? "your game"}`,
            body:
              trimmed ||
              (res.placed === true
                ? "You're on the roster. See you there!"
                : "The host confirmed your payment. Check the game page for your spot on the roster."),
            link: `/games/${sub.game_id}`,
          }).catch(() => {});
        } else {
          void createNotification({
            user_id: sub.player_id,
            type: "payment_rejected",
            title: `Payment rejected for ${game?.title ?? "your game"}`,
            body: trimmed || "The host was not able to verify your payment.",
            link: `/games/${sub.game_id}/pay`,
          }).catch(() => {});
        }
      }
      setNote("");
      onReviewed();
    } catch (e: unknown) {
      toast.error(paymentReviewErrorMessage(e));
      // A refusal usually means the claim changed meanwhile: read the list again.
      onReviewed();
    } finally {
      setBusy(false);
    }
  };

  const playerLabel =
    player?.display_name ||
    (player?.username ? `@${player.username}` : `Player ${sub.player_id.slice(0, 8)}…`);
  const initials =
    player?.avatar_initials ||
    (player?.display_name ? player.display_name.slice(0, 2).toUpperCase() : "P");

  return (
    <div className="rounded-2xl border border-border bg-surface p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 mb-1">
            <UserAvatar
              name={player?.display_name ?? playerLabel}
              initials={initials}
              avatarUrl={player?.avatar_url}
              className="h-7 w-7 text-[10px] shrink-0"
            />
            <div className="min-w-0">
              <div className="text-sm font-semibold truncate">{playerLabel}</div>
              <div className="text-[10px] text-muted-foreground">
                {new Date(sub.submitted_at).toLocaleString()}
              </div>
            </div>
          </div>
          <div className="text-xs font-semibold truncate">{game?.title ?? sub.game_id}</div>
          {game && (
            <div className="text-[11px] text-muted-foreground">
              {formatGameWhen(game)} · {game.location}
            </div>
          )}
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            {meta && (
              <div>
                <span className="text-muted-foreground">Method</span>
                <div className="font-medium">
                  {meta.emoji} {meta.name}
                </div>
              </div>
            )}
            {sub.paid_amount != null && (
              <div>
                <span className="text-muted-foreground">Amount</span>
                <div className="font-medium">${Number(sub.paid_amount).toFixed(2)}</div>
              </div>
            )}
            {sub.paid_at && (
              <div>
                <span className="text-muted-foreground">Paid at</span>
                <div className="font-medium">{new Date(sub.paid_at).toLocaleString()}</div>
              </div>
            )}
            {sub.transaction_reference && (
              <div className="col-span-2 min-w-0">
                <span className="text-muted-foreground">Reference</span>
                <div className="font-medium truncate">{sub.transaction_reference}</div>
              </div>
            )}
          </div>
          {sub.notes && (
            <div className="mt-2 rounded-lg bg-background p-2 text-xs">
              <div className="text-[10px] uppercase font-bold text-muted-foreground mb-0.5">
                Player note
              </div>
              {sub.notes}
            </div>
          )}
        </div>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
            sub.status === "verified"
              ? "bg-lime/15 text-lime"
              : sub.status === "rejected"
                ? "bg-coral/15 text-coral"
                : "bg-secondary text-muted-foreground"
          }`}
        >
          {sub.status}
        </span>
      </div>
      {proofUrl && (
        <a href={proofUrl} target="_blank" rel="noreferrer">
          <img
            src={proofUrl}
            alt="Payment proof"
            className="w-full max-h-72 object-contain rounded-xl border border-border bg-background"
          />
        </a>
      )}
      {sub.status !== "pending" && sub.reviewer_notes && (
        <div className="rounded-lg border border-border bg-background p-2 text-xs">
          <div className="text-[10px] uppercase font-bold text-muted-foreground mb-0.5">
            Your note
          </div>
          {sub.reviewer_notes}
        </div>
      )}
      {sub.status === "pending" && (
        <div className="space-y-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional note to the player (e.g. why rejected, or a thanks)"
            rows={2}
            maxLength={1000}
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs outline-none focus:border-lime resize-none"
          />
          <div className="flex gap-2">
            <button
              onClick={() => review("rejected")}
              disabled={busy}
              className="flex-1 rounded-xl border border-coral/40 bg-coral/10 py-2 text-sm font-bold text-coral disabled:opacity-50"
            >
              Reject
            </button>
            <button
              onClick={() => review("verified")}
              disabled={busy}
              className="flex-1 rounded-xl bg-lime-gradient py-2 text-sm font-bold text-primary-foreground inline-flex items-center justify-center gap-1 disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" /> Approve
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// =============================================================
function RequestsPanel() {
  const search = Route.useSearch();
  const nav = useNavigate();
  const filter: "pending" | "approved" | "rejected" =
    search.requests === "approved" || search.requests === "rejected" ? search.requests : "pending";
  const setFilter = (v: "pending" | "approved" | "rejected") =>
    nav({
      to: "/payments",
      search: (p: any) => ({ ...p, requests: v === "pending" ? "" : v }),
      replace: true,
    });
  // As in VerifyPanel: no "No pending requests." and no other filter's rows until a read for this filter answers.
  const [reqs, setReqs] = useState<{ filter: typeof filter; list: JoinRequest[] } | null>(null);
  const [failedFor, setFailedFor] = useState<typeof filter | null>(null);
  const reads = useRef(newReadOrder());
  const refresh = () => {
    const forFilter = filter;
    const readNo = ++reads.current.sent;
    setFailedFor(null);
    return listHostJoinRequests(forFilter)
      .then((list) => {
        if (!claimNewestRead(reads.current, readNo)) return;
        setReqs({ filter: forFilter, list });
        setFailedFor((f) => (f === forFilter ? null : f));
      })
      .catch((e) => {
        if (readNo === reads.current.sent) setFailedFor(forFilter);
        toast.error(userErrorMessage(e, "Couldn't load join requests. Please try again."));
      });
  };
  useEffect(() => {
    refresh();
  }, [filter]);
  const shown = reqs?.filter === filter ? reqs.list : null;

  const review = async (id: string, status: "approved" | "rejected") => {
    try {
      await reviewJoinRequest(id, status);
      toast.success(status === "approved" ? "Player approved" : "Request rejected");
      refresh();
    } catch (e: any) {
      toast.error(userErrorMessage(e, "Couldn't update this request. Please try again."));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {(["pending", "approved", "rejected"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            className={`flex-1 rounded-full px-3 py-1.5 text-xs font-bold capitalize ${
              filter === s
                ? "bg-lime text-primary-foreground"
                : "border border-border bg-surface text-muted-foreground"
            }`}
          >
            {s}
          </button>
        ))}
      </div>
      {shown === null ? (
        failedFor === filter ? (
          <ErrorState
            className="rounded-2xl px-4 py-5"
            title="Couldn't load join requests."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void refresh()}
          />
        ) : (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            Loading requests…
          </p>
        )
      ) : (
        shown.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-6 text-center text-sm text-muted-foreground">
            No {filter} requests.
          </div>
        )
      )}
      {shown?.map((r) => {
        const game = GAMES.find((g) => g.id === r.game_id);
        return (
          <div key={r.id} className="rounded-2xl border border-border bg-surface p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-sm truncate">{game?.title ?? r.game_id}</div>
                {game && (
                  <div className="text-[11px] text-muted-foreground">
                    {formatGameWhen(game)} · {game.location}
                  </div>
                )}
                <div className="text-[11px] text-muted-foreground mt-1">
                  Player ID: {r.player_id.slice(0, 8)}… · {new Date(r.created_at).toLocaleString()}
                </div>
                {r.message && <p className="text-xs mt-2 italic">"{r.message}"</p>}
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                  r.status === "approved"
                    ? "bg-lime/15 text-lime"
                    : r.status === "rejected"
                      ? "bg-coral/15 text-coral"
                      : "bg-secondary text-muted-foreground"
                }`}
              >
                {r.status}
              </span>
            </div>
            {r.status === "pending" && (
              <div className="flex gap-2">
                <button
                  onClick={() => review(r.id, "rejected")}
                  className="flex-1 rounded-xl border border-coral/40 bg-coral/10 py-2 text-sm font-bold text-coral"
                >
                  Reject
                </button>
                <button
                  onClick={() => review(r.id, "approved")}
                  className="flex-1 rounded-xl bg-lime-gradient py-2 text-sm font-bold text-primary-foreground inline-flex items-center justify-center gap-1"
                >
                  <ShieldCheck className="h-4 w-4" /> Approve
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
