import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { RouteFallback, FALLBACK_ACTION_CLASS } from "@/components/layout/RouteFallback";
import { pageHead } from "@/lib/seo";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { GAMES, type Game } from "@/lib/sample-data";
import { updateHostedGame, useHostedGames } from "@/lib/hosted-games-store";
import { useHostedGameLookup } from "@/hooks/use-hosted-game-lookup";
import { readUntilAnswered } from "@/lib/read-retry";
import { datetimeLocalValue, instantToSave } from "@/lib/datetime-local-value";
import { useAuth } from "@/hooks/use-auth";
import {
  type PaymentMethod,
  type HostPayPalAccount,
  type GamePaymentSettings,
  paymentTypeMeta,
  listMyPaymentMethods,
  getMyGamePaymentSettings,
  saveGamePaymentSettingsIfUnchanged,
  getMyPayPalAccount,
  saveMyPayPalAccount,
  disconnectMyPayPalAccount,
} from "@/lib/payments";
import { LegalNotice } from "@/components/LegalNotice";
import { RefundPolicyFields } from "@/components/RefundPolicyFields";
import { DEFAULT_REFUND_RULE, normalizeRefundPolicy, type RefundPolicy } from "@/lib/refund-policy";
import { errorText, userErrorMessage } from "@/lib/user-error";

/** The sentences the payments helpers throw themselves (sign-in and form checks); shown as they are. */
const OWN_PAYMENT_SENTENCES: ReadonlySet<string> = new Set([
  "Sign in to configure payments.",
  "BallaCity does not process game payments yet — hosts collect directly.",
  "Sign in to connect PayPal.",
  "Enter your PayPal Merchant ID (13 letters/numbers, from your PayPal business settings).",
]);

/** Our own sentence when a payments helper threw one, else userErrorMessage's words; never the raw database text. */
function setupErrorMessage(e: unknown, fallback: string): string {
  const text = errorText(e);
  return text && OWN_PAYMENT_SENTENCES.has(text) ? text : userErrorMessage(e, fallback);
}

export const Route = createFileRoute("/games/$gameId/payment-setup")({
  head: () =>
    pageHead({
      title: "Payment setup — BallaCity",
      description: "Set the entry fee, accepted payment methods, and refund policy for your game.",
      noindex: true,
    }),
  // Real games live in the hosted-games store / database, not the sample list.
  loader: ({ params }) => ({
    gameId: params.gameId,
    game: GAMES.find((g) => g.id === params.gameId) ?? null,
  }),
  errorComponent: ({ error, reset }) => (
    <RouteFallback
      title="Couldn't open payment setup"
      message="We couldn't open payment setup. Please try again."
      error={error}
      onRetry={reset}
      action={
        <Link to="/feed" className={FALLBACK_ACTION_CLASS}>
          Back to feed
        </Link>
      }
    />
  ),
  component: SetupPage,
});

/** The game could not be loaded yet; the page keeps trying (useHostedGameLookup). The game page's sentence. */
const GAME_LOOKUP_RETRYING_MESSAGE = "Couldn't load this game yet. Trying again…";
/** The host's payment settings could not be read yet; the page keeps trying. */
const SETTINGS_RETRYING_MESSAGE = "Couldn't load this game's payment settings yet. Trying again…";
/** The host's payment methods could not be read yet; that part of the page keeps trying. */
const METHODS_RETRYING_MESSAGE = "Couldn't load your payment methods yet. Trying again…";
/** The host's PayPal connection could not be read yet; that part of the page keeps trying. */
const PAYPAL_RETRYING_MESSAGE = "Couldn't load your PayPal connection yet. Trying again…";
/** Save failed, or wrote nothing and was answered after the page moved to another game or left payment setup. */
const SAVE_FAILED_MESSAGE = "Couldn't save your payment settings. Please try again.";
/** The settings were written, but the game's listed price was not set to the fee. The game editor's sentence. */
const PRICE_FAILED_MESSAGE =
  "Saved the payment settings, but couldn't update the game's price. Please try again.";
/** Save wrote nothing: the settings were saved somewhere else since this page read them. It reads them again. */
const SETTINGS_CHANGED_MESSAGE =
  "This game's payment settings were just saved somewhere else, so yours weren't saved. The form now shows them: check them and save again.";

/** Where one of the page's reads stands: not answered yet, failed and being tried again, or answered. */
type PartRead = "loading" | "retrying" | "read";

