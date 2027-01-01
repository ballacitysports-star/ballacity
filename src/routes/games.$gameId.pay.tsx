import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, notFound, useNavigate } from "@tanstack/react-router";
import { RouteFallback, FALLBACK_ACTION_CLASS } from "@/components/layout/RouteFallback";
import { pageHead } from "@/lib/seo";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ExternalLink,
  Upload,
  ShieldAlert,
  ShieldCheck,
  Clock,
  X,
  Check,
  CircleDashed,
  AlertCircle,
  RotateCw,
  Film,
  Image as ImageIcon,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { GAMES } from "@/lib/sample-data";
import { useAuth } from "@/hooks/use-auth";
import { isManagedUser } from "@/lib/managed-children";
import { useParentMode } from "@/hooks/use-parent-mode";
import { supabase } from "@/integrations/supabase/client";
import { liveChannel, onLive } from "@/lib/realtime-channel";
import {
  type GamePaymentSettings,
  type GamePaymentTerms,
  type PaymentMethod,
  type PaymentClaimInput,
  type PaymentSubmission,
  type JoinRequest,
  paymentTypeMeta,
  resolvePaymentDeepLink,
  getGamePaymentSettings,
  getGamePaymentTerms,
  getGameJoinPolicy,
  listPaymentMethodsForHost,
  uploadProofScreenshot,
  claimMatchesProof,
  createPaymentSubmission,
  listMySubmissionsForGame,
  getMyGameRemoval,
  getMyJoinRequest,
  cancelMyPaymentSubmission,
  disputeMyPaymentSubmission,
} from "@/lib/payments";
import { validateImageMeta } from "@/lib/image-validation";
import { paymentSubmissionErrorMessage, userErrorMessage } from "@/lib/user-error";
import { imageUploadErrorMessage } from "@/lib/image-upload-errors";
import {
  PAYMENT_DISCLAIMER,
  PAYMENT_STATE_META,
  canPlayerCancel,
  canPlayerDispute,
  cancellationReasonLabel,
  paymentStateFor,
  type PaymentState,
} from "@/lib/payment-states";
import { PaymentSafetyNotice } from "@/components/PaymentSafetyNotice";
import { PayPalCheckoutButton } from "@/components/payments/PayPalCheckoutButton";
import { payOptionsView, usePayPalCheckoutConfig } from "@/hooks/use-paypal-checkout-config";
import { openExternalPaymentTab } from "@/lib/external-payment-tab";
import { ReportDialog } from "@/components/ReportDialog";
import { LegalNotice } from "@/components/LegalNotice";

import { PrimaryCTA } from "@/components/PrimaryCTA";
import { SpotsPill } from "@/components/SpotsPill";
import { normalizeRefundPolicy, refundDisclaimer, refundTermsDisplay } from "@/lib/refund-policy";
import { LeaveFlowButton } from "@/components/LeaveFlowButton";
import { useGameRefundTerms } from "@/hooks/use-game-refund-terms";

import { useLiveParticipantCount } from "@/lib/game-participants-store";

// joinGame no longer called here — player is added to roster only after host verifies payment.
import { useHostedGames } from "@/lib/hosted-games-store";
import { useGameLookup } from "@/hooks/use-game-lookup";
import { useHeldPaymentClaimListing, usePaymentClaimSend } from "@/hooks/use-payment-claim-send";
import {
  PAYMENT_CLAIM_SLOW_MESSAGE,
  PAYMENT_CLAIM_UNCONFIRMED_MESSAGE,
} from "@/lib/payments-policy";
import { reportPaymentClaimIn } from "@/lib/payment-claim-report";
import { reloadRoster, retryRosterLoad, useIsJoined, useRosterLoadState } from "@/lib/games-store";
import { hasPaymentIn } from "@/lib/spots-urgency";
import {
  useMyFlowStatus,
  FLOW_STEPS,
  FLOW_META,
  refreshMyFlowStatus,
  verifiedStatusLine,
} from "@/lib/game-flow-status";
import { PlayerFlowPill } from "@/components/PlayerFlowPill";
import { useJoinGate } from "@/lib/live-status";
import { useMyChildStatus } from "@/lib/child-safety";
import { useMyAge } from "@/lib/use-my-age";
import {
  blockOutranksApproval,
  checkStateOf,
  payEntryView,
  payAwaitsApproval,
  payManualMethodsStep,
  payPalOffered,
  payRiskAckStep,
  payRiskAckView,
  payEntryFlow,
  payMethodsHeldForApproval,
  paySetupFrom,
  payTermsView,
  payTermsMethodsLine,
  PAY_TERMS_APPROVAL_LINE,
  type CheckState,
  type PayEntryView,
  type PaySetup,
} from "@/lib/pay-entry-gate";
import { RiskAcknowledgmentDialog } from "@/components/safety/RiskAcknowledgmentDialog";
import { RISK_ACKNOWLEDGMENT, SAFETY_ACK_VERSION } from "@/lib/safety";
import { recordSafetyAck, safetyAckQueryKey, useSafetyAck } from "@/lib/safety-acks";
import { riskAckReadFrom } from "@/lib/risk-ack-tap";
import {
  useGameManualClaimGuardianReady,
  useGamePaymentGuardianReady,
} from "@/hooks/use-game-payment-guardian-ready";
import { usePayRosterCount } from "@/hooks/use-pay-roster-count";
import { recordFirstSuccess } from "@/lib/install-offer-store";
import {
  loadPayEntry,
  PAY_ENTRY_READ_DEADLINE_MS,
  readPastDeadline,
  type PayEntryReads,
} from "@/lib/pay-entry-reads";
import { z } from "zod";

// The entry reads loadPayEntry makes (src/lib/pay-entry-reads.ts).
const PAY_ENTRY_READS: PayEntryReads = {
  settings: getGamePaymentSettings,
  policy: getGameJoinPolicy,
  terms: getGamePaymentTerms,
  methods: listPaymentMethodsForHost,
};

// Local YYYY-MM-DD for a Date, avoiding UTC shift from toISOString().
function toLocalDateInputValue(d: Date) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const proofSchema = z.object({
  paidAmount: z
    .string()
    .trim()
    .nonempty({ message: "Enter the amount you paid." })
    .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), {
      message: "Use a number like 15 or 15.00.",
    })
    .refine((v) => Number(v) > 0, { message: "Amount must be greater than 0." })
    .refine((v) => Number(v) <= 100000, { message: "Amount looks too large." }),
  paidAt: z
    .string()
    .nonempty({ message: "Pick the date you paid." })
    .refine((v) => !Number.isNaN(new Date(v).getTime()), {
      message: "Invalid date.",
    })
    .refine((v) => new Date(v) <= new Date(new Date().setHours(23, 59, 59, 999)), {
      message: "Payment date can't be in the future.",
    }),
  transactionRef: z
    .string()
    .trim()
    .max(120, { message: "Transaction ID must be under 120 characters." })
    .optional(),
  notes: z.string().trim().max(500, { message: "Notes must be under 500 characters." }).optional(),
});

/** Send order for one kind of read: how many were sent, and the number of the newest one whose answer was applied. */
type ReadOrder = { sent: number; newestApplied: number };

/**
 * Whether read `readNo`'s answer may be applied, recording it as applied when it may. Several reads of the same rows
 * can be out at once (the lookup on load, a poll, a focus, a change, the catch-up on SUBSCRIBED) and they can answer
 * in either order; each replaces the rows wholesale, so an answer from a read sent earlier is older and must not
 * replace a later one's.
 */
function claimNewestRead(order: ReadOrder, readNo: number): boolean {
  if (readNo < order.newestApplied) return false;
  order.newestApplied = readNo;
  return true;
}

function externalPaymentResumeKey(gameId: string, methodId: string) {
  return `pay-opened:${gameId}:${methodId}`;
}

/** Whether the player already left for a payment app from this game's pay page in this tab (any method). */
function externalPaymentOpenedFor(gameId: string, methods: PaymentMethod[]): boolean {
  try {
    return methods.some(
      (method) =>
        window.sessionStorage.getItem(externalPaymentResumeKey(gameId, method.id)) === "1",
    );
  } catch {
    return false;
  }
}

function markExternalPaymentOpened(gameId: string, methodId: string) {
  try {
    window.sessionStorage.setItem(externalPaymentResumeKey(gameId, methodId), "1");
  } catch {
    /* storage unavailable — resume still works within this tab */
  }
}

function launchExternalPayment(url: string, copyText?: string | null) {
  if (copyText && typeof navigator !== "undefined" && navigator.clipboard) {
    void navigator.clipboard
      .writeText(copyText)
      .then(() => toast.success(`Copied ${copyText}`))
      .catch(() => {});
  }
  if (openExternalPaymentTab(url) === "refused") {
    toast.error("This payment link can't be opened. Ask the host for another way to pay.");
  }
}

function feeLabel(fee: number | null | undefined) {
  return fee && fee > 0 ? `$${Number(fee).toFixed(2).replace(/\.00$/, "")}` : "";
}

export const Route = createFileRoute("/games/$gameId/pay")({
  head: () =>
    pageHead({
      title: "Pay for your spot — BallaCity",
      description: "Submit payment for your approved spot in this game.",
      noindex: true,
    }),
  validateSearch: (search: Record<string, unknown>) => {
    const out: { invite?: true; from?: string } = {};
    if (search.invite === "1" || search.invite === 1 || search.invite === true) out.invite = true;
    if (typeof search.from === "string" && search.from.length > 0) out.from = search.from;
    return out;
  },
  loader: ({ params }) => ({
    gameId: params.gameId,
    game: GAMES.find((g) => g.id === params.gameId) ?? null,
  }),
  notFoundComponent: () => (
    <RouteFallback
      title="Game not found"
      message="It may have wrapped up or been cancelled."
      action={
        <Link to="/feed" className={FALLBACK_ACTION_CLASS}>
          Back to feed
        </Link>
      }
    />
  ),
  errorComponent: ({ reset }) => (
    <RouteFallback
      title="Couldn't load this payment"
      message="Nothing has been charged."
      onRetry={reset}
      action={
        <Link to="/feed" className={FALLBACK_ACTION_CLASS}>
          Back to feed
        </Link>
      }
    />
  ),
  component: PayPage,
});

/**
 * The proof last sent under each claim id, for this page session, by any proof form: a closed form's claim may be
 * listed with no form open, or another one. A claim the page lists is compared with it, as a claim a look-up finds is
 * with the proof just sent, so a listed claim that holds an earlier version is reported as one.
 */