function GameNotFound() {
  return (
    <RouteFallback
      title="Game not found"
      message="It may have wrapped up or been cancelled."
      action={
        <Link to="/feed" className={FALLBACK_ACTION_CLASS}>
          Back to feed
        </Link>
      }
    />
  );
}

// Setup forms on screen now, for any game. A Save answered after its own form went away asks this: another form may
// have taken its place (the page looked up the next game and opened a new form for it).
let setupFormsOnScreen = 0;

function SetupPage() {
  const { gameId, game: loaderGame } = Route.useLoaderData();
  const hostedGames = useHostedGames();
  const held = hostedGames.find((g) => g.id === gameId) ?? loaderGame ?? null;
  // A failed lookup is tried again, never taken as "Game not found": the host's own live game read as wrapped up or
  // cancelled after one dropped connection.
  const { remoteGame, lookupComplete, retrying } = useHostedGameLookup(gameId, !!held);
  const game: Game | null = held ?? remoteGame;

  if (!game) {
    return lookupComplete ? (
      <GameNotFound />
    ) : (
      <div className="p-6 text-sm text-muted-foreground" role="status">
        {retrying ? GAME_LOOKUP_RETRYING_MESSAGE : "Loading…"}
      </div>
    );
  }
  return <SetupForm game={game} />;
}