const proofSentUnder = new Map<string, PaymentClaimInput>();
function PayPage() {
  const { gameId, game: loaderGame } = Route.useLoaderData();
  const hostedGames = useHostedGames();
  // A boolean, not the list: useHostedGames() returns a new array every render.
  const inLiveList = hostedGames.some((g) => g.id === gameId);
  const { remoteGame, lookupDone: lookupTimedOut } = useGameLookup(
    gameId,
    !!loaderGame || inLiveList,
  );
  const game = useMemo(
    () => hostedGames.find((g) => g.id === gameId) ?? remoteGame ?? loaderGame ?? null,
    [hostedGames, remoteGame, loaderGame, gameId],
  );
  const { user, loading } = useAuth();
  const queryClient = useQueryClient();
  const { isParentMode } = useParentMode();
  const userId = user?.id ?? null;
  const hasGame = !!game;
  // Live roster + spots — updates in real time as others join/leave while
  // the viewer is on the pay screen. Falls back to the static snapshot on
  // sample games and during hydration so nothing briefly flashes to zero.
  const liveCount = useLiveParticipantCount(game?.id);
  // The viewer's own place (their game_participants rows, kept live by games-store).
  const viewerHoldsPlace = useIsJoined(gameId);
  // Until the store has read the roster, useIsJoined is only what this browser saved.
  const rosterLoad = useRosterLoadState();
  // The game page's checks for a new join (lockedForNewJoin, consentBlocksNewJoin) never ran for a player who came
  // here by its Pay Host link, an invite or a bookmark; payEntryView asks them again before any payment is offered.
  // No roster count in the gate: payEntryView decides a full roster itself (rosterCheck below), as the database's
  // GAME_FULL does, for a viewer not on the roster.
  const joinGate = useJoinGate(game);
  const childQuery = useMyChildStatus();
  const { can: canChildFeature } = childQuery;
  // The game's age range, decided as the game page decides it (ageGateState from useMyAge): a viewer outside it, or
  // with no birthday on file, asks the host first. payEntryView only waits for it on a game with a range.
  const myAge = useMyAge();

  const maxPlayers = game?.maxPlayers ?? 0;
  // The roster count a full-game block rests on (payment_claim_block's GAME_FULL): the store's live count, which
  // answers once the store has loaded from the database, or once the by-id lookup (fetchHostedGame) has read this
  // game from it. Only this browser's saved copy waits for more: fail closed. While it waits the page reads this game's
  // row by id, and it waits as long as for its other entry reads (ROSTER_COUNT_DEADLINE_MS), then shows the Retry; a
  // count that comes later is used (usePayRosterCount).
  const rosterRead = usePayRosterCount({ gameId, liveCount, needed: hasGame && !!userId });
  const rosterCount: CheckState<number> = rosterRead.count;
  const rosterCheck: CheckState<{ count: number; maxPlayers: number }> =
    rosterCount.state === "ready"
      ? { state: "ready", value: { count: rosterCount.value, maxPlayers } }
      : rosterCount;
  const effectiveJoined = Math.min(maxPlayers, liveCount ?? game?.joined ?? 0);
  const spotsLeft = Math.max(0, maxPlayers - effectiveJoined);
  const nav = useNavigate();
  const [settings, setSettings] = useState<GamePaymentSettings | null>(null);
  // Who is paid and whether the host screens players: from the settings row when this viewer may read it, else from
  // the public join policy and the game's host (paySetupFrom, docs/paid-path-gates.md section 6 (c)). Null when the
  // host has no payment settings for this game: nothing is offered.
  const [setup, setSetup] = useState<PaySetup | null>(null);
  // What a viewer who cannot read the settings row may know before approval or payment: the entry fee, the deadline and
  // the accepted payment apps by name (get_game_payment_terms; payTermsView decides whether to show it). Null when the
  // viewer reads the row, or the read told nothing or failed: the page then shows what it showed before.
  const [terms, setTerms] = useState<GamePaymentTerms | null>(null);
  // The host's methods were not asked for: a viewer the host has not approved yet, on a game whose host reviews every
  // player (payMethodsHeldForApproval). Read again once the host approves them.
  const [methodsHeld, setMethodsHeld] = useState(false);
  const gameHostId = game?.hostUserId ?? null;
  // The host never pays for their own game; the game page applies no age range and no "Before you join" to them.
  const isHost = !!userId && (game?.hostUserId === userId || settings?.host_id === userId);
  const refundTerms = useGameRefundTerms(game?.id, settings);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [picked, setPicked] = useState<PaymentMethod | null>(null);
  // The viewer was already shown how to pay (a method picked while nothing blocked them, or a payment app opened
  // from this page in this tab). A block that turns up after that tells them to ask the host for a refund.
  // Held per game: the route component stays mounted from /games/A/pay to /games/B/pay, and a start on A says
  // nothing about B (it would tell B's viewer to ask for a refund of money they never sent).
  const [paymentStartedFor, setPaymentStartedFor] = useState<string | null>(null);
  const paymentStarted = paymentStartedFor === gameId;
  // A PayPal payment went through on this page for this game: the viewer paid, so a block that turns up after it
  // keeps the refund line. And while the viewer's places are read again after it (the server may have just put them
  // on the roster), a block a place lifts waits for that read (payEntryFlow).
  const [paypalPaidFor, setPaypalPaidFor] = useState<string | null>(null);
  const [rosterReloadFor, setRosterReloadFor] = useState<string | null>(null);
  const [mySubs, setMySubs] = useState<PaymentSubmission[]>([]);
  const [myReq, setMyReq] = useState<JoinRequest | null>(null);
  // The host removed the viewer from this game (public.game_removals; payEntryBlock's 'removed').
  const [myRemoved, setMyRemoved] = useState(false);
  // Read by the settings fetch (below) without restarting it on every change of the request.
  const approvedNow = myReq?.status === "approved";
  const approvedRef = useRef(approvedNow);
  approvedRef.current = approvedNow;
  // Whether mySubs and myReq have been read for this game and viewer: 'error' when the first read failed (a later
  // poll that succeeds makes it 'ready'). Keyed so that another game's or account's answers never count here.
  const viewerKey = `${gameId}:${userId ?? ""}`;
  const viewerKeyRef = useRef(viewerKey);
  viewerKeyRef.current = viewerKey;
  type Lookup = "loading" | "ready" | "error";
  const [viewerLookup, setViewerLookup] = useState<{ key: string; req: Lookup; subs: Lookup }>({
    key: "",
    req: "loading",
    subs: "loading",
  });
  const [viewerAttempt, setViewerAttempt] = useState(0);
  const markLookup = useCallback((key: string, which: "req" | "subs", ok: boolean) => {
    setViewerLookup((prev) => {
      const base =
        prev.key === key ? prev : { key, req: "loading" as Lookup, subs: "loading" as Lookup };
      // A failure after an answer keeps the answer (as the polls do).
      const next: Lookup = ok ? "ready" : base[which] === "ready" ? "ready" : "error";
      return base[which] === next && base === prev ? prev : { ...base, [which]: next };
    });
  }, []);
  // A guarded minor pays only on a request their guardian approved; host approval alone clears the approval card.
  const guardianRequestKey = `${myReq?.id ?? "none"}:${myReq?.status ?? ""}:${myReq?.guardian_approved_at ?? ""}`;
  const guardianQuery = useGamePaymentGuardianReady(
    hasGame ? gameId : undefined,
    userId,
    guardianRequestKey,
  );
  // The manual-claim trigger's own guardian rule, which has no adult exemption (docs/paid-path-gates.md section 6
  // (d)): an adult whose guardian link from before 18 is still active may pay by PayPal, not by Venmo or Cash App.
  const manualClaimQuery = useGameManualClaimGuardianReady(
    hasGame ? gameId : undefined,
    userId,
    guardianRequestKey,
  );
  // "Before you join" (docs/paid-path-gates.md section 7, Option B): the same acknowledgment the join tap asks for
  // (useSafetyAck / recordSafetyAck, participant_risk, SAFETY_ACK_VERSION), asked here before any payment option is
  // drawn, because a paid game's Pay Host link and a direct visit never run the game page's handleJoin.
  const riskAckQuery = useSafetyAck(hasGame ? gameId : null, "participant_risk");
  // Cancel closes the dialog for this game only; the card it leaves offers it again.
  const [riskAckDismissedFor, setRiskAckDismissedFor] = useState<string | null>(null);
  const [riskAckSubmitting, setRiskAckSubmitting] = useState(false);
  const [fetching, setFetching] = useState(true);
  const [fetchAttempt, setFetchAttempt] = useState(0);
  // PayPal checkout config loads on its own, with its own deadline, and Retry re-asks for it too. It holds the
  // screen only when there is nothing else to offer (see the empty state below).
  const paypalLookup = usePayPalCheckoutConfig(
    hasGame ? gameId : undefined,
    undefined,
    fetchAttempt,
  );
  // PayPal refuses an ended or cancelled game to every player (paypal_payment_precondition), so it is not offered
  // there; a rostered player who still owes for an ended game keeps the host's manual methods.
  const paypal = payPalOffered(joinGate.joinState)
    ? paypalLookup
    : { config: null, settled: true, failed: false };
  const paypalCfg = paypal.config;
  const [fetchTimedOut, setFetchTimedOut] = useState(false);
  const stage: "auth" | "lookup" | "fetch" | "ready" = loading
    ? "auth"
    : !game && !lookupTimedOut
      ? "lookup"
      : game && fetching
        ? "fetch"
        : "ready";
  const prevStageRef = useRef<string>("");
  const stageStartRef = useRef<number>(typeof performance !== "undefined" ? performance.now() : 0);
  useEffect(() => {
    if (prevStageRef.current === stage) return;
    const now = typeof performance !== "undefined" ? performance.now() : 0;
    const elapsed = Math.round(now - stageStartRef.current);
    console.info(
      `[pay] stage ${prevStageRef.current || "(init)"} -> ${stage} (${elapsed}ms) game=${gameId}`,
    );
    prevStageRef.current = stage;
    stageStartRef.current = now;
  }, [stage, gameId]);

  // Auth-stall diagnostic: warn if auth store never hydrates.
  useEffect(() => {
    if (!loading) return;
    const t = window.setTimeout(() => {
      console.warn(`[pay] auth-stuck after 5s game=${gameId}`);
    }, 5000);
    return () => window.clearTimeout(t);
  }, [loading, gameId]);

  useEffect(() => {
    if (!loading && !userId) nav({ to: "/auth" });
  }, [loading, userId, nav]);

  useEffect(() => {
    if (isParentMode) nav({ to: "/parent", hash: "activity", replace: true });
  }, [isParentMode, nav]);

  // Send order of the reads of the viewer's request and of their payments (claimNewestRead).
  const reqReadOrder = useRef<ReadOrder>({ sent: 0, newestApplied: 0 });
  const subsReadOrder = useRef<ReadOrder>({ sent: 0, newestApplied: 0 });
  // The viewer key whose request the page has already read once: an answer was applied, or the lookup on load settled
  // (a failed lookup counts, so an approval read after it still toasts). Approval is only toasted after that: the
  // catch-up on SUBSCRIBED can answer before the lookup on load, and an already approved player must not be told
  // "You're approved!" on every visit.
  const reqAnsweredForRef = useRef<string | null>(null);

  const refreshJoinRequest = useCallback(async () => {
    if (!userId) return;
    const key = `${gameId}:${userId}`;
    const readNo = ++reqReadOrder.current.sent;
    try {
      const req = await getMyJoinRequest(gameId);
      if (viewerKeyRef.current !== key) return;
      if (!claimNewestRead(reqReadOrder.current, readNo)) return;
      markLookup(key, "req", true);
      const answeredBefore = reqAnsweredForRef.current === key;
      reqAnsweredForRef.current = key;
      setMyReq((prev) => {
        // Toast on approval transition (pending/rejected/none → approved).
        if (answeredBefore && req?.status === "approved" && prev?.status !== "approved") {
          toast.success("You're approved! You can pay now.");
        }
        return req;
      });
    } catch {
      /* ignore polling errors */
    }
  }, [gameId, userId, markLookup]);

  useEffect(() => {
    if (!hasGame) return;
    const controller = new AbortController();
    setFetching(true);
    setFetchTimedOut(false);
    setSettings(null);
    setSetup(null);
    setTerms(null);
    setMethodsHeld(false);
    setMethods([]);
    setPicked(null);
    // Payment settings + host payment methods are the critical path for rendering the pay UI (loadPayEntry, which also
    // reads the public join policy for a viewer who cannot read the settings row, and the payment terms best effort).
    // The viewer's own request and payments load beside them (below) and never blank the screen or show the
    // payment-service retry; only a block they could lift waits for them.
    void loadPayEntry({
      gameId,
      gameHostId,
      approved: () => approvedRef.current,
      reads: PAY_ENTRY_READS,
      signal: controller.signal,
      // Past its deadline a read is not given up: the Retry shows, and a late answer still loads the page.
      onStalled: (read) => {
        console.warn(
          `[pay] ${read} read still out after ${PAY_ENTRY_READ_DEADLINE_MS}ms (a later answer is still used)`,
        );
        setFetchTimedOut(true);
        setFetching(false);
      },
      onTerms: setTerms,
      onLoaded: (loaded) => {
        setSettings(loaded.settings);
        setSetup(loaded.setup);
        setMethodsHeld(loaded.held);
        setMethods(loaded.methods);
        // An answer that came after the deadline takes the Retry away.
        setFetchTimedOut(false);
        setFetching(false);
      },
      onFailed: (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[pay] fetch failed: ${msg}`);
        setFetchTimedOut(true);
        setFetching(false);
      },
    });
    return () => controller.abort();
  }, [hasGame, gameId, gameHostId, userId, fetchAttempt]);
  // The host approved a viewer whose methods were held back: read the settings (now theirs to read) and the methods.
  // Until that read is in, the options count as loading (optionsFetching), never as "Host hasn't set up payment yet".
  const awaitingHeldMethods = methodsHeld && approvedNow;
  useEffect(() => {
    if (awaitingHeldMethods) setFetchAttempt((n) => n + 1);
  }, [awaitingHeldMethods]);
  const optionsFetching = fetching || awaitingHeldMethods;

  // The viewer's own request and payments for this game. Until both have answered, payEntryView counts them as
  // nothing and shows a block they could lift (a closed game, an ended one, a guardian's switch) as "Loading payment
  // options…", not as "You can't pay for this game" to a player who is approved or has already paid.
  const lastViewerKeyRef = useRef("");
  useEffect(() => {
    if (!hasGame || !userId) return;
    const key = `${gameId}:${userId}`;
    if (lastViewerKeyRef.current !== key) {
      // Another game's (or account's) request and payments must not stand in for this one's.
      lastViewerKeyRef.current = key;
      setMySubs([]);
      setMyReq(null);
      setMyRemoved(false);
      setViewerLookup({ key, req: "loading", subs: "loading" });
      // Back on a viewer seen before, the request counts as unread again (it was just cleared above).
      reqAnsweredForRef.current = null;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const subsReadNo = ++subsReadOrder.current.sent;
    const reqReadNo = ++reqReadOrder.current.sent;
    // Each lookup has PAY_ENTRY_READ_DEADLINE_MS. Past it the payments or request lookup counts as failed (markLookup:
    // the "We couldn't check…" card with Retry), but it is not given up: an answer that comes later is applied and
    // marks the lookup ready, as a later poll's would. An answer is skipped when a read sent after this lookup has
    // already been applied: it is newer, and the lookup is marked ready by it.
    readPastDeadline(listMySubmissionsForGame(gameId), {
      signal,
      onAnswer: (subs) => {
        if (claimNewestRead(subsReadOrder.current, subsReadNo)) {
          setMySubs(subs);
          markLookup(key, "subs", true);
        }
      },
      onFailure: (why) => {
        console.warn(`[pay] submissions lookup failed: ${why}`);
        markLookup(key, "subs", false);
      },
    });
    readPastDeadline(getMyJoinRequest(gameId), {
      signal,
      onAnswer: (req) => {
        reqAnsweredForRef.current = key;
        if (claimNewestRead(reqReadOrder.current, reqReadNo)) {
          setMyReq(req);
          markLookup(key, "req", true);
        }
      },
      onFailure: (why) => {
        reqAnsweredForRef.current = key;
        console.warn(`[pay] join-request lookup failed: ${why}`);
        markLookup(key, "req", false);
      },
    });
    // Best effort, never rejects: a missing table or a failed read counts as not removed (the database refuses a
    // removed player's claim and PayPal checkout either way). One that comes after its deadline is still used; until
    // it answers, the page keeps what it had (not removed, for a viewer it has not read yet).
    readPastDeadline(getMyGameRemoval(gameId), {
      signal,
      onAnswer: setMyRemoved,
      onFailure: () => {},
    });
    return () => controller.abort();
  }, [hasGame, gameId, userId, fetchAttempt, viewerAttempt, markLookup]);

  useEffect(() => {
    if (picked || methods.length === 0) return;
    // Resume a payment where the player previously bounced out to Venmo/etc.
    if (typeof window !== "undefined") {
      const resumed = methods.find(
        (method) =>
          window.sessionStorage.getItem(externalPaymentResumeKey(gameId, method.id)) === "1",
      );
      if (resumed) {
        setPicked(resumed);
        setPaymentStartedFor(gameId);
        return;
      }
    }
    // If the host only enabled one payment method, skip the picker step
    // entirely — one less tap on the critical path.
    if (methods.length === 1) setPicked(methods[0]);
  }, [gameId, methods, picked]);

  // Live-update the join-request status so the approval gate flips to the
  // payment picker the moment the host approves. Realtime is primary;
  // a slow poll and refetch-on-focus cover any dropped websocket frames.
  const refreshRef = useRef(refreshJoinRequest);
  useEffect(() => {
    refreshRef.current = refreshJoinRequest;
  }, [refreshJoinRequest]);
  useEffect(() => {
    if (!userId) return;
    // join_requests is in the supabase_realtime publication, so the join can wait for the change stream. The topic
    // stays as it is: e2e specs find this channel by "pay-join-req:".
    const channel = liveChannel(`pay-join-req:${gameId}:${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "join_requests",
          filter: `player_id=eq.${userId}`,
        },
        (payload) => {
          const row = (payload.new ?? payload.old) as JoinRequest | undefined;
          if (row?.game_id === gameId) refreshRef.current();
        },
      )
      // Read again on every SUBSCRIBED: the lookup on load may have been answered before changes were live, and
      // changes made while the channel was down are not replayed.
      .subscribe(onLive(() => void refreshRef.current()));

    const poll = window.setInterval(() => refreshRef.current(), 15_000);
    const onFocus = () => refreshRef.current();
    window.addEventListener("focus", onFocus);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      supabase.removeChannel(channel);
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [gameId, userId]);

  // Live-update payment submissions so the status timeline reflects host
  // review (verified/rejected) in real time. Realtime primary, poll fallback.
  const refreshSubs = useCallback(async () => {
    if (!userId) return;
    const key = `${gameId}:${userId}`;
    const readNo = ++subsReadOrder.current.sent;
    try {
      const subs = await listMySubmissionsForGame(gameId);
      if (viewerKeyRef.current !== key) return;
      if (!claimNewestRead(subsReadOrder.current, readNo)) return;
      markLookup(key, "subs", true);
      setMySubs((prev) => {
        const prevLatest = prev[0];
        const nextLatest = subs[0];
        if (
          nextLatest &&
          prevLatest &&
          nextLatest.id === prevLatest.id &&
          nextLatest.status !== prevLatest.status
        ) {
          if (nextLatest.status === "verified") toast.success("Payment verified by host!");
          if (nextLatest.status === "rejected")
            toast.error("Host rejected your payment — try again.");
        }
        return subs;
      });
    } catch {
      /* ignore polling errors */
    }
  }, [gameId, userId, markLookup]);

  // The viewer's payments read again right after their own write (a proof sent, a PayPal capture, a change from the
  // status timeline). It takes a send number like every other read, so an older read still out cannot answer after it
  // and put back the list from before the write: a poll, or the lookup on load, which is kept past its deadline.
  // `forViewer` is the game and viewer the write was for: the viewerKey of the render that started it, never the
  // page's at the time the write ends. A write can end after the player has gone on, in the app, to another game's pay
  // page (a notification's link: this page stays mounted), or after a switch of account; that viewer's list is not
  // this read's to set.
  const readSubsAfterWrite = useCallback(async (forGame: string, forViewer: string) => {
    if (viewerKeyRef.current !== forViewer) return;
    const readNo = ++subsReadOrder.current.sent;
    const subs = await listMySubmissionsForGame(forGame);
    if (viewerKeyRef.current !== forViewer) return;
    if (claimNewestRead(subsReadOrder.current, readNo)) setMySubs(subs);
  }, []);

  const refreshSubsRef = useRef(refreshSubs);
  useEffect(() => {
    refreshSubsRef.current = refreshSubs;
  }, [refreshSubs]);
  useEffect(() => {
    if (!userId) return;
    // payment_submissions is in the supabase_realtime publication, so the join can wait for the change stream.
    const channel = liveChannel(`pay-subs:${gameId}:${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "payment_submissions",
          filter: `player_id=eq.${userId}`,
        },
        (payload) => {
          const row = (payload.new ?? payload.old) as PaymentSubmission | undefined;
          if (row?.game_id === gameId) refreshSubsRef.current();
        },
      )
      // Read again on every SUBSCRIBED, as for the request above.
      .subscribe(onLive(() => void refreshSubsRef.current()));

    const poll = window.setInterval(() => refreshSubsRef.current(), 15_000);
    const onFocus = () => refreshSubsRef.current();
    window.addEventListener("focus", onFocus);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshSubsRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      supabase.removeChannel(channel);
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [gameId, userId]);

  // A claim a closed proof form sent with no answer (the player closed the form, or left the page mid-send and came
  // back), now listed, is in: the page reports it, whatever form is open, or none, and leaves that form as it is
  // (useHeldPaymentClaimListing). Not before the game is known: its title goes in the host alert.
  useHeldPaymentClaimListing({
    viewerId: game ? userId : null,
    gameId: game?.id ?? gameId,
    listed: mySubs,
    onListed: (row) => {
      const sent = proofSentUnder.get(row.id);
      const paymentType =
        row.payment_type ?? methods.find((m) => m.id === row.payment_method_id)?.payment_type;
      reportPaymentClaimIn(row.id, row, sent !== undefined && !claimMatchesProof(row, sent), {
        hostId: row.host_id,
        gameId: row.game_id,
        gameTitle: game?.title ?? "",
        typeName: paymentTypeMeta(paymentType ?? "").name,
      });
      // The same claim, learned to be in by the page rather than by its form (which was closed or left): it counts
      // as a first success for the Home Screen and alerts offer here too. Each claim is reported once, by one of
      // the two.
      recordFirstSuccess(userId);
      if (!row.payment_method_id) return;
      try {
        window.sessionStorage.removeItem(
          externalPaymentResumeKey(row.game_id, row.payment_method_id),
        );
      } catch {
        /* ignore */
      }
    },
  });

  // Decided before any payment option is drawn. Fails closed: until the child-status policy and the guardian check
  // have answered, the page shows "Loading payment options…" (or a retry), never the host's handles.
  const childStatus = childQuery.status;
  const lookupFor = viewerLookup.key === viewerKey ? viewerLookup : null;
  const reqLookup: Lookup = lookupFor?.req ?? "loading";
  const flowLookups: Lookup[] = [reqLookup, lookupFor?.subs ?? "loading", rosterLoad];
  const flowState: Lookup = flowLookups.includes("error")
    ? "error"
    : flowLookups.every((l) => l === "ready")
      ? "ready"
      : "loading";
  const paymentStartedHere =
    paymentStarted || (typeof window !== "undefined" && externalPaymentOpenedFor(gameId, methods));
  const entryView = payEntryView({
    holdsPlace: viewerHoldsPlace,
    paymentIn: hasPaymentIn(mySubs),
    approved: myReq?.status === "approved",
    flow: payEntryFlow({ flow: flowState, rosterReloading: rosterReloadFor === gameId }),
    gate: joinGate,
    child: checkStateOf({
      data: childStatus
        ? {
            participation: canChildFeature("game_participation"),
            payments: canChildFeature("game_payments"),
            ageUnknown: childStatus.cohort === "unknown",
          }
        : null,
      isError: childQuery.isError,
    }),
    guardian: checkStateOf({ data: guardianQuery.data, isError: guardianQuery.isError }),
    paymentStarted: paymentStartedHere || paypalPaidFor === gameId,
    isHost,
    roster: rosterCheck,
    removed: myRemoved,
    ageReq: game ? { minAge: game.minAge ?? null, maxAge: game.maxAge ?? null } : null,
    viewerAge: myAge.loading
      ? { state: "loading" }
      : myAge.error
        ? { state: "error" }
        : { state: "ready", value: myAge.age },
  });
  // Fails closed: until the acknowledgment read (and, for a viewer it would ask, their flow state) has answered, the
  // page shows "Loading payment options…"; a failed read asks (src/lib/risk-ack-tap.ts).
  const riskAck = payRiskAckView({
    isHost,
    holdsPlace: viewerHoldsPlace,
    paymentIn: hasPaymentIn(mySubs),
    approved: myReq?.status === "approved",
    flow: flowState,
    read: riskAckReadFrom(riskAckQuery.status, riskAckQuery.data),
  });
  const entryClear = entryView.kind === "clear" && riskAck === "none";
  // The host's manual methods and the proof form, once nothing else stands in front of them: held back (PayPal only,
  // or the block card) when the database would refuse this viewer's manual claim on the guardian rule.
  const manualStep = payManualMethodsStep({
    manualClaim: checkStateOf({ data: manualClaimQuery.data, isError: manualClaimQuery.isError }),
    hasManualMethods: !!setup && methods.length > 0,
    paypalOffered: !!paypalCfg && !!setup,
    paypalSettled: paypal.settled,
    methodPicked: !!picked,
    paymentStarted: paymentStartedHere,
    managedAccount: isManagedUser(user),
  });
  const manualOffered = manualStep.kind === "offer_all";
  // A method's proof step on screen while nothing blocked the viewer: they have seen where to send the money. (Not
  // while the approval card or a loading state stands in its place.)
  const proofStepOnScreen =
    !!picked &&
    entryClear &&
    manualOffered &&
    !optionsFetching &&
    !fetchTimedOut &&
    !!setup &&
    !(setup.requiresApproval && myReq?.status !== "approved");
  useEffect(() => {
    if (proofStepOnScreen) setPaymentStartedFor(gameId);
  }, [proofStepOnScreen, gameId]);
  const confirmRiskAck = async () => {
    setRiskAckSubmitting(true);
    try {
      // The join path's write (game page confirmRiskAck): same kind, same version, idempotent.
      await recordSafetyAck({ gameId, kind: "participant_risk" });
      // The write succeeded: the current version is on file. Say so in the cache at once, as the join path carries on
      // after its write whatever a re-read says, so a failing ack read (the case the fail-closed rule exists for) does
      // not keep the dialog open over an acknowledgment already recorded. The re-read runs in the background; if it
      // fails, react-query keeps this answer.
      const key = safetyAckQueryKey(user?.id, gameId, "participant_risk");
      queryClient.setQueryData(key, SAFETY_ACK_VERSION);
      void queryClient.invalidateQueries({ queryKey: key });
    } catch (e: unknown) {
      toast.error(userErrorMessage(e, "Couldn't record your acknowledgment. Please try again."));
    } finally {
      setRiskAckSubmitting(false);
    }
  };
  const retryEntryChecks = () => {
    if (childQuery.isError) void childQuery.refetch();
    // A guardian check that failed or ran past its deadline: a new request (one still out is cancelled first).
    if (guardianQuery.isError) guardianQuery.refetch();
    if (manualClaimQuery.isError) manualClaimQuery.refetch();
    if (lookupFor?.req === "error" || lookupFor?.subs === "error") setViewerAttempt((n) => n + 1);
    if (rosterLoad === "error") retryRosterLoad();
    if (myAge.error) myAge.retry();
    // The count's reads failed or ran past the deadline: read the game's row again (and the store while it reports its
    // load failed) and wait anew.
    if (rosterCount.state === "error") rosterRead.retry();
  };

  if (loading || (!game && !lookupTimedOut)) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        Loading… <span className="opacity-60">({stage})</span>
      </div>
    );
  }
  if (!game) {
    return <div className="p-6 text-center text-sm">Game not found.</div>;
  }
  if (!user) return null;

  // Before the viewer reads the settings row the terms tell the fee PayPal will charge (the row's entry_fee, which wins
  // over the game's price), the deadline and the accepted apps by name. payTermsView shows them only to a viewer the
  // page itself lets through (entryView 'clear'); with no terms the page is what it was.
  const termsView = payTermsView({
    terms,
    settingsReadable: !!settings,
    isHost,
    entry: entryView.kind,
  });
  const payFee = settings?.entry_fee ?? termsView?.entryFee ?? game.price;
  const payDeadline = settings?.payment_deadline ?? termsView?.deadline ?? null;
  const fee = payFee;
  // PayPal counts as an option only with a payment setup: the button pays the game's payee, and with no settings row
  // at all PayPal's precondition refuses a player the host has not approved (HOST_APPROVAL_REQUIRED). Without this a
  // PayPal config alone made the page draw an empty "How do you want to pay?" list.
  const paypalOptions = setup ? paypal : { config: null, settled: true, failed: false };
  // The PayPal lookup failed or has not answered, with nothing else to offer: the payment-service Retry, never "Host
  // hasn't set up payment yet".
  const paypalUnreachable =
    payOptionsView({ hasOtherMethods: !!setup && methods.length > 0, paypal: paypalOptions }) ===
    "failed";
  const requiresApproval = !!setup?.requiresApproval;
  const isApproved = myReq?.status === "approved";

  const hasSubmission = mySubs.length > 0;
  // The block card replaces every payment option. It comes before "Waiting on host approval" unless the host's
  // approval would lift it (blockOutranksApproval), so a 13-15 is never told payment unlocks after approval.
  const blockCard = entryView.kind === "blocked" ? entryView : null;
  // The host's setting, or (as on the game page) a pending request from a viewer outside the game's age range.
  const approvalGateActive = payAwaitsApproval({
    hostRequiresApproval: requiresApproval,
    approved: isApproved,
    requestPending: myReq?.status === "pending",
    replaceBlock: blockCard?.block ?? null,
  });
  const blockCardFirst =
    !!blockCard && blockOutranksApproval(blockCard.block, myReq?.status === "pending");
  // The approval card's wording rests on the viewer's request ("Send a request to join first" when there is none), so
  // it waits for that read like a block does.
  const pendingCheck: "checking" | "check_failed" | null =
    entryView.kind === "checking" || entryView.kind === "check_failed"
      ? entryView.kind
      : !blockCard && approvalGateActive && reqLookup !== "ready"
        ? reqLookup === "error"
          ? "check_failed"
          : "checking"
        : null;
  // "Before you join" stands in for the payment options only where they would otherwise come next: not in front of a
  // block card, a pending check or the approval card, and not before the host's settings have answered (they decide
  // whether the approval card comes first).
  const riskAckStep = payRiskAckStep({
    riskAck,
    outranked: !!blockCard || !!pendingCheck || approvalGateActive,
    settings: optionsFetching ? "loading" : fetchTimedOut ? "error" : "ready",
  });
  const currentStep: "pay" | "confirm" = picked ? "confirm" : "pay";
  const showStepper =
    !hasSubmission &&
    !approvalGateActive &&
    entryClear &&
    manualOffered &&
    !optionsFetching &&
    !fetchTimedOut &&
    !!setup &&
    methods.length > 0;

  return (
    <div className="page-shell-narrow pt-6 pb-32 space-y-4">
      <RiskAcknowledgmentDialog
        open={riskAckStep === "ask" && riskAckDismissedFor !== gameId}
        onOpenChange={(v) => {
          if (!v) setRiskAckDismissedFor(gameId);
        }}
        gameTitle={game.title}
        outcome="pay"
        submitting={riskAckSubmitting}
        onConfirm={() => void confirmRiskAck()}
      />
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link
          to="/games/$gameId"
          params={{ gameId: game.id }}
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface"
          aria-label="Back to game"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="bar-title truncate">{game.title}</h1>
          <div className="text-xs text-muted-foreground truncate">{game.location}</div>
        </div>
        <PayFlowPillHeader gameId={gameId} />
        <LeaveFlowButton
          gameId={gameId}
          gameTitle={game.title}
          variant="link"
          navigateTo={`/games/${game.id}`}
        />
      </div>

      <PayFlowStepper gameId={gameId} />

      {/* Hero amount — always the loudest thing on screen */}
      <div className="rounded-3xl border border-lime/30 bg-lime/5 p-5">
        <div className="flex items-baseline justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-wider text-muted-foreground">Entry fee</div>
            <div className="font-display text-4xl font-bold text-lime mt-1">
              ${Number(fee).toFixed(2)}
            </div>
          </div>
          {liveCount !== undefined && maxPlayers > 0 && (
            <div className="text-right" data-testid="pay-live-roster">
              <div className="micro-label text-muted-foreground font-bold">
                {effectiveJoined}/{maxPlayers} in
              </div>
              <div className="mt-1">
                <SpotsPill spotsLeft={spotsLeft} maxPlayers={maxPlayers} />
              </div>
            </div>
          )}
        </div>
        {payDeadline && (
          <div className="mt-3 inline-flex items-center gap-1 text-xs text-coral">
            <Clock className="h-3 w-3" /> Pay by {new Date(payDeadline).toLocaleString()}
          </div>
        )}
      </div>

      {/* Status card replaces the stepper once a submission exists */}
      {hasSubmission && (
        <PaymentStatusTimeline
          latest={mySubs[0]}
          history={mySubs.slice(1)}
          hostId={setup?.hostId ?? null}
          gameId={gameId}
          onChanged={() => readSubsAfterWrite(gameId, viewerKey)}
        />
      )}

      <PaymentSafetyNotice
        counterpartyId={setup?.hostId ?? null}
        counterpartyLabel="this host"
        gameId={gameId}
        showPressureWarning={Number(fee) >= 100}
        className="mb-1"
      />

      {/* Approval / payment stage badge — driven by shared flow status so
          paid games show "Payment due" (etc.) rather than "Approved — you
          can pay now" until the host actually verifies the payment. */}
      <PayApprovalIndicator
        gameId={gameId}
        isPaid={Number(fee) > 0}
        requiresApproval={requiresApproval || approvalGateActive}
      />

      {/* Two-step progress (Pay → Confirm) */}
      {showStepper && (
        <div aria-label="Payment progress" className="flex items-center gap-2 text-xs">
          <StepDot active={currentStep === "pay"} done={currentStep === "confirm"} n={1} />
          <span
            className={
              currentStep === "pay" ? "font-bold text-foreground" : "text-muted-foreground"
            }
          >
            Pay the host
          </span>
          <span className="flex-1 h-px bg-border" />
          <StepDot active={currentStep === "confirm"} done={false} n={2} />
          <span
            className={
              currentStep === "confirm" ? "font-bold text-foreground" : "text-muted-foreground"
            }
          >
            Confirm
          </span>
        </div>
      )}

      {/* Single active step body */}
      {blockCard && blockCardFirst ? (
        <PayEntryBlockedCard view={blockCard} gameId={game.id} />
      ) : pendingCheck === "checking" ? (
        <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center text-sm text-muted-foreground">
          Loading payment options…
        </div>
      ) : pendingCheck === "check_failed" ? (
        <div
          className="rounded-2xl border border-dashed border-coral/40 bg-coral/5 p-5 text-center space-y-2"
          data-testid="pay-entry-check-failed"
        >
          <div className="text-sm text-muted-foreground">
            We couldn't check whether this account can pay for this game.
          </div>
          <button
            type="button"
            onClick={retryEntryChecks}
            className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
          >
            Retry
          </button>
        </div>
      ) : approvalGateActive ? (
        <div
          className="rounded-2xl border border-coral/40 bg-coral/10 p-5"
          role="status"
          aria-live="polite"
          data-testid="approval-required-gate"
        >
          <div className="flex items-center gap-2 font-display text-sm font-bold">
            <Clock className="h-4 w-4 text-coral" /> Waiting on host approval
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {myReq?.status === "pending"
              ? "Your request for a spot is pending. Payment unlocks after the host approves you."
              : myReq?.status === "rejected"
                ? "The host declined your request. You can't submit payment for this game."
                : "This host reviews every player before payment. Request a spot first."}
          </p>
          {termsView && myReq?.status !== "rejected" && (
            <p
              className="text-xs text-muted-foreground mt-1"
              data-testid="pay-terms-before-approval"
            >
              {[payTermsMethodsLine(termsView), PAY_TERMS_APPROVAL_LINE].filter(Boolean).join(" ")}
            </p>
          )}
          <div className="mt-3 flex items-center gap-3 flex-wrap">
            <Link
              to="/games/$gameId"
              params={{ gameId: game.id }}
              className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
            >
              {myReq ? "Back to game" : "Request Spot"}
            </Link>
            {myReq?.status === "pending" && (
              <LeaveFlowButton
                gameId={game.id}
                gameTitle={game.title}
                variant="link"
                navigateTo={`/games/${game.id}`}
              />
            )}
          </div>
        </div>
      ) : blockCard ? (
        <PayEntryBlockedCard view={blockCard} gameId={game.id} />
      ) : riskAckStep === "checking" ? (
        <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center text-sm text-muted-foreground">
          Loading payment options…
        </div>
      ) : riskAckStep === "ask" ? (
        <PayRiskAckCard gameId={game.id} onReview={() => setRiskAckDismissedFor(null)} />
      ) : optionsFetching ? (
        <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center text-sm text-muted-foreground">
          Loading payment options…
        </div>
      ) : fetchTimedOut || paypalUnreachable ? (
        <div className="rounded-2xl border border-dashed border-coral/40 bg-coral/5 p-5 text-center space-y-2">
          <div className="text-sm text-muted-foreground">Couldn't reach the payment service.</div>
          <button
            type="button"
            onClick={() => setFetchAttempt((n) => n + 1)}
            className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
          >
            Retry
          </button>
        </div>
      ) : manualStep.kind === "blocked" ? (
        <PayEntryBlockedCard view={manualStep} gameId={game.id} />
      ) : payOptionsView({
          hasOtherMethods: !!setup && methods.length > 0,
          paypal: paypalOptions,
        }) === "loading" ? (
        // No other method to offer: wait for PayPal (up to its deadline) before saying the host has none, or a
        // PayPal-only host's players would be told to arrange payment directly.
        <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center text-sm text-muted-foreground">
          Loading payment options…
        </div>
      ) : payOptionsView({
          hasOtherMethods: !!setup && methods.length > 0,
          paypal: paypalOptions,
        }) === "empty" ? (
        <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center">
          <div className="font-semibold text-sm">Host hasn't set up payment yet</div>
          <p className="text-xs text-muted-foreground mt-1">
            Message the host directly to arrange payment.
          </p>
        </div>
      ) : !picked || manualStep.kind !== "offer_all" ? (
        // One container for PayPal and whatever stands in place of the manual list, so the PayPal button keeps its
        // place (and is not mounted again) when the manual-claim check answers. Once a method is picked its proof
        // step stands here instead, without PayPal, unless the check holds the manual methods back.
        <div>
          {manualStep.kind === "paypal_only" && (
            <div
              className="mb-4 rounded-2xl border border-coral/40 bg-coral/10 p-4"
              role="status"
              aria-live="polite"
              data-testid="pay-manual-guardian-hold"
            >
              <div className="flex items-center gap-2 font-display text-sm font-bold">
                <AlertCircle className="h-4 w-4 text-coral" /> Manual payments need a guardian's
                approval
              </div>
              <p className="text-xs text-muted-foreground mt-1">{manualStep.message}</p>
              <p className="text-xs text-muted-foreground mt-1">{manualStep.next}</p>
              {manualStep.paymentStarted && (
                <p className="text-xs text-muted-foreground mt-1">
                  Don't send the host money by Venmo, Cash App or another app for it. If you already
                  paid, message the host to ask for a refund.
                </p>
              )}
              <div className="mt-3">
                <Link
                  to="/games/$gameId"
                  params={{ gameId: game.id }}
                  className="inline-flex items-center rounded-full border border-border px-4 py-1.5 text-xs font-bold"
                >
                  Back to game
                </Link>
              </div>
            </div>
          )}
          {paypalCfg &&
            setup &&
            (manualStep.kind === "offer_all" ||
              manualStep.kind === "paypal_only" ||
              manualStep.paypal) && (
              <div className="mb-4">
                {/* One checkout per viewer. Its buttons call the onPaid of the render that made them, and the
                    page also unmounts it while it loads for another game or account; keyed, every onPaid the
                    buttons can call has the viewerKey of the viewer who paid, whichever render it is from. */}
                <PayPalCheckoutButton
                  key={viewerKey}
                  gameId={game.id}
                  clientId={paypalCfg.clientId}
                  merchantId={paypalCfg.merchantId}
                  feeLabel={feeLabel(payFee)}
                  onPaid={async () => {
                    // The capture may have put the viewer on the roster, and filled its last place: the count can
                    // reach this page before their own place does (another channel), or their place may never
                    // arrive by realtime. Read their places again now; until that answers, a block a place lifts
                    // shows as loading, not as "You can't pay for this game" under this payment.
                    const paidGame = game.id;
                    setPaypalPaidFor(paidGame);
                    setRosterReloadFor(paidGame);
                    // The flow status (the header pill, the approval indicator) reads the payment and the place again
                    // too, so a place the capture gave does not wait on realtime to stop reading "Not on the roster".
                    refreshMyFlowStatus(paidGame);
                    try {
                      await Promise.all([readSubsAfterWrite(gameId, viewerKey), reloadRoster()]);
                    } catch (e) {
                      // The payment went through (the button said so). A read after it that fails is not its failure:
                      // the list and the places catch up on the next poll or realtime event.
                      console.warn(
                        "[pay] reading payments and places again after a PayPal payment failed",
                        e,
                      );
                    } finally {
                      setRosterReloadFor((cur) => (cur === paidGame ? null : cur));
                    }
                  }}
                />
              </div>
            )}
          {manualStep.kind === "paypal_only" ? null : manualStep.kind === "checking" ? (
            <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-5 text-center text-sm text-muted-foreground">
              Loading payment options…
            </div>
          ) : manualStep.kind === "check_failed" ? (
            <div
              className="rounded-2xl border border-dashed border-coral/40 bg-coral/5 p-5 text-center space-y-2"
              data-testid="pay-manual-check-failed"
            >
              <div className="text-sm text-muted-foreground">
                {manualStep.paypal
                  ? "We couldn't check whether this account can pay the host by Venmo, Cash App or another app for this game."
                  : "We couldn't check whether this account can pay for this game."}
              </div>
              <button
                type="button"
                onClick={retryEntryChecks}
                className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              <h2 className="text-sm font-semibold mb-2">
                {paypalCfg ? "Or pay another way" : "How do you want to pay?"}
              </h2>
              <div className="space-y-2">
                {methods.map((m) => {
                  const meta = paymentTypeMeta(m.payment_type);
                  const link = resolvePaymentDeepLink(m, payFee, game.title);
                  return (
                    <div
                      key={m.id}
                      className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 hover:border-lime/40"
                    >
                      <button
                        onClick={() => setPicked(m)}
                        className="flex items-center gap-3 flex-1 min-w-0 text-left"
                      >
                        <div className="grid h-10 w-10 place-items-center rounded-xl bg-secondary text-lg">
                          {meta.emoji}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="font-semibold text-sm">{m.label || meta.name}</div>
                          <div className="text-xs text-muted-foreground truncate">
                            {m.username || m.contact_info}
                          </div>
                        </div>
                      </button>
                      {link.url ? (
                        <button
                          type="button"
                          onClick={() => {
                            setPicked(m);
                            markExternalPaymentOpened(game.id, m.id);
                            launchExternalPayment(link.url as string, link.copyText);
                          }}
                          className="inline-flex items-center gap-1 rounded-full bg-lime-gradient px-3 py-1.5 text-xs font-bold text-primary-foreground"
                          title={`Pay in ${meta.name}`}
                          aria-label={`Pay ${feeLabel(payFee)} in ${meta.name}`}
                        >
                          <ExternalLink className="h-3.5 w-3.5" /> Pay {feeLabel(payFee)}
                        </button>
                      ) : (
                        <button
                          onClick={() => setPicked(m)}
                          className="text-lime text-sm px-2"
                          aria-label="Select payment method"
                        >
                          →
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="mt-3 text-[11px] text-muted-foreground text-center">
                Pay outside the app, then come back to send proof.
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          {/* One form per viewer. A send calls back the onListed of the form's last render (usePaymentClaimSend), and
              the form can render once for another game before it closes (the route stays mounted, and the method and
              the host's setup are cleared in an effect): that render's onListed would report this game's claim under
              the other game and close the other game's form. */}
          <PaymentInstructionsAndProof
            key={viewerKey}
            viewerId={user.id}
            submissions={mySubs}
            game_id={game.id}
            game_title={game.title}
            fee={payFee}
            host_id={setup!.hostId}
            method={picked}
            extraInstructions={settings?.payment_instructions ?? null}
            refundTerms={refundDisclaimer(
              normalizeRefundPolicy(refundTerms?.refund_rule, refundTerms?.late_refund_pct),
              game.cancelCutoffMin,
              refundTerms?.refund_policy,
            )}
            onCancel={() => setPicked(null)}
            onSubmitted={async () => {
              // Do NOT join the roster yet — player is only added after the
              // host verifies the payment (handled on the game details page
              // via a realtime listener on payment_submissions).
              // A send can end after the player has gone on, in the app, to another game's pay page (a notification's
              // link): this page stays mounted, so this game's list and the closing of its form are no longer the
              // page's to apply (the claim itself was reported in, as it should be).
              const key = `${gameId}:${userId ?? ""}`;
              await readSubsAfterWrite(gameId, key);
              if (viewerKeyRef.current !== key) return;
              setPicked(null);
            }}
          />
        </>
      )}

      {/* Footer: refund policy is collapsed by default; legal always shows */}
      <details className="rounded-2xl border border-border bg-surface p-3 text-xs">
        <summary className="cursor-pointer font-semibold">Refund policy</summary>
        {(() => {
          const display = refundTermsDisplay(refundTerms, game.cancelCutoffMin);
          if (!display)
            return (
              <p className="mt-2 text-muted-foreground">The host hasn't posted refund terms yet.</p>
            );
          return (
            <div className="mt-2 space-y-1 text-muted-foreground">
              <p>{display.summary}</p>
              {display.hostNote && (
                <p>
                  <span className="font-semibold text-foreground">Host's note: </span>
                  {display.hostNote}
                </p>
              )}
            </div>
          );
        })()}
      </details>

      <LegalNotice />
    </div>
  );
}

/**
 * "You can't pay for this game", in place of the payment options and the proof form. The database refuses the
 * viewer's own manual claim for every block (payEntryView), so a viewer who already paid is told to ask the host for
 * a refund, not to submit proof.
 */
function PayEntryBlockedCard({
  view,
  gameId,
}: {
  view: Extract<PayEntryView, { kind: "blocked" }>;
  gameId: string;
}) {
  return (
    <div
      className="rounded-2xl border border-coral/40 bg-coral/10 p-5"
      role="status"
      aria-live="polite"
      data-testid="pay-entry-blocked"
      data-block={view.block.kind}
    >
      <div className="flex items-center gap-2 font-display text-sm font-bold">
        <AlertCircle className="h-4 w-4 text-coral" /> You can't pay for this game
      </div>
      <p className="text-xs text-muted-foreground mt-1">{view.block.message}</p>
      <p className="text-xs text-muted-foreground mt-1">
        {view.paymentStarted
          ? "Don't send the host any money for it. If you already paid, message the host to ask for a refund."
          : "Don't send the host any money for it."}
      </p>
      <div className="mt-3">
        <Link
          to="/games/$gameId"
          params={{ gameId }}
          className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
        >
          Back to game
        </Link>
      </div>
    </div>
  );
}

/**
 * In place of the payment options until the viewer acknowledges "Before you join" (the dialog over it). Cancel leaves
 * this card: nothing payable, a way to open the dialog again, and a way back to the game.
 */
function PayRiskAckCard({ gameId, onReview }: { gameId: string; onReview: () => void }) {
  return (
    <div
      className="rounded-2xl border border-border bg-surface p-5"
      role="status"
      aria-live="polite"
      data-testid="pay-risk-ack-required"
    >
      <div className="flex items-center gap-2 font-display text-sm font-bold">
        <ShieldAlert className="h-4 w-4 text-lime" aria-hidden /> {RISK_ACKNOWLEDGMENT.title}
      </div>
      <p className="text-xs text-muted-foreground mt-1">
        Acknowledge the risks of this activity before you pay the host. The payment options show
        once you agree.
      </p>
      <div className="mt-3 flex items-center gap-3 flex-wrap">
        <button
          type="button"
          onClick={onReview}
          className="inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
        >
          Review and agree
        </button>
        <Link
          to="/games/$gameId"
          params={{ gameId }}
          className="text-xs font-semibold text-muted-foreground underline"
        >
          Back to game
        </Link>
      </div>
    </div>
  );
}

function StepDot({ active, done, n }: { active: boolean; done: boolean; n: number }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-6 w-6 place-items-center rounded-full border text-[11px] font-bold ${
        done
          ? "border-lime/50 bg-lime/15 text-lime"
          : active
            ? "border-lime bg-lime text-primary-foreground"
            : "border-border bg-background text-muted-foreground"
      }`}
    >
      {done ? <Check className="h-3.5 w-3.5" /> : n}
    </span>
  );
}

function PaymentStatusTimeline({
  latest,
  history,
  hostId,
  gameId,
  onChanged,
}: {
  latest: PaymentSubmission;
  history: PaymentSubmission[];
  hostId?: string | null;
  gameId?: string;
  onChanged?: () => void | Promise<void>;
}) {
  const isRejected = latest.status === "rejected";
  const isVerified = latest.status === "verified";
  const isPending = latest.status === "pending";
  const isDisputed = latest.status === "disputed";
  const isCancelled = latest.status === "cancelled";
  const state = paymentStateFor({ feeRequired: true, submission: latest });
  const meta = PAYMENT_STATE_META[state];

  // Three canonical steps; the third splits into verified vs rejected.
  type StepState = "done" | "current" | "upcoming" | "failed";
  const steps: {
    key: string;
    label: string;
    hint: string;
    state: StepState;
    at?: string | null;
  }[] = [
    {
      key: "submitted",
      label: PAYMENT_STATE_META.payment_sent.label,
      hint: PAYMENT_STATE_META.payment_sent.playerHint,
      state: "done",
      at: latest.submitted_at,
    },
    {
      key: "review",
      label: PAYMENT_STATE_META.host_confirmation_pending.label,
      hint: isPending
        ? PAYMENT_STATE_META.host_confirmation_pending.playerHint
        : "Host reviewed your submission.",
      state: isPending ? "current" : "done",
      at: isPending ? null : latest.reviewed_at,
    },
    isDisputed
      ? {
          key: "disputed",
          label: PAYMENT_STATE_META.disputed.label,
          hint: latest.dispute_reason || PAYMENT_STATE_META.disputed.playerHint,
          state: "failed",
          at: latest.disputed_at ?? null,
        }
      : isCancelled
        ? {
            key: "cancelled",
            label: cancellationReasonLabel(latest.cancellation_reason),
            hint: PAYMENT_STATE_META.cancelled.playerHint,
            state: "failed",
            at: latest.cancelled_at ?? null,
          }
        : isRejected
          ? {
              key: "rejected",
              label: "Declined — try again",
              hint: latest.reviewer_notes || "Host couldn't verify this payment.",
              state: "failed",
              at: latest.reviewed_at,
            }
          : {
              key: "verified",
              label: PAYMENT_STATE_META.confirmed.label,
              hint: isVerified
                ? latest.reviewer_notes || PAYMENT_STATE_META.confirmed.playerHint
                : "Only the host can confirm this payment.",
              state: isVerified ? "done" : "upcoming",
              at: isVerified ? latest.reviewed_at : null,
            },
  ];

  return (
    <div
      className="mb-4 rounded-2xl border border-border bg-surface p-4"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="payment-status-timeline"
      data-status={latest.status}
      data-payment-state={state}
    >
      <div className="flex items-center justify-between mb-3">
        <h3 className="section-eyebrow text-muted-foreground">Payment status</h3>
        <span
          className={`text-[10px] font-bold uppercase rounded-full px-2 py-0.5 border ${
            meta.tone === "success"
              ? "border-lime/40 bg-lime/10 text-lime"
              : meta.tone === "danger"
                ? "border-coral/40 bg-coral/10 text-coral"
                : "border-border bg-background text-muted-foreground"
          }`}
        >
          {meta.label}
        </span>
      </div>

      <ol className="space-y-3">
        {steps.map((s, i) => {
          const isLast = i === steps.length - 1;
          return (
            <li key={s.key} className="relative flex gap-3">
              <div className="flex flex-col items-center">
                <span
                  className={`grid h-6 w-6 place-items-center rounded-full border ${
                    s.state === "done"
                      ? "border-lime/50 bg-lime/15 text-lime"
                      : s.state === "current"
                        ? "border-coral/50 bg-coral/10 text-coral"
                        : s.state === "failed"
                          ? "border-coral/60 bg-coral/15 text-coral"
                          : "border-border bg-background text-muted-foreground"
                  }`}
                  aria-hidden="true"
                >
                  {s.state === "done" ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : s.state === "current" ? (
                    <Clock className="h-3.5 w-3.5 animate-pulse" />
                  ) : s.state === "failed" ? (
                    <AlertCircle className="h-3.5 w-3.5" />
                  ) : (
                    <CircleDashed className="h-3.5 w-3.5" />
                  )}
                </span>
                {!isLast && (
                  <span
                    className={`w-px flex-1 mt-1 ${
                      s.state === "done" ? "bg-lime/40" : "bg-border"
                    }`}
                    aria-hidden="true"
                  />
                )}
              </div>
              <div className="flex-1 pb-1 -mt-0.5">
                <div className="flex items-baseline justify-between gap-2">
                  <div
                    className={`text-sm font-semibold ${
                      s.state === "failed"
                        ? "text-coral"
                        : s.state === "upcoming"
                          ? "text-muted-foreground"
                          : "text-foreground"
                    }`}
                  >
                    {s.label}
                  </div>
                  {s.at && (
                    <div className="text-[10px] text-muted-foreground whitespace-nowrap">
                      {new Date(s.at).toLocaleString()}
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">{s.hint}</p>
              </div>
            </li>
          );
        })}
      </ol>

      <PaymentClaimActions
        submission={latest}
        state={state}
        hostId={hostId ?? latest.host_id}
        gameId={gameId ?? latest.game_id}
        onChanged={onChanged}
      />

      {history.length > 0 && (
        <details className="mt-3 rounded-xl border border-border/70 bg-background/60 p-2 text-xs">
          <summary className="cursor-pointer font-semibold text-muted-foreground">
            Previous attempts ({history.length})
          </summary>
          <ul className="mt-2 space-y-1.5">
            {history.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-2">
                <span
                  className={`font-semibold ${
                    h.status === "verified"
                      ? "text-lime"
                      : h.status === "rejected"
                        ? "text-coral"
                        : "text-muted-foreground"
                  }`}
                >
                  {h.status === "verified"
                    ? "✓ Confirmed"
                    : h.status === "rejected"
                      ? "✗ Declined"
                      : h.status === "disputed"
                        ? "! Disputed"
                        : h.status === "cancelled"
                          ? "– Cancelled"
                          : "⏳ Awaiting host"}
                </span>

                <span className="text-muted-foreground">
                  {new Date(h.submitted_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * Player-side controls on an open payment claim.
 *
 * A player can withdraw their own claim or open a dispute; they can never
 * mark a payment confirmed — that is host-only, enforced in the database.
 */
function PaymentClaimActions({
  submission,
  state,
  hostId,
  gameId,
  onChanged,
}: {
  submission: PaymentSubmission;
  state: PaymentState;
  hostId: string | null;
  gameId: string;
  onChanged?: () => void | Promise<void>;
}) {
  const [mode, setMode] = useState<null | "cancel" | "dispute">(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const showCancel = canPlayerCancel(state);
  const showDispute = canPlayerDispute(state);
  if (!showCancel && !showDispute && state !== "disputed") return null;

  async function run() {
    setBusy(true);
    try {
      try {
        if (mode === "cancel") {
          await cancelMyPaymentSubmission(submission.id, "player_cancelled");
          toast.success("Payment claim withdrawn.");
        } else {
          await disputeMyPaymentSubmission(submission.id, reason);
          toast.success("Dispute opened — the host has been notified.");
        }
      } catch (e: unknown) {
        // disputeMyPaymentSubmission's own "tell us what went wrong" refusal can't happen: Send is disabled until
        // there is a reason.
        toast.error(paymentSubmissionErrorMessage(e));
        return;
      }
      setMode(null);
      setReason("");
      // The change is saved. A read of the list after it that fails is not its failure (no error toast under the
      // success one): the list catches up on the next poll or realtime event.
      try {
        await onChanged?.();
      } catch (e: unknown) {
        console.warn("[pay] reading payments again after a withdrawal or dispute failed", e);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="mt-3 space-y-2 border-t border-border/70 pt-3"
      data-testid="payment-claim-actions"
    >
      <p className="text-[11px] text-muted-foreground">{PAYMENT_DISCLAIMER}</p>
      {mode === null ? (
        <div className="flex flex-wrap gap-2">
          {showCancel && (
            <button
              type="button"
              onClick={() => setMode("cancel")}
              data-testid="cancel-payment-claim"
              className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:bg-secondary/60"
            >
              Withdraw payment claim
            </button>
          )}
          {showDispute && (
            <button
              type="button"
              onClick={() => setMode("dispute")}
              data-testid="dispute-payment"
              className="rounded-full border border-coral/50 px-3 py-1.5 text-xs font-bold text-coral hover:bg-coral/10"
            >
              Open a dispute
            </button>
          )}
          {hostId && <PaymentReportLink hostId={hostId} gameId={gameId} />}
        </div>
      ) : (
        <div className="space-y-2 rounded-xl border border-border bg-background p-3">
          <p className="text-xs font-semibold">
            {mode === "cancel"
              ? "Withdraw this claim? You can submit new proof afterwards."
              : "What went wrong with this payment?"}
          </p>
          {mode === "dispute" && (
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value.slice(0, 500))}
              rows={3}
              placeholder="E.g. the host says they never got it, or I was charged twice."
              className="w-full resize-none rounded-xl border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-lime"
            />
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void run()}
              disabled={busy || (mode === "dispute" && !reason.trim())}
              className="rounded-full bg-coral px-3 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-50"
            >
              {busy ? "Saving…" : mode === "cancel" ? "Yes, withdraw" : "Open dispute"}
            </button>
            <button
              type="button"
              onClick={() => setMode(null)}
              disabled={busy}
              className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold"
            >
              Never mind
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function PaymentReportLink({ hostId, gameId }: { hostId: string; gameId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-full border border-coral/50 px-3 py-1.5 text-xs font-bold text-coral hover:bg-coral/10"
      >
        Report a payment scam
      </button>
      <ReportDialog
        open={open}
        onOpenChange={setOpen}
        subjectType="payment"
        reportedId={hostId}
        subjectLabel="this payment"
        gameId={gameId}
      />
    </>
  );
}

function PaymentInstructionsAndProof({
  viewerId,
  submissions,
  game_id,
  game_title,
  fee,
  host_id,
  method,
  extraInstructions,
  refundTerms,
  onCancel,
  onSubmitted,
}: {
  /** The signed-in player sending the claim. */
  viewerId: string;
  /**
   * The page's list of this player's claims for the game. A claim of this form's that it lists is in, whatever its
   * status (usePaymentClaimSend).
   */
  submissions: readonly PaymentSubmission[];
  game_id: string;
  game_title: string;
  fee?: number | null;
  host_id: string;
  method: PaymentMethod;
  extraInstructions: string | null;
  /** The refund disclaimer the player must accept before submitting payment. */
  refundTerms: string;
  onCancel: () => void;
  onSubmitted: () => void;
}) {
  const meta = paymentTypeMeta(method.payment_type);
  const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
  const [file, setFile] = useState<File | null>(null);
  const [uploadedPath, setUploadedPath] = useState<string | null>(null);
  const [uploadState, setUploadState] = useState<"idle" | "uploading" | "success" | "error">(
    "idle",
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const uploadTickRef = useRef<number | null>(null);
  const [ref, setRef] = useState("");
  const [paidAmount, setPaidAmount] = useState(() => (fee && fee > 0 ? String(fee) : ""));
  const [acceptedRefundTerms, setAcceptedRefundTerms] = useState(false);
  const deepLink = resolvePaymentDeepLink(method, fee, game_title);
  const [paidAt, setPaidAt] = useState(() => toLocalDateInputValue(new Date()));
  const [notes, setNotes] = useState("");
  // With a known fee the amount and date are prefilled, so the extra fields
  // stay folded away; they open on their own if one fails validation.
  const [detailsOpen, setDetailsOpen] = useState(() => !(fee && fee > 0));
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Persist "opened" across the round-trip so a hard refresh, a webview
  // relaunch, or a mobile OS backgrounding still resumes at the proof step.
  const resumeKey = externalPaymentResumeKey(game_id, method.id);
  /**
   * Claim `id` is in, holding `recorded`: reported once (reportPaymentClaimIn), with the amount and method on file. Then the
   * page closes the form and shows the claim.
   */
  const claimIsIn = (
    id: string,
    recorded: Pick<PaymentSubmission, "status" | "paid_amount" | "payment_type">,
    earlierProof: boolean,
  ) => {
    reportPaymentClaimIn(id, recorded, earlierProof, {
      hostId: host_id,
      gameId: game_id,
      gameTitle: game_title,
      typeName: paymentTypeMeta(recorded.payment_type ?? method.payment_type).name,
    });
    try {
      window.sessionStorage.removeItem(resumeKey);
    } catch {
      /* ignore */
    }
    // Paying a host directly and sending the proof is how a spot is asked for on a paid game with no approval
    // step: it counts as a first success for the Home Screen and alerts offer, like a request to join.
    recordFirstSuccess(viewerId);
    onSubmitted();
  };
  // One claim id per proof: a re-send uses it, so the primary key allows one row (usePaymentClaimSend). A claim whose
  // outcome was unknown and that the page then lists is in, as what is on file.
  const claim = usePaymentClaimSend({
    viewerId,
    gameId: game_id,
    listed: submissions,
    onListed: (listed) => {
      const sent = proofSentUnder.get(listed.id);
      claimIsIn(listed.id, listed, sent !== undefined && !claimMatchesProof(listed, sent));
    },
  });
  const submitting = claim.phase === "sending";
  const [opened, setOpened] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.sessionStorage.getItem(resumeKey) === "1";
    } catch {
      return false;
    }
  });
  const [returned, setReturned] = useState(false);
  const proofRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Scroll the proof form into view and focus the screenshot picker so the
  // user lands on the next action without hunting for it.
  const resumeAtProof = useCallback(() => {
    proofRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    // Delay focus until after the smooth scroll settles.
    window.setTimeout(() => {
      fileInputRef.current?.focus({ preventScroll: true });
    }, 400);
  }, []);

  const handleOpenExternal = () => {
    setOpened(true);
    markExternalPaymentOpened(game_id, method.id);
    if (deepLink.url) launchExternalPayment(deepLink.url, deepLink.copyText);
    // Give the new tab a beat to open, then scroll the proof form into view
    // so the user sees the return steps as soon as they come back.
    window.setTimeout(resumeAtProof, 300);
  };

  // Auto-resume when the user comes back to this tab after paying externally.
  // Fires on tab focus, page-visibility change, and pageshow (mobile
  // back/forward cache). Guarded on `opened` so it only triggers post-tap.
  useEffect(() => {
    if (!opened) return;
    let didResume = false;
    const trigger = () => {
      if (didResume) return;
      didResume = true;
      setReturned(true);
      resumeAtProof();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") trigger();
    };
    const onPageShow = () => trigger();
    window.addEventListener("focus", trigger);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("focus", trigger);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [opened, resumeAtProof]);

  // Revoke object URL previews on unmount / replacement to avoid leaks.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      if (uploadTickRef.current !== null) window.clearInterval(uploadTickRef.current);
    };
  }, [previewUrl]);

  const stopProgressTick = () => {
    if (uploadTickRef.current !== null) {
      window.clearInterval(uploadTickRef.current);
      uploadTickRef.current = null;
    }
  };

  // The Storage JS client doesn't surface XHR progress events, so we
  // animate a determinate-looking bar toward 90% while the request is in
  // flight, then snap to 100% on success. This gives clear feedback that
  // something is happening for large image/video proofs.
  const startProgressTick = () => {
    stopProgressTick();
    setUploadProgress(5);
    uploadTickRef.current = window.setInterval(() => {
      setUploadProgress((p) => (p >= 90 ? p : p + Math.max(1, (90 - p) * 0.08)));
    }, 250);
  };

  const uploadFile = useCallback(async (f: File) => {
    setUploadState("uploading");
    setUploadError(null);
    startProgressTick();
    try {
      const path = await uploadProofScreenshot(f);
      stopProgressTick();
      setUploadProgress(100);
      setUploadedPath(path);
      setUploadState("success");
      toast.success("Proof uploaded — ready to submit.");
    } catch (err: unknown) {
      stopProgressTick();
      setUploadProgress(0);
      setUploadedPath(null);
      setUploadState("error");
      // uploadProofScreenshot refuses a file that isn't a JPG, PNG or WEBP under 8 MB with its own sentence (pickFile
      // lets videos and larger files through); say that. Its G3 refusal (location data could not be removed) is
      // shown as it is too. Anything else is a storage or network failure (WP 4.0).
      const invalid = validateImageMeta({ mime: f.type, bytes: f.size });
      const msg = invalid
        ? `${invalid}.`
        : imageUploadErrorMessage(
            err,
            "Couldn't upload your proof. Check your connection and try again.",
          );
      setUploadError(msg);
      toast.error(msg);
    }
  }, []);

  const pickFile = (f: File | null) => {
    if (!f) return;
    // Validate type + size client-side before we hit the network.
    const isImage = f.type.startsWith("image/");
    const isVideo = f.type.startsWith("video/");
    if (!isImage && !isVideo) {
      toast.error("Choose an image or video file.");
      return;
    }
    if (f.size > MAX_UPLOAD_BYTES) {
      toast.error(`File is too large (${(f.size / (1024 * 1024)).toFixed(1)} MB). Max is 20 MB.`);
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(f);
    setPreviewUrl(isImage ? URL.createObjectURL(f) : null);
    void uploadFile(f);
  };

  const retryUpload = () => {
    if (file) void uploadFile(file);
  };

  const clearProof = () => {
    stopProgressTick();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(null);
    setPreviewUrl(null);
    setUploadedPath(null);
    setUploadState("idle");
    setUploadError(null);
    setUploadProgress(0);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const submitProof = async () => {
    if (claim.phase === "sending" || claim.phase === "sent") return;

    const parsed = proofSchema.safeParse({
      paidAmount,
      paidAt,
      transactionRef: ref,
      notes,
    });
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (typeof key === "string" && !fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      setErrors(fieldErrors);
      setDetailsOpen(true);
      toast.error("Please fix the highlighted fields.");
      return;
    }
    setErrors({});

    // Block submit while the upload is in flight or has failed. Users can
    // retry or clear the file — but we don't quietly re-upload here.
    if (uploadState === "uploading") {
      toast.error("Wait for the upload to finish before submitting.");
      return;
    }
    if (file && uploadState === "error") {
      toast.error("Retry the upload or remove the file, then submit again.");
      return;
    }

    // Never hangs and never sends a second claim (createPaymentSubmission, usePaymentClaimSend): a refusal is a toast,
    // an unknown outcome is the line under the button, and the next tap sends the same claim again. A claim already in
    // (an earlier send of it landed) is reported as what is on file, not as this form's values.
    const result = await claim.send(async (attempt) => {
      let path: string | null = uploadedPath;
      // Fallback: user attached a file but it hasn't been uploaded (unlikely
      // in the normal flow — pickFile auto-uploads). Upload now inline, and
      // keep the path so a second send of this claim does not upload again.
      if (file && !path) {
        path = await uploadProofScreenshot(file);
        setUploadedPath(path);
      }
      // Store paid_at at local noon so a date-only value doesn't shift a day in UTC.
      const paidAtIso = new Date(`${parsed.data.paidAt}T12:00:00`).toISOString();
      const proof = {
        game_id,
        host_id,
        payment_method_id: method.id,
        payment_type: method.payment_type,
        screenshot_path: path,
        transaction_reference: parsed.data.transactionRef || null,
        paid_amount: Number(parsed.data.paidAmount),
        paid_at: paidAtIso,
        notes: parsed.data.notes || null,
      };
      proofSentUnder.set(attempt.id, proof);
      return { proof, outcome: await createPaymentSubmission(proof, attempt) };
    });
    // Unknown (the line under the button), or listed meanwhile (handled as the page's listing: claimIsIn).
    if (!result || result.kind === "unconfirmed" || result.kind === "listed") return;
    if (result.kind === "refused") {
      toast.error(paymentSubmissionErrorMessage(result.error));
      return;
    }
    const { proof, outcome } = result.value;
    if (outcome.kind === "found") {
      claimIsIn(result.id, outcome.claim, !claimMatchesProof(outcome.claim, proof));
    } else {
      claimIsIn(
        result.id,
        { status: "pending", paid_amount: proof.paid_amount, payment_type: proof.payment_type },
        false,
      );
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitProof();
  };

  return (
    <div className="space-y-3">
      <div className="rounded-2xl border border-lime/30 bg-surface p-4">
        <div className="flex items-center gap-3 mb-3">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-secondary text-lg">
            {meta.emoji}
          </div>
          <div>
            <div className="font-bold text-sm">{meta.name}</div>
            <div className="text-xs text-muted-foreground">Send directly to host</div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label={`Close ${meta.name}`}
            className="ml-auto text-muted-foreground disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {method.username && <Field label="Send to" value={method.username} />}
        {method.contact_info && <Field label="Contact" value={method.contact_info} />}
        {deepLink.url && (
          <button
            type="button"
            onClick={handleOpenExternal}
            aria-label={`Open ${meta.name} in a new tab to pay the host`}
            className="mt-2 flex items-center justify-center gap-2 w-full rounded-xl bg-lime-gradient py-3 text-sm font-bold text-primary-foreground"
          >
            <ExternalLink className="h-4 w-4" /> Pay {feeLabel(fee)} in {meta.name}
          </button>
        )}
        {(method.instructions || extraInstructions) && (
          <div className="mt-3 rounded-xl bg-background p-3 text-xs text-muted-foreground space-y-1">
            {method.instructions && <p>{method.instructions}</p>}
            {extraInstructions && <p>{extraInstructions}</p>}
          </div>
        )}

        <div className="mt-3 rounded-xl border border-border bg-background p-3 text-xs">
          <div className="font-bold uppercase tracking-wider text-muted-foreground mb-2">
            How to pay
          </div>
          <ol className="list-decimal pl-4 space-y-1 text-foreground/90">
            {deepLink.url ? (
              <li>
                Tap <span className="font-semibold">Open {meta.name} to pay</span> above — it opens
                in a new tab.
              </li>
            ) : (
              <li>
                Open {meta.name} and send the fee to{" "}
                <span className="font-semibold">{method.username || method.contact_info}</span>.
              </li>
            )}
            <li>Complete the payment inside {meta.name}.</li>
            <li>Screenshot the confirmation screen.</li>
            <li>
              Come back to this tab and upload the screenshot below, then tap{" "}
              <span className="font-semibold">I have paid</span>.
            </li>
          </ol>
        </div>
      </div>

      {opened && (
        <div
          role="status"
          aria-live="assertive"
          data-testid="return-from-payment-callout"
          data-returned={returned ? "1" : "0"}
          className={`rounded-2xl border p-3 text-xs transition-colors ${
            returned
              ? "border-lime/60 bg-lime/15 shadow-[0_0_0_2px_rgba(163,230,53,0.2)]"
              : "border-lime/40 bg-lime/10"
          }`}
        >
          <div className="font-bold text-lime mb-0.5">
            {returned ? "Welcome back — upload your screenshot" : "Paying in a new tab…"}
          </div>
          <p className="text-muted-foreground">
            {returned
              ? "You're on the proof step. Add your screenshot below and tap I have paid."
              : "Finish the payment, screenshot the confirmation, then come back here."}
          </p>
        </div>
      )}

      <form
        ref={proofRef}
        onSubmit={submit}
        className="rounded-2xl border border-border bg-surface p-4 space-y-3"
      >
        <h3 className="section-eyebrow text-muted-foreground">I have paid — submit proof</h3>
        <ProofUploader
          file={file}
          previewUrl={previewUrl}
          uploadState={uploadState}
          uploadProgress={uploadProgress}
          uploadError={uploadError}
          fileInputRef={fileInputRef}
          onPick={pickFile}
          onRetry={retryUpload}
          onClear={clearProof}
          maxBytes={MAX_UPLOAD_BYTES}
        />
        <details
          open={detailsOpen}
          onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
          className="rounded-xl border border-border bg-background/40 p-3"
        >
          <summary className="cursor-pointer text-xs font-semibold">
            {fee && fee > 0
              ? `Add details (paid $${paidAmount || fee}, optional)`
              : "Payment details"}
          </summary>
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  htmlFor="paid-amount"
                  className="block micro-label text-muted-foreground mb-1"
                >
                  Amount paid *
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                    $
                  </span>
                  <input
                    id="paid-amount"
                    type="text"
                    inputMode="decimal"
                    value={paidAmount}
                    onChange={(e) => setPaidAmount(e.target.value)}
                    placeholder="0.00"
                    aria-invalid={!!errors.paidAmount}
                    aria-describedby={errors.paidAmount ? "paid-amount-err" : undefined}
                    className={`w-full rounded-xl border bg-background pl-6 pr-3 py-2 text-sm outline-none focus:border-lime ${
                      errors.paidAmount ? "border-coral" : "border-border"
                    }`}
                  />
                </div>
                {errors.paidAmount && (
                  <p id="paid-amount-err" className="mt-1 text-[11px] text-coral">
                    {errors.paidAmount}
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="paid-at" className="block micro-label text-muted-foreground mb-1">
                  Payment date *
                </label>
                <input
                  id="paid-at"
                  type="date"
                  value={paidAt}
                  max={toLocalDateInputValue(new Date())}
                  onChange={(e) => setPaidAt(e.target.value)}
                  aria-invalid={!!errors.paidAt}
                  aria-describedby={errors.paidAt ? "paid-at-err" : undefined}
                  className={`w-full rounded-xl border bg-background px-3 py-2 text-sm outline-none focus:border-lime ${
                    errors.paidAt ? "border-coral" : "border-border"
                  }`}
                />
                {errors.paidAt && (
                  <p id="paid-at-err" className="mt-1 text-[11px] text-coral">
                    {errors.paidAt}
                  </p>
                )}
              </div>
            </div>
            <div>
              <input
                value={ref}
                onChange={(e) => setRef(e.target.value)}
                placeholder="Transaction ID (optional)"
                maxLength={120}
                aria-invalid={!!errors.transactionRef}
                aria-describedby={errors.transactionRef ? "tx-ref-err" : undefined}
                className={`w-full rounded-xl border bg-background px-3 py-2 text-sm outline-none focus:border-lime ${
                  errors.transactionRef ? "border-coral" : "border-border"
                }`}
              />
              {errors.transactionRef && (
                <p id="tx-ref-err" className="mt-1 text-[11px] text-coral">
                  {errors.transactionRef}
                </p>
              )}
            </div>
            <div>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                maxLength={500}
                placeholder="Notes for host (optional)"
                aria-invalid={!!errors.notes}
                aria-describedby={errors.notes ? "notes-err" : undefined}
                className={`w-full rounded-xl border bg-background px-3 py-2 text-sm outline-none focus:border-lime resize-none ${
                  errors.notes ? "border-coral" : "border-border"
                }`}
              />
              {errors.notes && (
                <p id="notes-err" className="mt-1 text-[11px] text-coral">
                  {errors.notes}
                </p>
              )}
            </div>
          </div>
        </details>
        <label className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          <input
            type="checkbox"
            checked={acceptedRefundTerms}
            onChange={(e) => setAcceptedRefundTerms(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-lime"
          />
          <span>{refundTerms}</span>
        </label>
        <PrimaryCTA
          type="button"
          onClick={() => void submitProof()}
          disabled={
            uploadState === "uploading" ||
            submitting ||
            claim.phase === "sent" ||
            !acceptedRefundTerms
          }
          icon={<ShieldCheck className="h-4 w-4" />}
        >
          {submitting
            ? "Submitting…"
            : claim.phase === "sent"
              ? "Submitted"
              : uploadState === "uploading"
                ? "Uploading proof…"
                : "I have paid"}
        </PrimaryCTA>
        {claim.slow && (
          <p
            role="status"
            data-testid="pay-claim-slow"
            className="text-center text-xs text-muted-foreground"
          >
            {PAYMENT_CLAIM_SLOW_MESSAGE}
          </p>
        )}
        {claim.phase === "unconfirmed" && (
          <p
            role="alert"
            data-testid="pay-claim-unconfirmed"
            className="text-center text-xs text-coral"
          >
            {PAYMENT_CLAIM_UNCONFIRMED_MESSAGE}
          </p>
        )}
      </form>
      <div className="flex justify-center pt-1">
        <LeaveFlowButton
          gameId={game_id}
          gameTitle={game_title}
          variant="link"
          navigateTo={`/games/${game_id}`}
        />
      </div>
    </div>
  );
}

function ProofUploader({
  file,
  previewUrl,
  uploadState,
  uploadProgress,
  uploadError,
  fileInputRef,
  onPick,
  onRetry,
  onClear,
  maxBytes,
}: {
  file: File | null;
  previewUrl: string | null;
  uploadState: "idle" | "uploading" | "success" | "error";
  uploadProgress: number;
  uploadError: string | null;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onPick: (f: File | null) => void;
  onRetry: () => void;
  onClear: () => void;
  maxBytes: number;
}) {
  const openPicker = () => fileInputRef.current?.click();
  const isVideo = !!file?.type.startsWith("video/");
  const sizeMb = file ? (file.size / (1024 * 1024)).toFixed(1) : null;

  return (
    <div
      className={`rounded-xl border p-3 text-xs ${
        uploadState === "error"
          ? "border-coral/50 bg-coral/5"
          : uploadState === "success"
            ? "border-lime/50 bg-lime/5"
            : "border-dashed border-border bg-background"
      }`}
      data-testid="proof-uploader"
      data-upload-state={uploadState}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*"
        capture="environment"
        onChange={(e) => {
          onPick(e.target.files?.[0] ?? null);
          // Allow re-picking the same file after clear/retry.
          if (e.target) e.target.value = "";
        }}
        className="hidden"
      />

      {!file ? (
        <button
          type="button"
          onClick={openPicker}
          className="flex w-full items-center gap-3 text-left"
        >
          <span className="grid h-9 w-9 place-items-center rounded-lg bg-secondary text-lime">
            <Upload className="h-4 w-4" />
          </span>
          <span className="flex-1">
            <span className="block font-semibold text-foreground">
              Upload proof (image or video)
            </span>
            <span className="block text-[11px] text-muted-foreground">
              Screenshot or short clip · max {Math.round(maxBytes / (1024 * 1024))} MB
            </span>
          </span>
        </button>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt="Payment proof preview"
                className="h-12 w-12 rounded-lg object-cover border border-border"
              />
            ) : (
              <span className="grid h-12 w-12 place-items-center rounded-lg bg-secondary text-lime">
                {isVideo ? <Film className="h-5 w-5" /> : <ImageIcon className="h-5 w-5" />}
              </span>
            )}
            <div className="flex-1 min-w-0">
              <div className="truncate font-semibold text-foreground">{file.name}</div>
              <div className="text-[11px] text-muted-foreground">
                {isVideo ? "Video" : "Image"} · {sizeMb} MB
                {uploadState === "success" && <span className="ml-1 text-lime">· Uploaded</span>}
                {uploadState === "uploading" && (
                  <span className="ml-1 text-muted-foreground">· Uploading…</span>
                )}
                {uploadState === "error" && (
                  <span className="ml-1 text-coral">· Upload failed</span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1">
              {uploadState === "error" && (
                <button
                  type="button"
                  onClick={onRetry}
                  aria-label="Retry upload"
                  className="inline-flex items-center gap-1 rounded-full bg-lime-gradient px-2.5 py-1 text-[11px] font-bold text-primary-foreground"
                >
                  <RotateCw className="h-3 w-3" /> Retry
                </button>
              )}
              <button
                type="button"
                onClick={openPicker}
                aria-label="Choose a different file"
                disabled={uploadState === "uploading"}
                className="rounded-full border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground disabled:opacity-50"
              >
                Replace
              </button>
              <button
                type="button"
                onClick={onClear}
                aria-label="Remove file"
                disabled={uploadState === "uploading"}
                className="grid h-6 w-6 place-items-center rounded-full text-muted-foreground hover:text-coral disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {(uploadState === "uploading" || uploadState === "success") && (
            <div className="space-y-1">
              <div
                className="h-1.5 w-full overflow-hidden rounded-full bg-border/60"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(uploadProgress)}
                aria-label="Upload progress"
              >
                <div
                  className={`h-full transition-[width] duration-200 ${
                    uploadState === "success" ? "bg-lime" : "bg-lime/80"
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, uploadProgress))}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span>{Math.round(uploadProgress)}%</span>
                <span>{uploadState === "success" ? "Ready to submit" : "Keep this tab open"}</span>
              </div>
            </div>
          )}

          {uploadState === "error" && (
            <div
              role="alert"
              className="rounded-lg border border-coral/40 bg-coral/10 p-2 text-[11px] text-coral"
            >
              <div className="font-bold mb-0.5 flex items-center gap-1">
                <AlertCircle className="h-3 w-3" /> Upload didn't finish
              </div>
              <p className="text-coral/90">
                {uploadError || "Something went wrong."} Tap{" "}
                <span className="font-semibold">Retry</span> to try again, or{" "}
                <span className="font-semibold">Replace</span> to pick a different file.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-xl bg-background px-3 py-2 mb-1.5">
      <span className="micro-label text-muted-foreground">{label}</span>
      <span className="text-sm font-semibold truncate">{value}</span>
    </div>
  );
}

function PayFlowPillHeader({ gameId }: { gameId: string }) {
  const { status, onRoster } = useMyFlowStatus(gameId);
  if (status === "none") return null;
  return <PlayerFlowPill status={status} onRoster={onRoster} />;
}

function PayFlowStepper({ gameId }: { gameId: string }) {
  const { status } = useMyFlowStatus(gameId);
  if (status === "none" || status === "rejected") return null;
  const currentIdx = FLOW_STEPS.indexOf(
    status === "confirmed"
      ? "payment_verified"
      : status === "payment_rejected"
        ? "payment_pending"
        : status,
  );
  return (
    <ol
      className="flex items-center gap-1 rounded-2xl border border-border bg-surface px-2 py-2 text-[10px] font-semibold overflow-x-auto"
      aria-label="Join flow progress"
      data-testid="pay-flow-stepper"
    >
      {FLOW_STEPS.map((step, i) => {
        const done = i < currentIdx;
        const active = i === currentIdx;
        const tone = done
          ? "border-lime/40 bg-lime/15 text-lime"
          : active
            ? "border-coral/50 bg-coral/10 text-coral"
            : "border-border bg-transparent text-muted-foreground";
        return (
          <li key={step} className="flex items-center gap-1 shrink-0">
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${tone}`}
              aria-current={active ? "step" : undefined}
            >
              {FLOW_META[step].short}
            </span>
            {i < FLOW_STEPS.length - 1 && (
              <span className={`h-px w-3 ${done ? "bg-lime/40" : "bg-border"}`} aria-hidden />
            )}
          </li>
        );
      })}
    </ol>
  );
}

function PayApprovalIndicator({
  gameId,
  isPaid,
  requiresApproval,
}: {
  gameId: string;
  isPaid: boolean;
  requiresApproval: boolean;
}) {
  const { status, onRoster } = useMyFlowStatus(gameId);
  if (!requiresApproval) return null;
  // Nothing to show before the viewer has any relationship to the game.
  if (status === "none") return null;

  const paid: Partial<
    Record<
      typeof status,
      { label: string; tone: "warn" | "info" | "ok" | "bad"; icon: "clock" | "shield" | "x" }
    >
  > = {
    requested: { label: "Waiting for host to approve you", tone: "warn", icon: "clock" },
    payment_pending: {
      label: "Approved · Pay host directly to lock your spot",
      tone: "warn",
      icon: "clock",
    },
    payment_submitted: {
      label: "Proof sent · Awaiting host confirmation",
      tone: "info",
      icon: "clock",
    },
    payment_rejected: {
      label: "Payment declined by host · Resubmit proof or message host",
      tone: "bad",
      icon: "x",
    },
    // "You're in" only when the same answer found the player on the roster.
    payment_verified: {
      label: verifiedStatusLine(onRoster),
      tone: "ok",
      icon: "shield",
    },
    confirmed: { label: "You're in! Payment confirmed", tone: "ok", icon: "shield" },
    rejected: { label: "Request declined", tone: "bad", icon: "x" },
  };

  const free: Partial<
    Record<
      typeof status,
      { label: string; tone: "warn" | "ok" | "bad"; icon: "clock" | "shield" | "x" }
    >
  > = {
    requested: { label: "Waiting for host to approve you", tone: "warn", icon: "clock" },
    confirmed: { label: "Approved — see you at the game", tone: "ok", icon: "shield" },
    rejected: { label: "Request declined", tone: "bad", icon: "x" },
  };

  const entry = (isPaid ? paid : free)[status];
  if (!entry) return null;

  const toneClass =
    entry.tone === "ok"
      ? "border-lime/40 bg-lime/10 text-lime"
      : entry.tone === "warn"
        ? "border-coral/40 bg-coral/10 text-coral"
        : entry.tone === "info"
          ? "border-lime/30 bg-lime/5 text-lime"
          : "border-destructive/50 bg-destructive/10 text-destructive";

  const Icon = entry.icon === "shield" ? ShieldCheck : entry.icon === "x" ? X : Clock;

  return (
    <div
      data-testid="approval-status-indicator"
      data-status={status}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-bold ${toneClass}`}
    >
      <Icon
        className={`h-3.5 w-3.5 ${entry.icon === "clock" && entry.tone === "warn" ? "animate-pulse" : ""}`}
        aria-hidden="true"
      />
      <span>{entry.label}</span>
    </div>
  );
}