function SetupForm({ game }: { game: Game }) {
  const { user, loading } = useAuth();
  const nav = useNavigate();
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [fee, setFee] = useState<string>(String(game.price || 0));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deadline, setDeadline] = useState("");
  // The deadline as the settings hold it: Save sends it back as it is while the field still shows it.
  const [storedDeadline, setStoredDeadline] = useState<string | null>(null);
  const [refundRule, setRefundRule] = useState<RefundPolicy>({
    rule: DEFAULT_REFUND_RULE,
    latePct: 0,
  });
  const [refundPolicy, setRefundPolicy] = useState("");
  const [instructions, setInstructions] = useState("");
  // A game with no settings row requires approval (the server's default, and the game editor's), so the switch starts on.
  const [requiresApproval, setRequiresApproval] = useState(true);
  // Deadline, refund rules and instructions have sensible defaults, so they
  // start folded away unless this game already changed them.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [paypal, setPaypal] = useState<HostPayPalAccount | null>(null);
  const [paypalMerchantId, setPaypalMerchantId] = useState("");
  const [paypalEmail, setPaypalEmail] = useState("");
  const [paypalSaving, setPaypalSaving] = useState(false);
  // The form shows only once this game's settings are read. Save sends every setting, so a form left on its defaults
  // after a failed read would overwrite the saved ones, approval included. A failed read is tried again until it
  // answers (src/lib/read-retry.ts).
  const [loaded, setLoaded] = useState(false);
  const [loadRetrying, setLoadRetrying] = useState(false);
  // The row the form was set from, as read (null: the game has no settings row). Save writes only over that row
  // (saveGamePaymentSettingsIfUnchanged). When it finds the settings saved somewhere else since, it writes nothing and
  // the settings are read again: settingsReadNo counts those reads.
  const [readFrom, setReadFrom] = useState<GamePaymentSettings | null>(null);
  const [settingsReadNo, setSettingsReadNo] = useState(0);
  // A second Save before the first is answered would send the same row read; the first one's answer decides.
  const submitting = useRef(false);
  // The game the page shows now. A Save answered after a switch to another game must not touch that game's form.
  const shownGameId = useRef(game.id);
  shownGameId.current = game.id;
  // Whether the form is still on screen. A Save goes on after the host leaves payment setup (Back, a tab, or a game the
  // page has to look up), and its answer must not then move them or speak of a form they no longer see.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    setupFormsOnScreen += 1;
    return () => {
      mounted.current = false;
      setupFormsOnScreen -= 1;
    };
  }, []);
  // The host's payment methods and PayPal connection are read on their own: the page opens without the part whose read
  // has not answered, which says it is loading (or trying again) and keeps trying. Neither writes anything until read:
  // Save sends the accepted methods from the settings, and PayPal offers no connect or disconnect until it is read.
  const [methodsRead, setMethodsRead] = useState<PartRead>("loading");
  const [paypalRead, setPaypalRead] = useState<PartRead>("loading");

  useEffect(() => {
    if (!loading && !user) nav({ to: "/auth" });
  }, [loading, user, nav]);

  // Read once per host and game. The auth store hands out a new user object for the same host (a late session answer,
  // a profile update), and that must not drop the form back to "Loading…" or reset the host's edits. The settings are
  // read again after a Save that found them saved somewhere else (settingsReadNo); the methods and PayPal are not.
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    setLoaded(false);
    setLoadRetrying(false);
    return readUntilAnswered(
      (signal) => getMyGamePaymentSettings(game.id, signal),
      (s) => {
        setReadFrom(s);
        // No settings row: the form starts on the defaults, approval on.
        setRequiresApproval(s ? !!s.requires_approval : true);
        if (s) {
          setFee(String(s.entry_fee));
          setSelected(new Set(s.accepted_method_ids));
          setDeadline(datetimeLocalValue(s.payment_deadline));
          setStoredDeadline(s.payment_deadline);
          setRefundRule(normalizeRefundPolicy(s.refund_rule, s.late_refund_pct));
          setRefundPolicy(s.refund_policy ?? "");
          setInstructions(s.payment_instructions ?? "");
          const policy = normalizeRefundPolicy(s.refund_rule, s.late_refund_pct);
          if (
            s.payment_deadline ||
            s.refund_policy ||
            s.payment_instructions ||
            policy.rule !== DEFAULT_REFUND_RULE ||
            policy.latePct !== 0
          ) {
            setAdvancedOpen(true);
          }
        } else {
          // Every field, not only approval: after a switch to another game, the form still holds the last one's.
          setFee(String(game.price || 0));
          setSelected(new Set());
          setDeadline("");
          setStoredDeadline(null);
          setRefundRule({ rule: DEFAULT_REFUND_RULE, latePct: 0 });
          setRefundPolicy("");
          setInstructions("");
          setAdvancedOpen(false);
        }
        setLoaded(true);
      },
      () => setLoadRetrying(true),
    );
  }, [userId, game.id, settingsReadNo]);

  useEffect(() => {
    if (!userId) return;
    setMethodsRead("loading");
    setPaypalRead("loading");
    const stops = [
      readUntilAnswered(
        (signal) => listMyPaymentMethods(signal),
        (m) => {
          setMethods(m.filter((x) => x.is_enabled));
          setMethodsRead("read");
        },
        () => setMethodsRead("retrying"),
      ),
      readUntilAnswered(
        (signal) => getMyPayPalAccount(signal),
        (pp) => {
          setPaypal(pp);
          setPaypalMerchantId(pp?.merchant_id ?? "");
          setPaypalEmail(pp?.email ?? "");
          setPaypalRead("read");
        },
        () => setPaypalRead("retrying"),
      ),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [userId, game.id]);

  if (loading) return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  if (!user) return null;
  if (!loaded) {
    return (
      <div className="p-6 text-sm text-muted-foreground" role="status">
        {loadRetrying ? SETTINGS_RETRYING_MESSAGE : "Loading…"}
      </div>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setSaving(true);
    // The game's listed price is the entry fee: the same number goes to the settings and, once they are written, to
    // the game (as the game editor does).
    const entryFee = Number(fee) || 0;
    // Whether this game's form has left the screen: payment setup is gone, or the page shows another game. The host can
    // leave during either write, so the answer asks this again after each one, not once.
    const left = () => !mounted.current || shownGameId.current !== game.id;
    try {
      const result = await saveGamePaymentSettingsIfUnchanged(
        {
          game_id: game.id,
          entry_fee: entryFee,
          accepted_method_ids: Array.from(selected),
          payment_deadline: instantToSave(deadline, storedDeadline),
          refund_rule: refundRule.rule,
          late_refund_pct: refundRule.rule === "none" ? 0 : refundRule.latePct,
          refund_policy: refundPolicy || null,
          payment_instructions: instructions || null,
          requires_approval: requiresApproval,
        },
        readFrom,
      );
      // The page moved to another game, or left payment setup, while this Save was out: the form on screen (if any), and
      // the row it was read from, are not this game's. Nothing of this answer goes into them, and it moves no one.
      // A form shown again on this same game is a new one that read the settings itself, so it counts as left too.
      const switched = left();
      if (result.kind === "changed") {
        if (switched) {
          toast.error(SAVE_FAILED_MESSAGE);
          return;
        }
        // Nothing was written over the newer settings. The form is set again from them, and the host saves again.
        toast.error(SETTINGS_CHANGED_MESSAGE);
        setSettingsReadNo((n) => n + 1);
        return;
      }
      // Set before the price write: when that fails, the next Save goes over the row just written, not the one before.
      if (!switched) setReadFrom(result.row);
      // The price goes to the game this Save was for, after a switch too: its settings now hold this fee. Kept apart
      // from the settings write's failure, which says nothing was saved.
      const priced = await updateHostedGame(game.id, { price: entryFee }).then(
        () => true,
        (err: unknown) => {
          toast.error(userErrorMessage(err, PRICE_FAILED_MESSAGE));
          return false;
        },
      );
      // The error said what failed; "Settings saved" after it would read as if all of it was. The host stays where they
      // are. On this form they can save again: the settings write then lands on the same values, and the price is sent
      // again. The error is shown after they left too, since otherwise the price would trail the fee with nothing said.
      if (!priced) return;
      // Asked again, not taken from the settings answer: the host may have left during the price write.
      if (left()) {
        // Payment setup is gone (often by the back arrow, to this game's page): they are told the save landed, and stay
        // where they went. With a setup form on screen (another game's, or a new one), "Settings saved" would read as
        // that form's, so nothing is said.
        if (!mounted.current && setupFormsOnScreen === 0) toast.success("Settings saved");
        return;
      }
      toast.success("Settings saved");
      nav({ to: "/games/$gameId", params: { gameId: game.id } });
    } catch (e) {
      toast.error(setupErrorMessage(e, SAVE_FAILED_MESSAGE));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="page-shell-narrow pt-6 pb-24 space-y-5">
      <div className="flex items-center gap-3">
        <Link
          to="/games/$gameId"
          params={{ gameId: game.id }}
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div>
          <h1 className="bar-title">Payment setup</h1>
          <div className="text-xs text-muted-foreground">{game.title}</div>
        </div>
      </div>

      <section className="rounded-2xl border border-border bg-surface p-4 space-y-3">
        <div>
          <div className="text-sm font-semibold">PayPal checkout (in-app)</div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Let players pay inside BallaCity — money goes straight to your PayPal account and
            they're marked paid automatically. Find your Merchant ID in PayPal → Account settings →
            Business information.
          </p>
        </div>
        {paypalRead !== "read" ? (
          <p className="text-xs text-muted-foreground" role="status">
            {paypalRead === "retrying"
              ? PAYPAL_RETRYING_MESSAGE
              : "Loading your PayPal connection…"}
          </p>
        ) : paypal ? (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-secondary/60 px-3 py-2">
            <div className="min-w-0">
              <div className="text-sm font-semibold flex items-center gap-1.5">
                <Check className="h-4 w-4 text-lime" /> Connected
              </div>
              <div className="text-xs text-muted-foreground truncate">
                Merchant {paypal.merchant_id}
                {paypal.email ? ` · ${paypal.email}` : ""}
              </div>
            </div>
            <button
              type="button"
              disabled={paypalSaving}
              onClick={async () => {
                setPaypalSaving(true);
                try {
                  await disconnectMyPayPalAccount();
                  setPaypal(null);
                  setPaypalMerchantId("");
                  setPaypalEmail("");
                  toast.success("PayPal disconnected");
                } catch (e) {
                  toast.error(
                    setupErrorMessage(e, "Couldn't disconnect PayPal. Please try again."),
                  );
                } finally {
                  setPaypalSaving(false);
                }
              }}
              className="text-xs font-semibold text-coral"
            >
              Disconnect
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <input
              value={paypalMerchantId}
              onChange={(e) => setPaypalMerchantId(e.target.value)}
              placeholder="PayPal Merchant ID (e.g. ABC123DEF456G)"
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
              maxLength={64}
            />
            <input
              value={paypalEmail}
              onChange={(e) => setPaypalEmail(e.target.value)}
              placeholder="PayPal account email (optional)"
              type="email"
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
              maxLength={200}
            />
            <button
              type="button"
              disabled={paypalSaving || !paypalMerchantId.trim()}
              onClick={async () => {
                setPaypalSaving(true);
                try {
                  await saveMyPayPalAccount(paypalMerchantId, paypalEmail);
                  const saved = await getMyPayPalAccount();
                  setPaypal(saved);
                  toast.success("PayPal connected — players can now pay in-app");
                } catch (e) {
                  toast.error(
                    setupErrorMessage(
                      e,
                      "Couldn't connect PayPal. Check the Merchant ID and email and try again.",
                    ),
                  );
                } finally {
                  setPaypalSaving(false);
                }
              }}
              className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-50"
            >
              {paypalSaving ? "Connecting…" : "Connect PayPal"}
            </button>
          </div>
        )}
      </section>

      <section>
        <Label>Entry fee</Label>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
          <input
            type="number"
            min={0}
            step="0.01"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
            className="w-full rounded-xl border border-border bg-surface pl-7 pr-3 py-3 text-sm outline-none focus:border-lime"
          />
        </div>
      </section>

      <section>
        <button
          type="button"
          onClick={() => setRequiresApproval((v) => !v)}
          className={`w-full flex items-center justify-between gap-3 rounded-2xl border p-4 text-left ${
            requiresApproval ? "border-lime bg-lime/5" : "border-border bg-surface"
          }`}
        >
          <div className="min-w-0">
            <div className="font-semibold text-sm">Require my approval to join</div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Players request a spot and you decide who's in. Useful for skill-matched or
              invite-only games.
            </p>
          </div>
          <div
            className={`shrink-0 grid h-7 w-12 items-center rounded-full p-0.5 transition-colors ${requiresApproval ? "bg-lime" : "bg-secondary"}`}
          >
            <div
              className={`h-6 w-6 rounded-full bg-background shadow transition-transform ${requiresApproval ? "translate-x-5" : ""}`}
            />
          </div>
        </button>
      </section>

      <section>
        <Label>Accepted payment methods</Label>
        {methodsRead !== "read" ? (
          <p className="text-xs text-muted-foreground" role="status">
            {methodsRead === "retrying"
              ? METHODS_RETRYING_MESSAGE
              : "Loading your payment methods…"}
          </p>
        ) : methods.length === 0 ? (
          <Link
            to="/payments"
            className="block rounded-2xl border border-dashed border-coral/40 bg-coral/5 p-4 text-sm"
          >
            <div className="flex items-center gap-2 font-semibold text-coral">
              <ShieldAlert className="h-4 w-4" /> No payment methods yet
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              Add Venmo, Cash App, Zelle, or others before charging for games.
            </p>
          </Link>
        ) : (
          <div className="space-y-2">
            {methods.map((m) => {
              const meta = paymentTypeMeta(m.payment_type);
              const on = selected.has(m.id);
              return (
                <button
                  type="button"
                  key={m.id}
                  onClick={() => {
                    const n = new Set(selected);
                    if (on) n.delete(m.id);
                    else n.add(m.id);
                    setSelected(n);
                  }}
                  className={`w-full flex items-center gap-3 rounded-2xl border p-3 text-left ${
                    on ? "border-lime bg-lime/5" : "border-border bg-surface"
                  }`}
                >
                  <div className="grid h-9 w-9 place-items-center rounded-xl bg-secondary text-base">
                    {meta.emoji}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold text-sm">{m.label || meta.name}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {m.username || m.contact_info}
                    </div>
                  </div>
                  <div
                    className={`grid h-6 w-6 place-items-center rounded-full ${on ? "bg-lime text-primary-foreground" : "border border-border"}`}
                  >
                    {on && <Check className="h-4 w-4" />}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <details
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
        className="rounded-2xl border border-border bg-surface p-4"
      >
        <summary className="cursor-pointer text-sm font-semibold">
          Advanced: deadline, refunds, instructions
        </summary>
        <p className="mt-1 text-xs text-muted-foreground">
          Defaults: no deadline, refundable until the cancellation cutoff.
        </p>
        <div className="mt-4 space-y-5">
          <section>
            <Label>Payment deadline (optional)</Label>
            <input
              type="datetime-local"
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
              className="w-full rounded-xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime [color-scheme:dark]"
            />
          </section>

          <section>
            <Label>Refund policy</Label>
            <RefundPolicyFields
              value={refundRule}
              onChange={setRefundRule}
              cutoffMin={game.cancelCutoffMin}
              idPrefix="setup-refund"
              className="mb-3"
            />
            <Label>Refund notes (optional)</Label>
            <textarea
              rows={3}
              value={refundPolicy}
              onChange={(e) => setRefundPolicy(e.target.value)}
              placeholder="e.g. Rain-outs are refunded in full."
              className="w-full rounded-xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime resize-none"
            />
          </section>

          <section>
            <Label>Payment instructions (optional)</Label>
            <textarea
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="e.g. Include your full name in the payment note."
              className="w-full rounded-xl border border-border bg-surface px-3 py-3 text-sm outline-none focus:border-lime resize-none"
            />
          </section>
        </div>
      </details>

      <LegalNotice />

      <button
        type="submit"
        disabled={saving || (Number(fee) > 0 && selected.size === 0)}
        className="w-full rounded-2xl bg-lime-gradient py-4 font-bold text-primary-foreground disabled:opacity-50"
      >
        {saving ? "Saving…" : "Save payment settings"}
      </button>
    </form>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="mb-1.5 section-eyebrow text-muted-foreground">{children}</div>;
}
