import { VenueHostedAt } from "@/components/venue/VenueBadge";
import { useAuthSearchHere } from "@/lib/auth-return";
import { BackButton } from "@/components/layout/BackButton";
import { ListingVisibilityToggle } from "@/components/listings/ListingVisibilityToggle";
import { RosterRecruitPanel } from "@/components/players/RosterRecruitPanel";
import { createFileRoute, Link, useLocation, useNavigate } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { AuthRedirectSkeleton } from "@/components/AuthRedirectSkeleton";
import { PublicGamePreview } from "@/components/games/PublicGamePreview";
import { emailLocalPart } from "@/lib/managed-children";
import { Navigation } from "lucide-react";
import { OpenInMaps } from "@/components/OpenInMaps";
import { GameDayActionSheet } from "@/components/games/GameDayActionSheet";
import { describeMessagingError } from "@/lib/minor-messaging";
import { RouteFallback, FALLBACK_ACTION_CLASS } from "@/components/layout/RouteFallback";
import { trackEvent, trackTaskError } from "@/lib/analytics";
import { recordFirstSuccess } from "@/lib/install-offer-store";
import { getPublicGameSeo } from "@/lib/city-pages.functions";
import { gamePageHead, loadGameSeoWithin } from "@/lib/game-head";
import { motion, AnimatePresence } from "framer-motion";
import {
  Share2,
  Clock,
  MessageCircle,
  Star,
  Check,
  Wallet,
  X as XIcon,
  Pencil,
  Play,
  Lock,
  Unlock,
  Trash2,
  Flag,
  Ban,
  UserCheck,
  UserX,
  Loader2,
} from "lucide-react";
import { ReportDialog } from "@/components/ReportDialog";
import { RiskAcknowledgmentDialog } from "@/components/safety/RiskAcknowledgmentDialog";
import { HostSeesNameNotice } from "@/components/profile/SeenAsNotice";
import { joinButtonAsksHost } from "@/lib/join-asks-host";
import { JoinGameDialog } from "@/components/game-detail/JoinGameDialog";
import { isFreeInstantJoin, joinOutcome, joinTapRoute, recordAckThenJoin } from "@/lib/join-dialog";
import { JOIN_REQUEST_OWN_TEXT } from "@/lib/join-request-text";
import { needsRiskAcknowledgment, RISK_ACKNOWLEDGMENT } from "@/lib/safety";
import { recordSafetyAck, useSafetyAck } from "@/lib/safety-acks";
import { planRiskAckTap, riskAckReadFrom, settleRiskAckTap } from "@/lib/risk-ack-tap";
import { createLocalWriteGuard } from "@/lib/local-write-guard";
import { claimLocalWrite, claimNewestRead, newReadOrder } from "@/lib/read-order";
import { useEditorSettingsRead } from "@/hooks/use-editor-settings-read";
import { markReviewed, undoReview } from "@/lib/optimistic-review";
import { removePlayerRows, undoRemoval, type RemovedRow } from "@/lib/optimistic-removal";
import {
  GAME_FULL_MESSAGE,
  INVITE_EXPIRED_MESSAGE,
  INVITE_TAMPERED_MESSAGE,
  NO_REQUEST_HOST_MESSAGE,
  inviteLinkExpired,
  joinPreflightRefusal,
  joinTapStep,
  type JoinPreflightInput,
  type JoinRefusal,
} from "@/lib/join-preflight";
import { ShieldAlert } from "lucide-react";
import { GAMES, SPORTS } from "@/lib/sample-data";
import {
  ageGateMessage,
  ageGateState,
  ageRequirementLabel,
  hasAgeRequirement,
} from "@/lib/game-age";
import { useMyAge } from "@/lib/use-my-age";
import { gameEndsAt } from "@/lib/game-time";
import { formatGameWhenRange } from "@/lib/game-when-range";
import {
  SPOT_LABEL,
  hasPlace,
  joiningWords,
  leaveWords,
  placeInFull,
  playingWords,
  priceWords,
  summaryView,
  viewerSpot,
  type GameFacts,
} from "@/lib/game-summary";
import { GameSummary, GameSummaryLines } from "@/components/game-detail/GameSummary";
import { useReturnFocus } from "@/hooks/use-return-focus";
import { useRosterNews } from "@/hooks/use-roster-news";
import { AddToCalendarButton } from "@/components/datetime/AddToCalendarButton";
import { GameReminderSettings } from "@/components/GameReminderSettings";
import { startMyGameReminders } from "@/lib/game-reminders";
import { ReviewsSection } from "@/components/ReviewsSection";
import { SpotsPill } from "@/components/SpotsPill";
import { UserAvatar, UserAvatarById } from "@/components/UserAvatar";
import { computeReputation } from "@/lib/reviews";
import { useReviewsFor } from "@/lib/reviews-db";
import { GamePolicySummary } from "@/components/games/GamePolicySummary";
import { HostTrustPanel } from "@/components/games/HostTrustPanel";
import {
  cancelGame,
  completeGame,
  markAttendance,
  useHostAttendanceStats,
} from "@/lib/game-lifecycle";
import { resolveGameStatus, GAME_STATUS_TONE_CLASS, joinGateErrorMessage } from "@/lib/game-status";
import { errorCode, errorText, knownErrorMessage, userErrorMessage } from "@/lib/user-error";
import { viewerGamePolicy, type GamePolicy, type HostTrust } from "@/lib/game-policy";
import { ReputationBadge } from "@/components/ReputationBadge";
import { joinGame, leaveGame, useIsJoined } from "@/lib/games-store";
import { useLiveParticipantCount } from "@/lib/game-participants-store";
import { useLiveParticipants } from "@/lib/game-roster";
import { rosterPlaceholderCount } from "@/lib/roster-placeholders";
import { hostRosterView } from "@/lib/roster-count";
import { useGameRealtimeChannels } from "@/lib/game-realtime";
import { useGameWaitlist, joinWaitlist, leaveWaitlist } from "@/lib/waitlist-store";
import { WaitlistManager, WaitlistStatusPill } from "@/components/WaitlistManager";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { toast } from "sonner";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteMyPendingSubmission,
  createJoinRequest,
  cancelMyJoinRequest,
  withdrawMyApprovedJoinRequest,
  hostRemoveParticipant,
  listHostJoinRequests,
  joinResubmitCooldownRemainingMs,
  joinResubmitCapReached,
  JOIN_RESUBMIT_MAX_ATTEMPTS,
  type GamePaymentSettings,
  type PaymentSubmission,
  type JoinRequest,
} from "@/lib/payments";
import { loadGameViewerStatus } from "@/lib/game-viewer-status";
import {
  formatHoldRemaining,
  holdExpiresAt,
  holdsReleaseUntil,
  useNow,
  usePaymentHoldSweep,
} from "@/lib/payment-hold";
import { shouldTriggerLeaveBranch } from "@/lib/leave-branch";
import { refreshMyFlowStatus, useMyFlowStatus, verifiedStatusLine } from "@/lib/game-flow-status";
import { PlayerFlowPill } from "@/components/PlayerFlowPill";
import { LeaveFlowButton } from "@/components/LeaveFlowButton";
import { useHasActiveGuardian } from "@/lib/use-has-guardian";
import { hostTeamLink, useGameHost } from "@/lib/game-host-team";
import { useJoinGuardianNeeds } from "@/hooks/use-join-guardian-needs";
import { joinWait, playerWaitCopy } from "@/lib/join-guardian-status";
import { refundTermsDisplay } from "@/lib/refund-policy";
import { useGameJoinPolicy } from "@/hooks/use-game-join-policy";
import { useHostedGameLookup } from "@/hooks/use-hosted-game-lookup";
import { useGameRefundTerms } from "@/hooks/use-game-refund-terms";
import { useGamePaymentTerms } from "@/hooks/use-game-payment-terms";
import { payTermsView } from "@/lib/pay-entry-gate";
import {
  CANCEL_CUTOFF_PRESETS,
  cancelPolicyNote,
  isLateCancel,
  lateCancelWarning,
  normalizeCutoff,
} from "@/lib/cancel-window";
import { PaymentRequiredBanner } from "@/components/PaymentRequiredBanner";
import { HostPaymentsPanel, PlayerPaymentsPanel } from "@/components/GamePaymentsPanel";
import { PostEngagement } from "@/components/PostEngagement";
import { GameDistance } from "@/components/GameDistance";
import { SeriesSessionsStrip } from "@/components/SeriesSessionsStrip";
import { ShareSheet } from "@/components/ShareSheet";
import { buildGameShare } from "@/lib/social-share";
import { useHostedGames, updateHostedGame, deleteHostedGame } from "@/lib/hosted-games-store";
import { useHostSettingSave } from "@/lib/host-game-controls";
import { formatSkillValue } from "@/lib/sport-levels";
import type { Game } from "@/lib/sample-data";
import { useQueryClient } from "@tanstack/react-query";
import { ErrorState } from "@/components/ui/error-state";
import { invalidateGameRemovals } from "@/lib/game-removals-query";
import { useJoinGate, SIGNUP_CUTOFF_PRESETS, cutoffAmountLabel } from "@/lib/live-status";
import type { JoinGate } from "@/lib/live-status";
import { JoinBlockedReason } from "@/components/JoinBlockedReason";
import { useAuth } from "@/hooks/use-auth";
import { useParentMode } from "@/hooks/use-parent-mode";
import { useMyChildStatus } from "@/lib/child-safety";
import { useAreaOrigin } from "@/hooks/use-area-origin";
import { useMyProfile } from "@/lib/user-prefs-store";
import { getOrCreateDirectConversation } from "@/lib/messages";
import { createNotification } from "@/lib/notifications";
import { supabase } from "@/integrations/supabase/client";
import { MediaImage } from "@/components/MediaImage";
import { useCanReview } from "@/lib/transactions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, formatCooldownLabel, hostReviewId } from "@/components/game-detail/GameDetailBits";
import type { RosterEntry } from "@/components/game-detail/game-roster-entry";
import { EditGameModal } from "@/components/game-detail/EditGameModal";
import { RosterPlayerRow } from "@/components/game-detail/RosterPlayerRow";
import { HostRequestRow, HostPendingChip } from "@/components/game-detail/HostRequestRows";
import { AskLimitedPlayersSection } from "@/components/game-detail/AskLimitedPlayersSection";
import { GamePaymentTerms } from "@/components/game-detail/GameInfoSections";
import { GameHostSection } from "@/components/game-detail/GameHostSection";
import { GamePlayersSection } from "@/components/game-detail/GamePlayersSection";
import { GameApprovalBanner } from "@/components/game-detail/GameApprovalBanner";
import { GameRemovedBanner } from "@/components/game-detail/GameRemovedBanner";
import {
  REMOVED_ASK_LABEL,
  removedAskNotice,
  removedFlowStatus,
  viewerJoinFlags,
  viewerRemoved,
  viewerRequiresApproval,
} from "@/lib/host-removal";
import { GameInviteBanner } from "@/components/game-detail/GameInviteBanner";
import { pluralize } from "@/lib/pluralize";
import { GameInvitesPanel } from "@/components/game-detail/GameInvitesPanel";
import {
  gameTakesNoPayment,
  payHostLinkShown,
  unpaidOnGameTakingNoPayment,
} from "@/lib/pay-entry-gate";
import {
  ASK_PARENT_AGAIN_LABEL,
  ASK_PARENT_LABEL,
  asksParent,
  guardedOpenCopy,
  guardedOpenStep,
  guardianOnlyJoin,
  guardianOnlyRequestKey,
} from "@/lib/guarded-open-join";
import { clearOfHelpLauncher } from "@/lib/support/launcher-clearance";
import { HashScrollTarget } from "@/components/game-detail/HashScrollTarget";

const emojiBySport: Record<string, string> = Object.fromEntries(
  SPORTS.map((s) => [s.name, s.emoji]),
);

export const Route = createFileRoute("/games/$gameId/")({
  // A new game is a new page. Without this the router reuses GameDetail when
  // only gameId changes, and per-game state (the viewer's request, the status
  // read guards, an open write's late answer) would carry over to the next game.
  remountDeps: ({ params }) => params.gameId,
  validateSearch: (search: Record<string, unknown>) => {
    const out: {
      invite?: true;
      from?: string;
      /** WP 2.0: the server-side invitation (game_invites.id) the notification links to. */
      inv?: string;
      exp?: number;
      expInvalid?: true;
      tab?: "overview" | "payments";
      modal?: "reviews" | "positions" | "edit";
    } = {};
    if (search.invite === "1" || search.invite === 1 || search.invite === true) out.invite = true;
    if (typeof search.from === "string" && search.from.length > 0) out.from = search.from;
    if (typeof search.inv === "string" && /^[0-9a-f-]{36}$/i.test(search.inv)) out.inv = search.inv;
    const rawExp = search.exp;
    if (rawExp !== undefined && rawExp !== null && rawExp !== "") {
      const expNum =
        typeof rawExp === "number" ? rawExp : typeof rawExp === "string" ? Number(rawExp) : NaN;
      if (Number.isFinite(expNum) && expNum > 0) out.exp = expNum;
      else out.expInvalid = true;
    }
    if (search.tab === "overview" || search.tab === "payments") out.tab = search.tab;
    if (search.modal === "reviews" || search.modal === "positions" || search.modal === "edit") {
      out.modal = search.modal;
    }
    return out;
  },

  loader: async ({ params }) => {
    // Public facts for the page head. A failed or slow read must not hold or break the page:
    // the head falls back to a generic, noindex description (loadGameSeoWithin).
    const seo = await loadGameSeoWithin(() => getPublicGameSeo({ data: { id: params.gameId } }));
    return { gameId: params.gameId, seo };
  },
  head: ({ loaderData, params }) => gamePageHead(params.gameId, loaderData?.seo ?? null),
  notFoundComponent: () => (
    <div className="min-h-dvh grid place-items-center px-6 text-center">
      <div>
        <h1 className="page-title">Game not found</h1>
        <p className="text-muted-foreground mt-2">It may have wrapped up or been cancelled.</p>
        <Link
          to="/feed"
          className="inline-block mt-5 rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground"
        >
          Back to feed
        </Link>
      </div>
    </div>
  ),
  errorComponent: ({ error, reset }) => (
    <RouteFallback
      title="Something went wrong"
      message="This game couldn't be loaded."
      error={error}
      onRetry={reset}
      action={
        <Link to="/feed" className={FALLBACK_ACTION_CLASS}>
          Back to feed
        </Link>
      }
    />
  ),
  component: GameRoute,
});

/**
 * Signed-out visitors (a shared link, a search result) get the short public
 * preview; everything else, including the join and pay actions, is the
 * signed-in page below.
 */
/** What a failed request to join (to the host, or to a parent) reads as: never the raw database text (WP 4.0). */
function joinRequestErrorMessage(e: unknown, game: { allowWaitlist?: boolean | null }): string {
  const text = errorText(e) ?? "";
  if (JOIN_REQUEST_OWN_TEXT.test(text)) return text;
  if (errorCode(e) === "BLOCKED_BY_HOST") return "You can't request a spot in this game.";
  return knownErrorMessage(e)
    ? joinGateErrorMessage(e, game)
    : userErrorMessage(e, "Couldn't send your request. Please try again.");
}

/** joinWaitlist's own sentence for a signed-out tap. */
const WAITLIST_SIGN_IN = "Sign in to join the waitlist.";
/** The game could not be loaded yet; the page keeps trying (useHostedGameLookup). */
const GAME_LOOKUP_RETRYING_MESSAGE = "Couldn't load this game yet. Trying again…";
/** A tap that raced the host's join policy (the button reads "Checking…" until it is known). */
const JOIN_POLICY_PENDING_MESSAGE =
  "Still checking this game's join settings. Try again in a moment.";

function GameRoute() {
  const { user, loading } = useAuth();
  const { seo } = Route.useLoaderData();
  const { pathname, searchStr } = useLocation();
  if (loading) return <AuthRedirectSkeleton label="Loading game…" />;
  if (!user) return <PublicGamePreview seo={seo} next={`${pathname}${searchStr}`} />;
  return <GameDetail />;
}

function GameDetail() {
  const { gameId } = Route.useLoaderData();
  const qc = useQueryClient();
  useEffect(() => {
    trackEvent("view_game", { game_id: gameId });
  }, [gameId]);
  const {
    invite: isInvite,
    from: inviteFrom,
    exp: inviteExp,
    expInvalid,
    inv: inviteId,
  } = Route.useSearch();
  const hosted = useHostedGames();
  // Whether the live list still has this game. When the host hides it the list
  // drops it (a hidden game is not in the feed), but the host and anyone who
  // joined may still open it, so that flip must trigger a lookup by id. A failed
  // lookup is retried, never taken as "Game not found" (useHostedGameLookup).
  const inLiveList = hosted.some((g) => g.id === gameId);
  const {
    remoteGame,
    lookupComplete,
    retrying: lookupRetrying,
  } = useHostedGameLookup(gameId, GAMES.some((g) => g.id === gameId) || inLiveList);
  const game = useMemo<Game | undefined>(
    () => hosted.find((g) => g.id === gameId) ?? remoteGame ?? GAMES.find((g) => g.id === gameId),
    [hosted, remoteGame, gameId],
  );
  const inviteExpired = !!isInvite && inviteLinkExpired({ exp: inviteExp, expInvalid }, game);
  const {
    invite: _iv,
    from: _fr,
    exp: _ex,
    expInvalid: _ei,
    tab: urlTab,
    modal: urlModal,
  } = Route.useSearch();
  void _iv;
  void _fr;
  void _ex;
  void _ei;
  const joined = useIsJoined(gameId);
  const liveParticipantCount = useLiveParticipantCount(gameId);
  const {
    participants: liveRoster,
    answerIds: rosterAnswerIds,
    loading: rosterLoading,
    refetch: refetchRoster,
    removeLocal: removeRosterLocal,
  } = useLiveParticipants(gameId);
  const { entries: waitlistEntries } = useGameWaitlist(gameId);
  const nav = useNavigate();
  const { user } = useAuth();
  const authSearch = useAuthSearchHere();
  const { isParentMode } = useParentMode();
  const myProfile = useMyProfile(user);
  useAreaOrigin(myProfile?.city);
  const { can: canChildFeature } = useMyChildStatus();
  const participationDecision = canChildFeature("game_participation");
  const messagingDecision = canChildFeature("direct_messaging");
  const [settings, setSettings] = useState<GamePaymentSettings | null>(null);
  // Which game and viewer `settings` was last read for. Null settings mean "this game has no settings row" only after a
  // read of them has answered; before that, or after reads that failed, they mean nothing. The host's editor saves
  // every payment setting back, so its payment fields stay closed until this (EditGameModal).
  const [settingsReadFor, setSettingsReadFor] = useState<string | null>(null);
  const settingsReadKey = game && user ? `${game.id}:${user.id}` : null;
  const settingsKnown = settingsReadKey !== null && settingsReadFor === settingsReadKey;
  const refundTerms = useGameRefundTerms(gameId, settings);
  // The full settings row is host-and-linked-only, so a prospective viewer reads
  // the host's approval setting from the public join-policy RPC instead. Until
  // that answer is in (`known`), no new join or request is offered: the button
  // reads "Checking…" rather than guessing "Request Spot".
  const joinPolicy = useGameJoinPolicy(gameId, settings);
  const publicRequiresApproval = joinPolicy.requiresApproval;
  // The entry fee, deadline and accepted apps a viewer may know before approval or payment (get_game_payment_terms;
  // payTermsView, in pay-entry-gate.ts, decides whether they are shown). Null for a viewer who reads the row.
  // Nothing is asked for the game's own host (they hold the row).
  const paymentTerms = useGamePaymentTerms(gameId, settings, {
    enabled: !!user && user.id !== game?.hostUserId,
    userId: user?.id,
  });
  const [mySubs, setMySubs] = useState<PaymentSubmission[]>([]);
  const [myReq, setMyReq] = useState<JoinRequest | null>(null);
  // The host removed the viewer from this game (public.game_removals; src/lib/host-removal.ts).
  const [removedRecorded, setRemovedRecorded] = useState(false);
  // A status read that answers after the page wrote the viewer's own rows (the
  // Request Spot tap, cancel, leave) must not put back what it read before that
  // write (src/lib/local-write-guard.ts).
  const [myReqGuard] = useState(createLocalWriteGuard);
  const [mySubsGuard] = useState(createLocalWriteGuard);
  const [hostRequests, setHostRequests] = useState<JoinRequest[]>([]);
  // The host's request list, the settings and the removal record are each replaced wholesale by
  // reads that can overlap (on mount, on a change, and on every SUBSCRIBED of the live channels),
  // so only the newest read sent may land (src/lib/read-order.ts).
  const [hostReqReads] = useState(newReadOrder);
  const [settingsReads] = useState(newReadOrder);
  const [removedReads] = useState(newReadOrder);
  const [messaging, setMessaging] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [editOpen, _setEditOpen] = useState(urlModal === "edit");
  const [requesting, setRequesting] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [positionRosterOpen, _setPositionRosterOpen] = useState(urlModal === "positions");
  const [reviewsOpen, _setReviewsOpen] = useState(urlModal === "reviews");
  const [activeTab, _setActiveTab] = useState<"overview" | "payments">(urlTab ?? "overview");
  // `flowOnRoster`: whether the answer behind myFlowStatus found the viewer on the roster. Wording only: a verified
  // payment says "You're in" only when it is true.
  const {
    status: myFlowStatus,
    settings: flowSettings,
    onRoster: flowOnRoster,
  } = useMyFlowStatus(gameId);

  // Deep-link writers: mirror UI state into the URL so refresh/share re-opens
  // the same tab or modal. Only one modal can be encoded at a time.
  const updateSearch = useCallback(
    (patch: {
      tab?: "overview" | "payments" | null;
      modal?: "reviews" | "positions" | "edit" | null;
    }) => {
      nav({
        to: "/games/$gameId",
        params: { gameId },
        search: (prev: any) => {
          const next = { ...prev };
          if ("tab" in patch) {
            if (patch.tab && patch.tab !== "overview") next.tab = patch.tab;
            else delete next.tab;
          }
          if ("modal" in patch) {
            if (patch.modal) next.modal = patch.modal;
            else delete next.modal;
          }
          return next;
        },
        replace: true,
      });
    },
    [nav, gameId],
  );
  const setActiveTab = useCallback(
    (t: "overview" | "payments") => {
      _setActiveTab(t);
      updateSearch({ tab: t });
    },
    [updateSearch],
  );
  const setEditOpen = useCallback(
    (v: boolean) => {
      _setEditOpen(v);
      updateSearch({ modal: v ? "edit" : null });
    },
    [updateSearch],
  );
  const setReviewsOpen = useCallback(
    (v: boolean) => {
      _setReviewsOpen(v);
      updateSearch({ modal: v ? "reviews" : null });
    },
    [updateSearch],
  );
  const setPositionRosterOpen = useCallback(
    (v: boolean) => {
      _setPositionRosterOpen(v);
      updateSearch({ modal: v ? "positions" : null });
    },
    [updateSearch],
  );

  // Follow URL changes (back/forward, external link updates) into state.
  useEffect(() => {
    _setActiveTab(urlTab ?? "overview");
  }, [urlTab]);
  useEffect(() => {
    _setEditOpen(urlModal === "edit");
    _setPositionRosterOpen(urlModal === "positions");
    _setReviewsOpen(urlModal === "reviews");
  }, [urlModal]);

  // The resubmit cooldown's countdown ticks inside GameApprovalBanner
  // (useResubmitCooldownMs), so this page does not re-render every second.
  const capReached = joinResubmitCapReached(myReq);
  const [reportGameOpen, setReportGameOpen] = useState(false);
  // Risk-acknowledgment gate state (physical activity safety).
  const [riskAckOpen, setRiskAckOpen] = useState(false);
  const pendingJoinPositionRef = useRef<string | null>(null);
  const {
    data: riskAckVersion,
    refetch: refetchRiskAck,
    status: riskAckStatus,
  } = useSafetyAck(gameId, "participant_risk");
  // A tap is waiting (briefly) for the acknowledgment read: the CTA says so.
  const [checkingRiskAck, setCheckingRiskAck] = useState(false);
  // The one dialog for joining a free game ("Join this game?"): the game's
  // facts plus, when it is due, the risk acknowledgment. `position` carries a
  // "Join as {position}" tap through it.
  const [joinDialog, setJoinDialog] = useState<{
    needsAck: boolean;
    position: string | null;
  } | null>(null);

  // effectiveJoined is computed below, after settings/myReq/isHost resolve.
  // Placeholder removed — see definition near line 161.
  // Ownership is locked to the original host's auth user id.
  // DB host_id (from game_payment_settings) is the source of truth; we also
  // accept the locally-stored hostUserId stamped at publish time.
  const ownsViaDb = !!(user && settings && user.id === settings.host_id);
  const ownsViaGame = !!(user && game?.hostUserId && user.id === game.hostUserId);
  const hostsThisGame = ownsViaDb || ownsViaGame;
  const isHost = hostsThisGame;
  // Says when other players join or leave while the page is open. The viewer's own join and leave, and what this host
  // does here, have their own messages.
  const { expect: expectRosterChange } = useRosterNews({
    roster: liveRoster,
    answerIds: rosterAnswerIds,
    viewerId: user?.id ?? null,
    isHost,
    maxPlayers: game?.maxPlayers ?? 0,
    over: !game || resolveGameStatus(game).terminal,
  });
  const hasGuardian = useHasActiveGuardian();
  // Host only: which requests come from a minor with a guardian, and whether the
  // guardian has approved. Refetched when a request changes. A failed read is
  // shown as one, above the requests (guardianNeeds.failed).
  const guardianNeeds = useJoinGuardianNeeds(gameId, hostRequests, isHost);
  const guardianNeedByRequest = guardianNeeds.byRequest;

  const hostReviews = useReviewsFor(hostReviewId(game));
  const hostRep = useMemo(() => computeReputation(hostReviews, "host"), [hostReviews]);
  const canReviewHost = useCanReview(hostReviewId(game));

  // Policy players must be able to read before joining. Joining and refunds use
  // the same reads as the join button and the payment terms, so a visitor who
  // cannot read the settings row sees the host's real terms, not defaults.
  const termsView = useMemo(
    () => payTermsView({ terms: paymentTerms, settingsReadable: !!settings, isHost }),
    [paymentTerms, settings, isHost],
  );
  const viewerPolicy = useMemo<GamePolicy>(
    () =>
      viewerGamePolicy({
        game,
        settings,
        requiresApproval: publicRequiresApproval,
        refundTerms,
        paymentTerms: termsView,
      }),
    [game, settings, publicRequiresApproval, refundTerms, termsView],
  );

  // Host trust: only real signals. Verification comes from the hosting team
  // profile's verified flag — never invented.
  const [hostTeamVerified, setHostTeamVerified] = useState<boolean | null>(null);
  useEffect(() => {
    const teamId = game?.teamId;
    if (!teamId) {
      setHostTeamVerified(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("teams")
        .select("verified")
        .eq("id", teamId)
        .maybeSingle();
      if (!cancelled) setHostTeamVerified(!!(data as { verified?: boolean } | null)?.verified);
    })();
    return () => {
      cancelled = true;
    };
  }, [game?.teamId]);

  // A game made on behalf of a team is hosted by that team; the person who set it
  // up is its organizer.
  const hostTeam = useGameHost(game);
  const hostAttendance = useHostAttendanceStats(game?.hostUserId ?? settings?.host_id ?? undefined);

  const hostTrust = useMemo<HostTrust>(() => {
    const hostUserId = game?.hostUserId ?? settings?.host_id ?? null;
    const gamesHosted = hostUserId ? hosted.filter((g) => g.hostUserId === hostUserId).length : 0;
    return {
      gamesHosted,
      rating: hostRep.count > 0 ? hostRep.avg : null,
      reviewCount: hostRep.count,
      // Real signal only: the share of host-marked roster spots that showed
      // up. Null until this host has marked attendance at least once.
      attendanceRate: hostAttendance?.attendanceRate ?? null,
      verified: hostTeamVerified === true,
      verifiedLabel: hostTeamVerified === true ? "Verified team profile" : null,
    };
  }, [game?.hostUserId, settings?.host_id, hosted, hostRep, hostTeamVerified, hostAttendance]);

  // Guards refreshStatus while a leave flow is tearing down local + server
  // state. Realtime DELETE events for join_requests / payment_submissions
  // fire during the teardown and would otherwise refetch the (still-
  // committing) rows and re-hydrate the "Payment verified" strip.
  const leavingRef = useRef(false);
  // The approved-player fallback below tries once per approval/payment state, so
  // a join the server keeps refusing (roster filled up) doesn't toast on every refresh.
  const autoJoinTriedRef = useRef<string | null>(null);

  const refreshStatus = async () => {
    if (!game) return;
    if (leavingRef.current) return;
    const reqTicket = myReqGuard.beginRead();
    const subsTicket = mySubsGuard.beginRead();
    const settingsReadNo = ++settingsReads.sent;
    const settingsReadKeyNow = settingsReadKey;
    const removedReadNo = ++removedReads.sent;
    try {
      // The settings decide the join button, so they land as soon as they arrive;
      // the viewer's own rows are not waited for (see loadGameViewerStatus).
      const {
        settings: s,
        subs,
        req,
        removed,
      } = await loadGameViewerStatus(game.id, (early) => {
        if (!leavingRef.current && claimNewestRead(settingsReads, settingsReadNo)) {
          setSettings(early);
          setSettingsReadFor(settingsReadKeyNow);
        }
      });
      if (leavingRef.current) return;
      if (claimNewestRead(settingsReads, settingsReadNo)) setSettings(s);
      // Ordered apart from the settings: a newer read whose settings landed early can still fail
      // before its removal record arrives, and then this older record is the newest one.
      if (claimNewestRead(removedReads, removedReadNo)) setRemovedRecorded(removed);
      // The viewer's own rows land only if the page has not written them since
      // this read went out: a read sent before a Request Spot tap would answer
      // "no request" and wipe the pending request the tap just showed.
      const subsVerdict = mySubsGuard.settle(subsTicket);
      const reqVerdict = myReqGuard.settle(reqTicket);
      if (subsVerdict === "apply") setMySubs(subs);
      if (subsVerdict === "reread" || reqVerdict === "reread") void refreshStatus();
      if (reqVerdict !== "apply") return;
      setMyReq(req);
      // Auto-join locally only when there's nothing left to pay. Otherwise the
      // Join CTA would flip to "leave" and hide the Pay flow after approval.
      const feeOwed = Number(s?.entry_fee ?? game.price ?? 0) > 0;
      const paidOk = subs[0]?.status === "verified";
      const guardianOk = !hasGuardian || !!req?.guardian_approved_at;
      if (req?.status === "approved" && !joined && guardianOk && (!feeOwed || paidOk)) {
        const attempt = `${req.id}:${subs[0]?.id ?? ""}:${subs[0]?.status ?? ""}`;
        if (autoJoinTriedRef.current !== attempt) {
          autoJoinTriedRef.current = attempt;
          void joinGame(game.id, undefined, viewerPolicy);
        }
      }
    } catch {
      // A failed read is not "no settings": settings it did not bring stay unread (settingsKnown), and the host's
      // editor keeps its payment fields closed until a read answers.
    }
  };

  /**
   * Mark a write of the viewer's own rows (see myReqGuard). Call the result once
   * the write has settled; it reads the status again if a read was dropped
   * while the write was out.
   */
  const beginOwnRowWrite = (rows: { req?: boolean; subs?: boolean }) => {
    const ends = [
      ...(rows.req ? [myReqGuard.beginWrite()] : []),
      ...(rows.subs ? [mySubsGuard.beginWrite()] : []),
    ];
    return () => {
      const reread = ends.map((end) => end()).some(Boolean);
      if (reread) void refreshStatus();
    };
  };

  const refreshHostRequests = async () => {
    if (!game || !user) return;
    if (!hostsThisGame && (!settings || user.id !== settings.host_id)) return;
    const readNo = ++hostReqReads.sent;
    try {
      const all = await listHostJoinRequests();
      if (!claimNewestRead(hostReqReads, readNo)) return;
      setHostRequests(all.filter((r) => r.game_id === game.id));
    } catch {}
  };

  // Optimistically flip a host-side join_request row's status. Returns an
  // undo function the caller runs on server error so the UI reverts to the
  // pre-tap state. Realtime `join_requests:host:*` events reconcile with
  // authoritative rows on success; we don't need a manual refetch.
  //
  // The tap is a local write of the list, so it claims a read number of its own: a read sent
  // before the tap holds the old status and would otherwise answer after it and flip the row back.
  // The claim is taken here and not in the updater, which React may run later or twice.
  // The undo takes no number. The tap's claim stays in force, so reads sent before the tap stay
  // dropped after the undo too, while reads sent after the tap still land. Such a read can predate
  // the review's commit and briefly show the old status; the review's own realtime event reads again. The undo puts back only this row, and only while no read has replaced it since
  // (see optimistic-review.ts).
  // The undo then reads the list again. A read that was out at the tap was dropped, and a failed
  // review writes nothing, so no realtime event would bring back what that read carried (a new
  // request, say). The new read takes a fresh number, so it lands, and it holds the server's rows,
  // so it cannot undo the restored row wrongly.
  const applyOptimisticReview = (reqId: string, status: "approved" | "rejected"): (() => void) => {
    claimLocalWrite(hostReqReads);
    // Declining an approved player takes them off the roster ("Remove" on their row).
    const playerId = hostRequests.find((r) => r.id === reqId)?.player_id;
    const removes = status === "rejected" && !!playerId;
    if (removes) expectRosterChange(playerId, "go");
    const reviewedAt = new Date().toISOString();
    let before: JoinRequest | undefined;
    setHostRequests((prev) => {
      const marked = markReviewed(prev, reqId, status, reviewedAt);
      before = marked.before;
      return marked.rows;
    });
    return () => {
      if (removes) expectRosterChange(playerId, "stay");
      setHostRequests((prev) => undoReview(prev, before, reviewedAt));
      void refreshHostRequests();
    };
  };

  // Host "Remove player" flow. `removeTarget` drives the confirmation
  // dialog; `removingId` disables the row while the delete is in flight so
  // a double-tap can't fire two requests.
  const [removeTarget, setRemoveTarget] = useState<{ userId: string; name: string } | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  // Host "Cancel game" flow: a reason is required so every player on the
  // roster gets a notification that explains what happened.
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  // Attendance marking (host only, opens once the game has started).
  const [attendanceBusy, setAttendanceBusy] = useState<string | null>(null);
  // The host's quick settings (cutoffs, Start game, Close joins): one save at a time.
  const hostSetting = useHostSettingSave();

  const handleRemoveParticipant = async (playerId: string, displayName: string) => {
    if (!game || !isHost) return;
    setRemovingId(playerId);
    // Optimistic UI: drop from both roster sources immediately.
    // The removal is a local write of the host request list, so it claims a read number of its own,
    // as applyOptimisticReview does: a read sent before it still holds the player's rows and would
    // otherwise answer after it and show the player again. The claim is taken here and not in the
    // updater, which React may run later or twice. On failure the undo puts back only the rows the
    // removal took out, so a read that landed since and a tap on another row are kept
    // (see optimistic-removal.ts). The undo takes no number, and the re-read in `finally` takes a
    // fresh one, so it lands and brings back what a read dropped by the removal carried.
    expectRosterChange(playerId, "go");
    removeRosterLocal(playerId);
    claimLocalWrite(hostReqReads);
    let removed: RemovedRow[] = [];
    setHostRequests((prev) => {
      const cut = removePlayerRows(prev, playerId);
      removed = cut.removed;
      return cut.rows;
    });
    try {
      await hostRemoveParticipant({ gameId: game.id, playerId });
      // The roster cut above changed the "Removed from this game" key before the removal committed, so the read it
      // started may answer without this player; refresh it now that the removal is in (RemovedPlayersSection).
      void invalidateGameRemovals(qc, game.id);
      // Notify the removed player (best-effort).
      if (user && playerId !== user.id) {
        void createNotification({
          user_id: playerId,
          type: "participant_removed",
          title: `Removed from ${game.title}`,
          body: "The host removed you from the roster.",
          link: `/games/${game.id}`,
        }).catch(() => {});
      }
      toast.success(`Removed ${displayName} from the roster.`);
    } catch (e: any) {
      expectRosterChange(playerId, "stay");
      // Rollback of only the rows the removal took out.
      setHostRequests((prev) => undoRemoval(prev, removed));
      void refetchRoster();
      toast.error(userErrorMessage(e, "Couldn't remove this player. Please try again."));
    } finally {
      setRemovingId(null);
      setRemoveTarget(null);
      void refetchRoster();
      refreshHostRequests();
    }
  };

  const handleCancelGame = async () => {
    if (!game || !isHost) return;
    setCancelling(true);
    try {
      await cancelGame(game.id, cancelReason);
      await updateHostedGame(game.id, {
        status: "cancelled",
        cancelledAt: new Date().toISOString(),
        cancellationReason: cancelReason.trim() || null,
        joinsClosed: true,
      });
      trackEvent("cancel_game");
      toast.success("Game cancelled. Everyone on the roster was notified.");
      setCancelOpen(false);
      setCancelReason("");
    } catch (err) {
      trackTaskError("cancel_game");
      toast.error(userErrorMessage(err, "Couldn't cancel this game. Please try again."));
    } finally {
      setCancelling(false);
    }
  };

  const handleAttendance = async (playerId: string, attended: boolean) => {
    if (!game || !isHost) return;
    setAttendanceBusy(playerId);
    try {
      await markAttendance(game.id, playerId, attended);
      await refetchRoster();
    } catch (err) {
      toast.error(userErrorMessage(err, "Couldn't save attendance. Please try again."));
    } finally {
      setAttendanceBusy(null);
    }
  };

  // Re-run status/roster fetches whenever the viewed game OR the signed-in
  // user changes so switching games or accounts always yields fresh data
  // matched to the current view (subscriptions below re-key on the same
  // ids and auto-resubscribe).
  useEffect(() => {
    refreshStatus();
    void refetchRoster();
    /* eslint-disable-next-line */
  }, [game?.id, user?.id]);
  useEffect(() => {
    refreshHostRequests();
  }, [game?.id, user?.id, settings?.host_id, hostsThisGame]);

  // The status read above swallows a failure, and nothing reads the settings again until a change, a focus or a
  // reconnect. So while the host's editor is open without them, they are read until a read answers, each try numbered
  // like the status reads so an older answer never lands over a newer one (use-editor-settings-read.ts).
  const editorAwaitsSettings = isHost && editOpen && !settingsKnown;
  const settingsRetrying = useEditorSettingsRead({
    gameId: editorAwaitsSettings && game ? game.id : null,
    readKey: editorAwaitsSettings ? settingsReadKey : null,
    reads: settingsReads,
    onLanded: (row, readKey) => {
      setSettings(row);
      setSettingsReadFor(readKey);
    },
  });

  // Realtime channels for approval, roster, and payment status. Channel keys
  // include gameId AND userId (where user-scoped) so switching games or
  // accounts always tears down old channels and re-subscribes with fresh ids.
  // Contract pinned by src/lib/game-realtime.test.tsx.
  useGameRealtimeChannels({
    gameId: game?.id,
    userId: user?.id,
    hostsThisGame,
    onHostJoinRequestChange: () => {
      refreshHostRequests();
      // A player's own answer can change the "Removed from this game" list without touching the roster: accepting an
      // invitation back on a paid game approves her request (no place yet) and lifts the record.
      if (game?.id) void invalidateGameRemovals(qc, game.id);
    },
    onMyJoinRequestChange: () => {
      refreshStatus();
      void refetchRoster();
    },
    onSettingsChange: () => {
      refreshStatus();
      if (hostsThisGame) refreshHostRequests();
    },
    onMyPaymentChange: () => {
      refreshStatus();
      void refetchRoster();
    },
  });

  // Event-driven fallback: refetch when the tab regains focus or becomes
  // visible (covers the case where the realtime socket was suspended while
  // the tab was backgrounded). No polling interval — updates are driven by
  // realtime events plus these lifecycle events.
  useEffect(() => {
    if (!game?.id) return;
    const refreshAll = () => {
      refreshStatus();
      refreshHostRequests();
      void refetchRoster();
    };
    const onFocus = () => refreshAll();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshAll();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line
  }, [game?.id, user?.id, hostsThisGame]);

  // Ensure the realtime socket carries the current user's JWT so RLS-scoped
  // subscriptions aren't silently rejected right after sign-in / refresh.
  useEffect(() => {
    let cancelled = false;
    const applyAuth = async () => {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!cancelled && token) {
        try {
          supabase.realtime.setAuth(token);
        } catch {
          /* ignore */
        }
      }
    };
    void applyAuth();
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      const token = session?.access_token;
      if (token) {
        try {
          supabase.realtime.setAuth(token);
        } catch {
          /* ignore */
        }
      }
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, []);

  // Spot holds: sweep expired holds while the page is open and tick the
  // countdown. Hooks, so they stay above the early returns below.
  const holdMinutes = (flowSettings ?? settings)?.payment_hold_minutes ?? null;
  usePaymentHoldSweep(
    game?.id,
    Number(settings?.entry_fee ?? game?.price ?? 0) > 0 && !!holdMinutes,
  );
  const now = useNow();
  const { age: myAge } = useMyAge();
  const gate = useJoinGate(game);
  const [confirmAction, setConfirmAction] = useState<"leave" | null>(null);
  // The block with the time, the place and the viewer's spot. The dialogs hand the focus back to it when the button
  // that opened them has gone ("Join Game" once they are in).
  const summaryRef = useRef<HTMLElement>(null);
  const returnFocus = useReturnFocus(summaryRef);

  if (!game && !lookupComplete) {
    // A failed lookup is tried again (useHostedGameLookup), never taken as "Game not found": say so while it is.
    return (
      <div className="p-6 text-sm text-muted-foreground" role="status">
        {lookupRetrying ? GAME_LOOKUP_RETRYING_MESSAGE : "Loading…"}
      </div>
    );
  }

  if (!game) {
    return (
      <div className="min-h-dvh grid place-items-center px-6 text-center">
        <div>
          <h1 className="page-title">Game not found</h1>
          <p className="text-muted-foreground mt-2">It may have wrapped up or been cancelled.</p>
          <Link
            to="/feed"
            className="inline-block mt-5 rounded-full bg-lime px-5 py-2.5 text-sm font-bold text-primary-foreground"
          >
            Back to feed
          </Link>
        </div>
      </div>
    );
  }

  const fee = Number(settings?.entry_fee ?? termsView?.entryFee ?? game.price);
  const isPaid = fee > 0;
  const myHoldExpiresAt = holdExpiresAt({
    approvedAt: myReq?.status === "approved" ? myReq.reviewed_at : null,
    holdMinutes,
    gameStartsAt: holdsReleaseUntil(game),
  });
  const myHoldLabel = myHoldExpiresAt ? formatHoldRemaining(myHoldExpiresAt.getTime() - now) : null;
  // Host approval is the default. A game whose host hasn't saved settings yet
  // is treated as request-to-join; hosts can opt out in game settings. A
  // prospective viewer can't read the settings row, so the public join-policy
  // RPC supplies the host's actual flag; it's null until that resolves (or when
  // there is no settings row), and then the default holds.
  const hostRequiresApproval = publicRequiresApproval ?? true;
  // An age requirement forces the request-to-join flow for anyone outside the
  // range (or who hasn't shared a birthday), even on instant-join games.
  const ageReq = { minAge: game.minAge ?? null, maxAge: game.maxAge ?? null };
  const ageGate = ageGateState({ req: ageReq, viewerAge: myAge });
  const ageNeedsApproval = ageGate === "needs_approval" || ageGate === "unknown_age";
  // A player the host removed goes through the host too, whatever the game's setting: their way back is a request the
  // host approves, or an invitation (src/lib/host-removal.ts).
  const removedByHost = viewerRemoved({
    recorded: removedRecorded,
    isHost,
    joined,
    requestStatus: myReq?.status,
  });
  const requiresApproval = viewerRequiresApproval({
    hostRequiresApproval,
    isHost,
    ageNeedsApproval,
    removed: removedByHost,
  });
  // A minor with a linked guardian on a game that needs no host approval asks their parent instead: the database
  // gives them a place, or takes their payment, only on a request their guardian approved, and the host never answers
  // it (20261111160000).
  const guardianOnly = guardianOnlyJoin({
    isHost,
    hasGuardian,
    requiresApproval,
    isPaid,
    canPay: canChildFeature("game_payments").allowed,
    viewerAge: myAge,
  });
  // A minor's request needs the host and a guardian (on an open game, the guardian alone); say who is still to answer.
  const myWait =
    !isHost && myReq
      ? joinWait({
          hostStatus: myReq.status,
          needsGuardian: hasGuardian,
          guardianApproved: !!myReq.guardian_approved_at,
          hostAnswers: !guardianOnly,
        })
      : null;
  // null once they are on the roster, or when the parent-only path does not apply.
  const parentStep = guardianOnly && !joined ? guardedOpenStep(myReq) : null;
  // The main action asks the parent (first time, or again after a no), unless a payment is under way.
  const parentAsk = asksParent(parentStep, mySubs[0]?.status);
  const ageNotice = !isHost && ageNeedsApproval ? ageGateMessage(ageGate, ageReq) : null;
  const latestSub = mySubs[0];
  // Approval-gated games treat approval as the *first* gate; payment (if any) becomes actionable only after the host
  // approves. On an open game a guarded minor's request waits on the parent (myWait), not the host. A removed player is
  // never "Confirmed", and keeps a pending payment's withdraw (viewerJoinFlags states the order).
  const { isApproved, isPaymentVerified, approvalCleared, paymentCleared, isConfirmed, isPending } =
    viewerJoinFlags({
      requiresApproval,
      removed: removedByHost,
      isPaid,
      requestStatus: myReq?.status,
      guardianOnly,
      latestPaymentStatus: latestSub?.status,
      waitingOnParent: !!myWait?.onParent,
    });
  // Until the host's join policy is known (useGameJoinPolicy is still asking), the page must not act on the approval
  // default: no new join, request or payment is offered. Exempt are the viewers whose button does not depend on the
  // policy: confirmed, with a request or payment pending, on the roster of a free game (they can leave), removed by the
  // host or outside the game's age range (they go through the host whatever the setting says).
  const joinPolicyPending =
    !isHost &&
    !joinPolicy.known &&
    !(isConfirmed || isPending || (joined && !isPaid) || removedByHost || ageNeedsApproval);
  // The shared flow status knows nothing of a removal: a removed player is not "in", whatever they paid.
  const viewerFlowStatus: typeof myFlowStatus = removedFlowStatus(
    myFlowStatus,
    removedByHost,
    myReq?.status,
  );

  // The viewer counts as a roster player only when:
  //  - they're not the host (hosts run the game, they don't take a player slot), AND
  //  - either there's no approval gate and they've joined locally, OR
  //    the host has confirmed/approved them (paid-verified or approved request).
  const viewerCountsAsJoined = !isHost && (isConfirmed || (joined && !requiresApproval && !isPaid));
  // Prefer the live participant count from `game_participants` (updates in
  // real time when anyone joins/leaves on any device) and fall back to the
  // cached `game.joined` counter until hydration completes. When we already
  // have the live count, the viewer is already reflected in it — don't
  // double-count them.
  const baseJoined = liveParticipantCount ?? game.joined ?? 0;
  const viewerDelta = viewerCountsAsJoined && liveParticipantCount === undefined ? 1 : 0;
  const effectiveJoined = baseJoined + viewerDelta;
  const spotsLeft = Math.max(0, game.maxPlayers - effectiveJoined);
  // Display-only gate for the viewer: adds "roster full" on top of the
  // schedule/host gates so the CTA can always explain why joining is blocked.
  const viewerGate: JoinGate =
    gate.locked || spotsLeft > 0
      ? gate
      : {
          liveStatus: gate.liveStatus,
          joinState: "roster_full",
          label: "Roster full",
          reason: "The roster is full — no spots left.",
          locked: true,
          waitlistOpen: true,
        };

  // The block at the top, "when, where, am I in?": the join dialogs repeat its facts, and the bar at the bottom its
  // answer. The words are in src/lib/game-summary.ts.
  const resolved = resolveGameStatus(game, { now });
  const ownSpot = viewerSpot({
    isHost,
    waitingOnParent: !!myWait?.onParent && !myWait.onHost,
    isPaid,
    joined,
    isConfirmed,
    isPending,
    // Known only from an answer that has seen the approval or the payment too.
    onRoster:
      viewerFlowStatus === "payment_verified" || viewerFlowStatus === "confirmed"
        ? flowOnRoster
        : null,
  });
  const spot = isParentMode ? null : ownSpot;
  const paymentSent = latestSub?.status === "pending";
  const view = summaryView({
    status: resolved,
    spot: ownSpot,
    isParentMode,
    underWay: !isHost && (joined || isPending || isConfirmed || isApproved),
    closedToNewcomers: viewerGate.locked || (!isHost && !participationDecision.allowed),
  });
  // Whether a parent still has to say yes to this game: on an open game (parentStep), and beside the host's yes.
  const parentAnswers =
    (parentStep !== null && parentStep !== "cleared") ||
    (!isHost && requiresApproval && hasGuardian && !myReq?.guardian_approved_at);
  const facts: GameFacts = {
    when: formatGameWhenRange(game),
    place: placeInFull(game),
    price: priceWords(fee, {
      toPay: !isHost && !paymentCleared && !paymentSent && !resolved.terminal,
    }),
    joining: view.joining
      ? joiningWords({
          isHost,
          isPaid,
          policyPending: isHost ? !joinPolicy.known : joinPolicyPending,
          requiresApproval,
          isApproved,
          removed: removedByHost,
          parentAnswers,
          paymentSent,
        })
      : null,
    playing: playingWords({
      joined: effectiveJoined,
      maxPlayers: game.maxPlayers,
      spotsLeft,
      showSpots: view.spots,
      over: resolved.terminal,
    }),
  };
  const address = [game.location, game.neighborhood].filter(Boolean).join(", ");
  const directionsTo = hasPlace(game.location) && !resolved.terminal ? address : null;
  // For whom Add to calendar is in the block; everyone else finds it lower down.
  const calendarInBlock = !resolved.terminal && (isHost || spot === "in");
  const messageInBlock = !!view.spot && messagingDecision.allowed;
  // The reminder choices wait for a place the server has confirmed: a join on its way can still be refused.
  const remindersReady =
    view.spot === "in" &&
    !processing &&
    (flowOnRoster === true || (!!user && !!rosterAnswerIds?.has(user.id)));

  // Leave the game: release an approved request, take the roster row and the unreviewed payment claims away, and tell
  // the host. A confirmed "Leave game" (the dialog behind the block's "Leave game") runs this directly (runLeave),
  // never through the join path: that path re-derives "is this a leave?" from the approval rule, which an unknown join
  // policy, an unknown age or a host who turned approval on since can make say no, and then sent a join request, showed
  // "Before you join", or refused with "This game is full." instead.
  const leaveThisGame = async () => {
    const gameHostId = settings?.host_id ?? game.hostUserId ?? null;
    // Snapshot for rollback on server error.
    const prevReq = myReq;
    const prevSubs = mySubs;
    const wasJoined = joined;
    // Optimistic: flip UI immediately. Clear ALL of the viewer's local
    // request/submission state — including verified subs — so the sticky
    // CTA immediately collapses `isConfirmed` back to false and re-enables
    // "Request to join" / "Pay to join" without waiting for a refetch.
    leavingRef.current = true;
    // The reconcile read below runs once the leave has settled, so a read that
    // was dropped meanwhile needs no read of its own.
    const endReqWrite = myReqGuard.beginWrite();
    const endSubsWrite = mySubsGuard.beginWrite();
    setMyReq(null);
    setMySubs([]);
    // Whether the roster row and the payments have started to go, so a failure before that keeps the spot as it is.
    let tornDown = false;
    // Whether the roster row's delete has answered without an error: from then on the player is off the roster.
    let rowGone = false;
    try {
      // Release an approved request before anything else goes, and stop the leave if it cannot be released (after
      // the one retry inside): an approved request left with no roster row would seat the player again on their
      // next visit (the auto-join in refreshStatus) and hold a place on a paid game.
      if (prevReq?.status === "approved") await withdrawMyApprovedJoinRequest(game.id);
      tornDown = true;
      // The roster row's one delete. Its outcome is awaited below; until then a refusal is not left unhandled.
      const rowDelete = leaveGame(game.id);
      void rowDelete.catch(() => {});
      if (user) removeRosterLocal(user.id);
      // Delete the viewer's unreviewed payment claims for this game, so the host's "pending approval" list clears.
      // Only pending ones: a verified payment is settled by the database when the request or the roster row goes
      // (settle_on_player_leave turns it into the refund record), and deleting that row would lose the refund.
      // The same rule as guardian_cancel_child_game.
      const clearableSubs = prevSubs.filter((s) => s.status === "pending");
      await Promise.all(clearableSubs.map((s) => deleteMyPendingSubmission(s.id).catch(() => {})));
      if (prevReq?.status === "pending") {
        await cancelMyJoinRequest(game.id).catch(() => {});
      }
      // Wait for the roster row's delete before we drop the guard, so the
      // reconcile refetch sees a fully torn-down state. A refused or
      // unreachable delete leaves the player on the roster: leaveGame puts the
      // game back here, the catch puts the page back and says so, and the host
      // hears nothing. No row matched is not a failure: the own-row rule always
      // lets a player delete their row, so it is already gone.
      await rowDelete;
      rowGone = true;
      trackEvent("leave_game");
      toast("You left the game.");
      // Notify host in real time that a player left. A late leave gets its
      // own "cancelled late" notice from the database instead.
      if (
        gameHostId &&
        user &&
        gameHostId !== user.id &&
        !isLateCancel(game.date, game.cancelCutoffMin)
      ) {
        const who = myProfile?.name || emailLocalPart(user.email) || "A player";
        void createNotification({
          user_id: gameHostId,
          type: "participant_left",
          title: `${who} left ${game.title}`,
          body: "Their spot is open again.",
          link: `/games/${game.id}`,
        }).catch(() => {});
      }
    } catch (e: any) {
      // Rollback optimistic state.
      setMyReq(prevReq);
      setMySubs(prevSubs);
      // Never once the row is confirmed gone: that would seat the player again after they left. Nor when nobody was
      // signed in to send the delete (leaveGame's AUTH_REQUIRED): nothing left the roster, and the join would only
      // show a second sign-in message under this one.
      const noDeleteSent = errorCode(e) === "AUTH_REQUIRED";
      if (tornDown && wasJoined && !rowGone && !noDeleteSent) {
        void joinGame(game.id, undefined, viewerPolicy);
      }
      toast.error(
        userErrorMessage(
          e,
          tornDown
            ? "Couldn't leave this game. Please try again."
            : "Couldn't leave this game. You still have your spot. Please try again.",
        ),
      );
    } finally {
      leavingRef.current = false;
      endReqWrite();
      endSubsWrite();
      // Single reconcile pass now that all deletes have committed. The
      // status strip and banner read the shared flow status, which otherwise
      // waits on realtime, and a DELETE event does not say which game it was.
      void refreshStatus();
      refreshMyFlowStatus(game.id);
      void refetchRoster();
    }
  };

  const executeJoinAction = async (preselectedPosition?: string) => {
    // Expired invite → block all join actions and steer to discovery.
    if (inviteExpired && !isHost && !viewerCountsAsJoined && !viewerPending) {
      toast.error(INVITE_EXPIRED_MESSAGE);
      nav({ to: "/discover" });
      return;
    }
    const gameHostId = settings?.host_id ?? game.hostUserId ?? null;
    // The host said yes but a guardian has not: nothing to join or pay yet.
    if (myWait?.onParent && !myWait.onHost) {
      toast.info("Waiting for your parent to approve. They can do it in their Parent Center.");
      return;
    }
    // Open game, guarded minor: ask the parent. The request goes to the guardian only (the key marks it); the host is
    // not notified and never has to answer it.
    if (parentAsk) {
      if (gate.locked) {
        toast.error(gate.reason);
        return;
      }
      if (spotsLeft <= 0) {
        toast.error(GAME_FULL_MESSAGE);
        return;
      }
      const requestHostId = settings?.host_id ?? game.hostUserId ?? null;
      if (!requestHostId) {
        toast.error(NO_REQUEST_HOST_MESSAGE);
        return;
      }
      if (myReq?.status === "rejected") {
        if (capReached) {
          toast.error(
            `You've reached the ${JOIN_RESUBMIT_MAX_ATTEMPTS}-attempt limit for this game.`,
          );
          return;
        }
        const cooldownMs = joinResubmitCooldownRemainingMs(myReq);
        if (cooldownMs > 0) {
          toast.error(`Please wait ${formatCooldownLabel(cooldownMs)} before asking again.`);
          return;
        }
      }
      setRequesting(true);
      const endWrite = beginOwnRowWrite({ req: true });
      try {
        const created = await createJoinRequest({
          game_id: game.id,
          host_id: requestHostId,
          idempotency_key: guardianOnlyRequestKey(game.id),
        });
        setMyReq(created);
        trackEvent("join_game", { game_id: game.id, kind: "guardian_request" });
        recordFirstSuccess(user?.id);
        toast.success("Asked your parent. You can join once they say yes.");
      } catch (e) {
        trackTaskError("request_to_join");
        toast.error(joinRequestErrorMessage(e, viewerPolicy));
      } finally {
        setRequesting(false);
        endWrite();
      }
      return;
    }
    // Approved-but-unpaid on a paid game → route to pay page/status (don't
    // treat stale joined/pending payment state as leave/withdraw from here).
    if (isPaid && !paymentCleared && approvalCleared) {
      const search: { invite?: true; from?: string } = {};
      if (isInvite) search.invite = true;
      if (inviteFrom) search.from = inviteFrom;
      nav({ to: "/games/$gameId/pay", params: { gameId: game.id }, search });
      return;
    }
    // Confirmed → leave / withdraw. Only treat as leave when the viewer is
    // actually on the roster — a stale local `joined` flag on an approval-
    // or payment-gated game (e.g. right after leaving, before refetch) must
    // NOT re-trigger the leave branch when the user taps "Request to join".
    // Predicate extracted for unit-test coverage (see src/lib/leave-branch.ts).
    if (shouldTriggerLeaveBranch({ isConfirmed, joined, requiresApproval, isPaid })) {
      await leaveThisGame();
      return;
    }
    // Pending → cancel request / withdraw submission
    if (isPending) {
      const prevReq = myReq;
      const prevSubs = mySubs;
      const endWrite = beginOwnRowWrite({ req: true, subs: true });
      // Optimistic clear.
      if (myReq?.status === "pending") setMyReq(null);
      setMySubs((subs) => subs.filter((s) => s.status !== "pending"));
      try {
        if (latestSub?.status === "pending") await deleteMyPendingSubmission(latestSub.id);
        if (prevReq?.status === "pending") await cancelMyJoinRequest(game.id);
        refreshMyFlowStatus(game.id);
        toast("Request canceled.");
      } catch (e: any) {
        setMyReq(prevReq);
        setMySubs(prevSubs);
        toast.error(userErrorMessage(e, "Couldn't cancel your request. Please try again."));
      } finally {
        endWrite();
      }
      return;
    }
    // Whatever reached here would act on the approval default: wait for the host's join policy (the button reads
    // "Checking…" meanwhile, so this is only a tap that raced it).
    if (joinPolicyPending) {
      toast(JOIN_POLICY_PENDING_MESSAGE);
      return;
    }
    // Signup window: started games, host-closed games and the host's blackout
    // window all block NEW joins. Payment for already-approved players is
    // handled above and stays available.
    if (gate.locked) {
      toast.error(gate.reason);
      return;
    }

    if (spotsLeft <= 0) {
      toast.error(GAME_FULL_MESSAGE);
      return;
    }
    // Approval gate takes priority over payment: on games that require
    // approval, players must be approved before they can pay.
    if (requiresApproval && !isApproved) {
      // The settings row is optional: hosts who never opened game settings
      // still get request-to-join, so fall back to the game's host id.
      const requestHostId = settings?.host_id ?? game.hostUserId ?? null;
      if (!requestHostId) {
        toast.error(NO_REQUEST_HOST_MESSAGE);
        return;
      }
      // Invite-link integrity: if the URL claims invite=1, `from` must be present
      // and must match the actual host. Otherwise the link is missing context or
      // has been tampered with — refuse to send the request.
      if (isInvite && (!inviteFrom || inviteFrom !== requestHostId)) {
        toast.error(INVITE_TAMPERED_MESSAGE);
        return;
      }
      // Client-side gate on resubmit: mirror the DB trigger so the user gets
      // an instant, human-readable message before the network round-trip.
      if (myReq?.status === "rejected") {
        if (capReached) {
          toast.error(
            `You've reached the ${JOIN_RESUBMIT_MAX_ATTEMPTS}-attempt limit for this game. Message the host instead.`,
          );
          return;
        }
        const cooldownMs = joinResubmitCooldownRemainingMs(myReq);
        if (cooldownMs > 0) {
          toast.error(`Please wait ${formatCooldownLabel(cooldownMs)} before resubmitting.`);
          return;
        }
      }
      setRequesting(true);
      // Optimistic: flip CTA to "Request pending" immediately using a
      // synthetic row. Realtime `join_requests:me:*` reconciles with the
      // authoritative row on success; on server error we roll back.
      const prevReq = myReq;
      const optimistic: JoinRequest = {
        id: `optimistic:${crypto.randomUUID()}`,
        game_id: game.id,
        player_id: user?.id ?? "",
        host_id: requestHostId,
        status: "pending",
        message: null,
        reviewer_notes: null,
        created_at: new Date().toISOString(),
        reviewed_at: null,
      };
      setMyReq(optimistic);
      // Until the request settles, a status read sent before it must not put
      // back "no request" over the pending row. Opened right before `try`, so
      // nothing that can throw sits between it and the `finally` that ends it:
      // a write left open would drop every later status read on this page.
      const endWrite = beginOwnRowWrite({ req: true });
      try {
        const wasRejected = prevReq?.status === "rejected";
        const created = await createJoinRequest({ game_id: game.id, host_id: requestHostId });
        // Swap synthetic row for the authoritative one.
        setMyReq(created);
        const isResubmit = wasRejected || (created.attempt_count ?? 1) > 1;
        const askBack = removedByHost ? removedAskNotice(game.title) : null;
        // Fire notification off the critical path — failure must not stall the UI.
        void createNotification({
          user_id: requestHostId,
          type: isResubmit ? "join_resubmitted" : "join_request",
          title:
            askBack?.title ??
            (isResubmit ? `Resubmitted request: ${game.title}` : `New spot request: ${game.title}`),
          body:
            askBack?.body ??
            (isResubmit
              ? "A player resubmitted their request — pending your review."
              : "Tap to review."),
          link: `/games/${game.id}`,
        }).catch(() => {});
        void startMyGameReminders(game);
        trackEvent("join_game", { game_id: game.id, kind: "request" });
        recordFirstSuccess(user?.id);
        toast.success(
          askBack
            ? "Asked the host to let you back in. You'll be told when they answer."
            : isResubmit
              ? "Request resubmitted. The host will review it."
              : "Request sent. The host will review it.",
        );
      } catch (e: any) {
        setMyReq(prevReq);
        trackTaskError("request_to_join");
        toast.error(joinRequestErrorMessage(e, viewerPolicy));
      } finally {
        setRequesting(false);
        endWrite();
      }
      return;
    }
    if (isPaid) {
      const search: { invite?: true; from?: string } = {};
      if (isInvite) search.invite = true;
      if (inviteFrom) search.from = inviteFrom;
      const feeLabel = `$${Number(settings?.entry_fee ?? game.price ?? 0)
        .toFixed(2)
        .replace(/\.00$/, "")}`;
      toast.info(`Payment required to secure your spot`, {
        description: `Send ${feeLabel} to the host — your spot locks in once they verify.`,
        duration: 6000,
      });
      nav({ to: "/games/$gameId/pay", params: { gameId: game.id }, search });
      return;
    }
    // Wait for the server: a full roster, a closed game or a missing approval
    // answers with its own message, and neither the "You're in!" toast nor the
    // host's notification should go out for a join that did not happen.
    const joinedOk = await joinGame(game.id, preselectedPosition, viewerPolicy);
    if (!joinedOk) {
      // A refusal may be a removal this page has not read yet (REMOVED_BY_HOST): read the status again.
      void refreshStatus();
      return;
    }
    const remindersSaved = startMyGameReminders(game);
    trackEvent("join_game", { game_id: game.id, kind: "instant" });
    recordFirstSuccess(user?.id);
    toast.success(
      hasPlace(game.location) ? `You're in! See you at ${game.location}.` : "You're in!",
    );
    // Notify host in real time that a new player joined.
    if (gameHostId && user && gameHostId !== user.id) {
      const who = myProfile?.name || emailLocalPart(user.email) || "A player";
      void createNotification({
        user_id: gameHostId,
        type: "participant_joined",
        title: `${who} joined ${game.title}`,
        body: `${effectiveJoined + 1}/${game.maxPlayers} players confirmed.`,
        link: `/games/${game.id}`,
      }).catch(() => {});
    }
    // The block reads them once this is over (remindersReady).
    await remindersSaved;
  };

  const runJoin = async (preselectedPosition?: string) => {
    setProcessing(true);
    try {
      await executeJoinAction(preselectedPosition);
    } finally {
      setProcessing(false);
    }
  };

  const runLeave = async () => {
    setProcessing(true);
    try {
      await leaveThisGame();
    } finally {
      setProcessing(false);
    }
  };

  // Refusals a new join runs into before anything is written (src/lib/join-preflight.ts).
  const joinPreflight: JoinPreflightInput = {
    inviteExpired,
    locked: gate.locked,
    lockedReason: gate.reason,
    spotsLeft,
    asksParent: !!parentAsk,
    goesToPayment: isPaid && !paymentCleared && approvalCleared,
    asksHost: requiresApproval && !isApproved,
    requestHostId: settings?.host_id ?? game.hostUserId ?? null,
    isInvite: !!isInvite,
    inviteFrom,
  };
  const refuseJoin = (refusal: JoinRefusal) => {
    // eslint-disable-next-line local/no-raw-toast-error -- a JoinRefusal carries our own sentence (join-preflight.ts), not an error's text.
    toast.error(refusal.message);
    if (refusal.kind === "invite_expired") nav({ to: refusal.redirectTo });
  };

  // Physical-activity risk acknowledgment gate. Players see it once per
  // acknowledgment version per game; hosts and confirmed players skip it.
  const decideRiskAck = async (): Promise<boolean> => {
    const needsAck = (acknowledgedVersion: string | null) =>
      needsRiskAcknowledgment({
        signedIn: !!user,
        isHost,
        // Taking back a pending request or payment is not joining: never ask for
        // the risk acknowledgment in front of it.
        alreadyJoined: viewerCountsAsJoined || isPending,
        acknowledgedVersion,
      });
    // src/lib/risk-ack-tap.ts: answered -> ask unless the current version is on
    // file; failed -> ask; not answered yet (a tap right after the page opened)
    // -> wait for it, "Checking…" on the CTA, for at most RISK_ACK_WAIT_MS, then
    // ask. A player who acknowledged is not asked because the read was a moment
    // late, and a held-up read (slow network, retries) cannot hold the tap.
    const plan = planRiskAckTap(riskAckReadFrom(riskAckStatus, riskAckVersion), needsAck);
    if (plan.kind === "decided") return plan.needsRiskAck;
    setProcessing(true);
    setCheckingRiskAck(true);
    try {
      return await settleRiskAckTap(async () => {
        // Joins the read in flight rather than starting another.
        const r = await refetchRiskAck({ cancelRefetch: false });
        return riskAckReadFrom(r.status, r.data);
      }, needsAck);
    } finally {
      setCheckingRiskAck(false);
      setProcessing(false);
    }
  };

  // `confirm`: the sticky CTA's free join, which always asks "Join this game?"
  // first. Every other tap (Join as {position}, Request Spot, Ask parent, Pay
  // Host, cancel) goes ahead unless the risk acknowledgment is due.
  const handleJoin = async (preselectedPosition?: string, opts?: { confirm?: boolean }) => {
    // The acknowledgment is decided before any dialog opens, so the dialog never
    // switches content under the player; a slow or failed read asks (fail closed).
    const needsRiskAck = await decideRiskAck();
    // A free game joins on the spot (executeJoinAction's instant join): it gets
    // the one merged dialog. Requests to the host or a parent and paid games
    // keep the standalone "Before you join". Refusals still come first.
    const next = joinTapRoute(joinTapStep({ ...joinPreflight, needsRiskAck }), {
      freeInstantJoin: isFreeInstantJoin({
        asksParent: !!parentAsk,
        asksHost: requiresApproval && !isApproved,
        isPaid,
      }),
      confirm: !!opts?.confirm,
    });
    if (next.route === "refuse") {
      refuseJoin(next.refusal);
      return;
    }
    if (next.route === "join-dialog") {
      setJoinDialog({ needsAck: next.needsAck, position: preselectedPosition ?? null });
      return;
    }
    if (next.route === "risk-dialog") {
      pendingJoinPositionRef.current = preselectedPosition ?? null;
      setRiskAckOpen(true);
      return;
    }
    await runJoin(preselectedPosition);
  };

  // "Join this game?" confirmed. With the acknowledgment due, it is recorded for
  // the current version first and the join runs only once that write succeeded.
  const confirmFreeJoin = async () => {
    const pending = joinDialog;
    if (!pending) return;
    // The place came while the dialog was open (another device, the host): the join path would take this tap for a leave.
    if (spot) {
      setJoinDialog(null);
      return;
    }
    const pos = pending.position ?? undefined;
    if (!pending.needsAck) {
      setJoinDialog(null);
      await runJoin(pos);
      return;
    }
    setProcessing(true);
    try {
      const result = await recordAckThenJoin({
        recordAck: async () => {
          await recordSafetyAck({ gameId: game.id, kind: "participant_risk" });
          await refetchRiskAck();
        },
        join: async () => {
          setJoinDialog(null);
          await executeJoinAction(pos);
        },
      });
      // A failed acknowledgment write keeps the dialog open, with nothing joined.
      if (!result.ok && result.stage === "ack") {
        toast.error(
          userErrorMessage(result.error, "Couldn't record your acknowledgment. Please try again."),
        );
      } else if (!result.ok) {
        toast.error(userErrorMessage(result.error, "Couldn't join this game. Please try again."));
      }
    } finally {
      setProcessing(false);
    }
  };

  const confirmRiskAck = async () => {
    if (spot) {
      setRiskAckOpen(false);
      pendingJoinPositionRef.current = null;
      return;
    }
    setProcessing(true);
    try {
      await recordSafetyAck({ gameId: game.id, kind: "participant_risk" });
      await refetchRiskAck();
      setRiskAckOpen(false);
      const pos = pendingJoinPositionRef.current ?? undefined;
      pendingJoinPositionRef.current = null;
      await executeJoinAction(pos);
    } catch (e: any) {
      toast.error(userErrorMessage(e, "Couldn't record your acknowledgment. Please try again."));
    } finally {
      setProcessing(false);
    }
  };

  // The strip lists the viewer by the block's answer, so the page has one answer to "am I in?".
  const listsViewer = spot
    ? spot !== "approved_off_roster" && spot !== "paid_off_roster"
    : viewerCountsAsJoined && !myWait?.onParent;
  const viewerPending = !isHost && requiresApproval && myReq?.status === "pending" && !listsViewer;
  const hostPendingReqs = isHost ? hostRequests.filter((r) => r.status === "pending") : [];
  const pendingCount = hostPendingReqs.length;
  // Real confirmed roster from `game_participants` (live via realtime).
  // Falls back to game.joined-sized placeholders during hydration so the
  // slot count never briefly collapses to zero.
  const meId = user?.id ?? null;
  const rosterOthers: RosterEntry[] = liveRoster
    .filter((p) => p.userId !== meId)
    .map((p) => ({
      kind: "player" as const,
      initials: p.avatarInitials,
      isMe: false,
      pending: false as const,
      userId: p.userId,
      displayName: p.displayName,
      avatarUrl: p.avatarUrl,
    }));
  // Anonymous chips for places taken by players this viewer cannot name: only the host and the game's own
  // players can read the roster, and anyone's roster is still loading at first (lib/roster-placeholders).
  const placeholderCount = rosterPlaceholderCount({
    takenPlaces: effectiveJoined,
    viewerHoldsPlace: listsViewer,
    namedOthers: rosterOthers.length,
    rosterLoading,
    canReadRoster: isHost || liveRoster.some((p) => p.userId === meId),
  });
  const placeholderOthers: RosterEntry[] = Array.from({ length: placeholderCount }, (_, i) => ({
    kind: "player" as const,
    initials: ["MC", "AG", "JK", "RC", "TB", "SO", "PN", "DP", "EL", "VM"][i % 10],
    isMe: false,
    pending: false as const,
  }));
  const players: RosterEntry[] = [
    ...(listsViewer
      ? [
          {
            kind: "player" as const,
            initials: "YOU",
            isMe: true,
            pending: false as const,
            userId: meId ?? undefined,
          },
        ]
      : []),
    ...rosterOthers,
    ...placeholderOthers,
    ...(viewerPending
      ? [
          {
            kind: "viewerPending" as const,
            initials: "YOU" as const,
            isMe: true as const,
            pending: true as const,
          },
        ]
      : []),
    ...hostPendingReqs.map((r) => ({
      kind: "hostPending" as const,
      req: r,
      pending: true as const,
    })),
  ];

  const reportedHostId = settings?.host_id ?? game.hostUserId ?? null;
  // True only where the main button reads "Request Spot" (or a removed player's ask): see joinButtonAsksHost. The
  // inputs are the ones the button itself is built from, further down.
  const asksHostForSpot = joinButtonAsksHost({
    isParentMode,
    isHost,
    joined,
    isPending,
    isConfirmed,
    requiresApproval,
    isApproved,
    parentAsk: !!parentAsk,
    waitingOnParent: !!myWait?.onParent && !myWait.onHost,
    spotsLeft,
    locked:
      gate.locked ||
      unpaidOnGameTakingNoPayment({
        joinState: gate.joinState,
        holdsPlace: joined,
        isPaid,
        paymentCleared,
        pending: isPending,
      }),
    consentBlocked: !participationDecision.allowed,
    checking: checkingRiskAck || joinPolicyPending,
  });
  // What a join sends right now (executeJoinAction): the dialogs name their button by it.
  const outcome = joinOutcome({
    asksParent: !!parentAsk,
    asksHost: requiresApproval && !isApproved,
    isPaid,
  });

  const messageHost = async () => {
    if (!user) {
      nav({ to: "/auth", search: authSearch });
      return;
    }
    if (!messagingDecision.allowed) {
      toast.error(
        messagingDecision.reason || "A parent or guardian must approve this account first.",
      );
      return;
    }
    // game_payment_settings is readable only by the host and by players already linked to the game (approved join
    // request, payment submission, or participant row). A prospective player browsing the game matches none of those,
    // so RLS filters the row out silently and `settings` stays null — which is exactly the person this button exists
    // for. Fall back to hosted_games.host_id, which the viewer *can* read, the way the other nine host_id reads in
    // this file do.
    const hostUid = settings?.host_id ?? game.hostUserId ?? null;
    if (!hostUid) {
      toast.error("This host can't be messaged yet.");
      return;
    }
    if (hostUid === user.id) {
      nav({ to: "/messages" });
      return;
    }
    setMessaging(true);
    try {
      const cid = await getOrCreateDirectConversation(hostUid, game.id);
      nav({ to: "/messages/$conversationId", params: { conversationId: cid } });
    } catch (e: any) {
      toast.error(
        describeMessagingError(e, "Couldn't open a chat with the host. Please try again.", "host"),
      );
    } finally {
      setMessaging(false);
    }
  };

  const addToCalendar = (
    <AddToCalendarButton
      event={{
        title: game.title,
        start: game.date,
        end: new Date(gameEndsAt(game)).toISOString(),
        allDay: !!game.allDay,
        timezone: game.timezone ?? null,
        location: address,
        description: game.description ?? undefined,
        mapUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`,
        url: typeof window !== "undefined" ? window.location.href : undefined,
        uid: `game-${game.id}@ballacity`,
      }}
      align={calendarInBlock ? "left" : "right"}
    />
  );

  return (
    <div className="pb-32">
      <RiskAcknowledgmentDialog
        open={riskAckOpen}
        onOpenChange={(v) => {
          setRiskAckOpen(v);
          if (!v) pendingJoinPositionRef.current = null;
        }}
        gameTitle={game.title}
        outcome={outcome}
        summary={<GameSummaryLines facts={facts} />}
        submitting={processing}
        onConfirm={() => void confirmRiskAck()}
        onCloseAutoFocus={returnFocus}
      >
        {asksHostForSpot && <HostSeesNameNotice />}
      </RiskAcknowledgmentDialog>
      <JoinGameDialog
        open={joinDialog !== null}
        onOpenChange={(v) => {
          if (!v) setJoinDialog(null);
        }}
        gameTitle={game.title}
        outcome={outcome}
        summary={<GameSummaryLines facts={facts} />}
        rosterNote={`You'll be added to the roster. ${cancelPolicyNote(game.cancelCutoffMin)}`}
        needsAck={joinDialog?.needsAck ?? false}
        submitting={processing}
        onConfirm={() => void confirmFreeJoin()}
        onCloseAutoFocus={returnFocus}
      >
        {asksHostForSpot && <HostSeesNameNotice />}
      </JoinGameDialog>

      {shareOpen && !game.isPrivate && (
        <ShareSheet
          content={buildGameShare(game, window.location.origin)}
          open
          onOpenChange={setShareOpen}
        />
      )}

      {reportedHostId && (
        <ReportDialog
          open={reportGameOpen}
          onOpenChange={setReportGameOpen}
          subjectType="game"
          reportedId={reportedHostId}
          subjectLabel={game.title}
          gameId={game.id}
        />
      )}
      {/* Cancel game dialog (host) */}
      <Dialog
        open={cancelOpen}
        onOpenChange={(v) => {
          if (!cancelling) setCancelOpen(v);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {game.title}?</DialogTitle>
            <DialogDescription>
              Everyone on the roster is notified right away and no one else can join. This can't be
              undone — you'd need to create a new game.
            </DialogDescription>
          </DialogHeader>
          <label
            className="block text-xs font-semibold text-muted-foreground"
            htmlFor="cancel-reason"
          >
            Reason players will see
          </label>
          <textarea
            id="cancel-reason"
            value={cancelReason}
            onChange={(e) => setCancelReason(e.target.value)}
            rows={3}
            placeholder="Field flooded, not enough players, moved to next week…"
            className="w-full rounded-xl border border-border bg-background p-3 text-sm"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setCancelOpen(false)}
              disabled={cancelling}
              className="flex-1 rounded-xl border border-border bg-background py-2.5 text-xs font-semibold disabled:opacity-50"
            >
              Keep game
            </button>
            <button
              type="button"
              onClick={() => void handleCancelGame()}
              disabled={cancelling}
              className="flex-1 rounded-xl border border-coral/40 bg-coral/10 py-2.5 text-xs font-bold text-coral disabled:opacity-50"
            >
              {cancelling ? "Cancelling…" : "Cancel game"}
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Canonical lifecycle banner: cancelled or ended games say so first. */}
      {resolved.terminal && (
        <div
          role="status"
          className={`mx-4 mt-4 flex items-start gap-2 rounded-2xl border p-3 text-xs font-semibold ${GAME_STATUS_TONE_CLASS[resolved.tone]}`}
        >
          <Ban className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="text-sm font-bold">{resolved.label}</div>
            <p className="mt-0.5 font-medium opacity-90">{resolved.detail}</p>
            {isHost ? (
              <Link
                to="/create"
                search={{ again: game.id }}
                className="mt-2 inline-flex rounded-full bg-background px-3 py-1.5 text-xs font-bold text-foreground"
              >
                Host this again
              </Link>
            ) : (
              <Link
                to="/feed"
                className="mt-2 inline-flex rounded-full bg-background px-3 py-1.5 text-xs font-bold text-foreground"
              >
                Find another game
              </Link>
            )}
          </div>
        </div>
      )}

      {/* Hero: low, and only as tall as a long title needs, so that the block under it is on the first screen. */}
      <div className="relative flex min-h-44 flex-col justify-between gap-6 p-4">
        <MediaImage
          src={game.image}
          alt={game.title}
          className="absolute inset-0 h-full w-full object-cover"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-background via-background/60 to-background/40" />
        <div className="relative flex items-center justify-between">
          <BackButton fallbackTo="/feed" variant="overlay" label="Back" />
          <div className="flex gap-2">
            {/* A private game is invite-only, so its link would lead nowhere for anyone else. */}
            {!game.isPrivate && (
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                aria-label="Share this game"
                className="grid h-10 w-10 place-items-center rounded-full border border-border bg-background/70 backdrop-blur"
              >
                <Share2 className="h-4 w-4" />
              </button>
            )}
            {!isHost && reportedHostId && (
              <button
                onClick={() => setReportGameOpen(true)}
                aria-label="Report game"
                className="grid h-10 w-10 place-items-center rounded-full border border-border bg-background/70 backdrop-blur"
              >
                <Flag className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
        <div className="relative">
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-background/70 backdrop-blur px-3 py-1 text-xs font-semibold">
              {emojiBySport[game.sport]} {game.sport}
            </span>
            <span className="rounded-full bg-background/70 backdrop-blur px-3 py-1 text-xs font-semibold">
              {formatSkillValue(game.sport, game.skill)}
            </span>
            {hasAgeRequirement(ageReq) && (
              <span className="rounded-full bg-background/70 backdrop-blur px-3 py-1 text-xs font-semibold">
                🎂 {ageRequirementLabel(ageReq)}
              </span>
            )}
            {/* As on its card (GameCard); the block says how many spots are left. */}
            {game.urgent && !viewerGate.locked && (
              <span className="rounded-full bg-coral-gradient px-3 py-1 text-xs font-bold text-white">
                ⚡ Needs players
              </span>
            )}
          </div>
          <h1 className="page-title drop-shadow-lg">{game.title}</h1>
        </div>
      </div>

      <div className="page-shell mt-4">
        <GameSummary
          ref={summaryRef}
          facts={facts}
          directionsTo={directionsTo}
          nearby={
            <>
              {game.indoor ? "Indoor" : "Outdoor"}
              {/* A distance needs a place to measure to, and a game still to be played. */}
              {facts.place && !resolved.terminal && (
                <>
                  {" · "}
                  <GameDistance game={game} />
                </>
              )}
            </>
          }
          state={view.state}
          spot={view.spot}
          flowStatus={
            isHost || spot ? null : myWait ? (
              // The pill below knows only the host's answer.
              <span className="text-[13px] font-semibold text-coral">
                {playerWaitCopy(myWait).title}
              </span>
            ) : viewerFlowStatus !== "none" ? (
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-muted-foreground">Your status</span>
                <PlayerFlowPill size="md" status={viewerFlowStatus} onRoster={flowOnRoster} />
              </span>
            ) : null
          }
          tools={
            (calendarInBlock || messageInBlock) && (
              <>
                {calendarInBlock && addToCalendar}
                {messageInBlock && (
                  <button
                    type="button"
                    onClick={() => void messageHost()}
                    disabled={messaging}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border px-4 text-[12px] font-semibold text-muted-foreground hover:border-lime/60 disabled:opacity-50"
                  >
                    <MessageCircle className="size-3.5" aria-hidden /> Message host
                  </button>
                )}
              </>
            )
          }
          reminders={remindersReady && <GameReminderSettings key={game.id} game={game} now={now} />}
          onLeave={spot ? () => setConfirmAction("leave") : null}
          leaveDisabled={processing}
        />
      </div>

      {/* Multi-day series: switch between sessions */}
      {game.seriesId && (
        <div className="page-shell mt-4">
          <SeriesSessionsStrip game={game} isHost={isHost} />
        </div>
      )}

      {/* Tabs: Overview / Payments */}
      {isPaid && (
        <div className="page-shell mt-4">
          <div className="flex gap-1 rounded-full border border-border bg-surface p-1 text-xs">
            <button
              type="button"
              onClick={() => setActiveTab("overview")}
              className={`min-h-11 flex-1 rounded-full px-3 py-2 font-semibold transition ${
                activeTab === "overview"
                  ? "bg-lime text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Overview
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("payments")}
              className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-2 font-semibold transition ${
                activeTab === "payments"
                  ? "bg-lime text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Payments
              {isHost && pendingCount > 0 && (
                <span className="inline-flex items-center justify-center rounded-full bg-coral-strong px-1.5 text-[10px] font-bold text-white min-w-[18px] h-[18px]">
                  {pendingCount}
                </span>
              )}
              {!isHost && latestSub && latestSub.status !== "verified" && (
                <span
                  className={`inline-block h-2 w-2 rounded-full ${
                    latestSub.status === "rejected" ? "bg-coral" : "bg-amber-400"
                  }`}
                  aria-hidden
                />
              )}
            </button>
          </div>
        </div>
      )}

      {isPaid && activeTab === "payments" && (
        <div className="page-shell mt-4">
          {isHost ? (
            <HostPaymentsPanel gameId={game.id} gameTitle={game.title} settings={settings} />
          ) : (
            <PlayerPaymentsPanel
              gameId={game.id}
              settings={settings}
              // The place counts only when the flow status's own answer saw the verified payment too; a removed
              // player, or a status that has not caught up, gets the wording that claims neither.
              onRoster={viewerFlowStatus === "payment_verified" ? flowOnRoster : null}
            />
          )}
        </div>
      )}

      <div
        className={`page-shell mt-5 space-y-5 ${isPaid && activeTab !== "overview" ? "hidden" : ""}`}
      >
        {/* WP 2.0: the server-side invitation, with Accept and Decline (replaces the banner below). */}
        {inviteId && !isHost && (
          <GameInviteBanner
            inviteId={inviteId}
            viewerId={user?.id ?? null}
            onAnswered={() => void refreshStatus()}
          />
        )}
        {/* Invite deep-link banner (links from before WP 2.0) */}
        {isInvite &&
          !inviteId &&
          !isHost &&
          !spot &&
          !viewerCountsAsJoined &&
          !viewerPending &&
          (inviteExpired ? (
            <div
              className="rounded-2xl border border-coral/50 bg-coral/10 p-4 flex items-start gap-3"
              role="status"
              aria-live="polite"
              data-testid="invite-expired-banner"
            >
              <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-coral/20 text-coral">
                ⏰
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-bold">Invite expired</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  This invitation is no longer valid. Browse other open games to find one near you.
                </p>
                <Link
                  to="/discover"
                  className="mt-3 inline-flex items-center rounded-full bg-lime-gradient px-4 py-1.5 text-xs font-bold text-primary-foreground"
                >
                  Browse open games
                </Link>
              </div>
            </div>
          ) : (
            <div
              className="rounded-2xl border border-lime/40 bg-lime/10 p-4 flex items-start gap-3"
              role="status"
            >
              <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-lime/20 text-lime">
                🎟️
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-bold">You're invited to this game</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  The host invited you personally{inviteFrom ? "" : ""}. Tap{" "}
                  {parentAsk
                    ? `“${ASK_PARENT_LABEL}”`
                    : removedByHost
                      ? `“${REMOVED_ASK_LABEL}”`
                      : joinPolicyPending
                        ? "the button"
                        : requiresApproval
                          ? "“Request Spot”"
                          : isPaid
                            ? "“Pay Host”"
                            : "“Join Game”"}{" "}
                  below to confirm your spot.
                </p>
              </div>
            </div>
          ))}

        {/* Refund status for a payment the refund policy has been applied to. */}
        {!isHost &&
          (() => {
            const r = mySubs.find(
              (x) =>
                x.refund_status === "owed" ||
                x.refund_status === "refunded" ||
                x.refund_status === "kept",
            );
            if (!r) return null;
            const amt = `$${Number(r.refund_amount ?? 0).toFixed(2)}`;
            const copy =
              r.refund_status === "owed"
                ? {
                    title: `Refund owed to you · ${amt}`,
                    body: "The host has been told. They send it back directly in their payment app — BallaCity doesn't hold money.",
                    cls: "border-amber-500/40 bg-amber-500/10",
                  }
                : r.refund_status === "refunded"
                  ? {
                      title: `Refund sent · ${amt}`,
                      body: "The host marked your refund as sent. Check your payment app; if it hasn't arrived, message the host.",
                      cls: "border-lime/40 bg-lime/10",
                    }
                  : {
                      title: "Fee not refunded",
                      body: "Under the host's refund policy, this fee was kept.",
                      cls: "border-border bg-surface",
                    };
            return (
              <div
                className={`rounded-2xl border p-4 ${copy.cls}`}
                role="status"
                aria-live="polite"
              >
                <div className="font-display text-sm font-bold">{copy.title}</div>
                <p className="mt-0.5 text-xs text-muted-foreground">{copy.body}</p>
              </div>
            );
          })()}

        {/* Payment-required banner (shows when approved-but-unpaid or payment rejected) */}
        {!isHost && (
          <PaymentRequiredBanner
            gameId={gameId}
            settings={flowSettings ?? settings}
            status={viewerFlowStatus}
            takesPayment={!gameTakesNoPayment(gate.joinState, joined)}
          />
        )}

        {/* A player the host removed: what happened, and the way back (the request the main button sends). */}
        {!isHost && removedByHost && !myWait && (
          <GameRemovedBanner
            myReq={myReq}
            capReached={capReached}
            paymentVerified={isPaymentVerified}
            locked={gate.locked}
            full={spotsLeft <= 0}
          />
        )}

        <GameApprovalBanner
          capReached={capReached}
          fee={fee}
          game={game}
          isHost={isHost}
          isPaid={isPaid}
          myFlowStatus={viewerFlowStatus}
          onRoster={flowOnRoster}
          isIn={spot === "in"}
          myHoldLabel={myHoldLabel}
          myReq={myReq}
          myWait={myWait}
          guardedOpen={
            // Once a payment is under way the payment strip and banner take over.
            parentStep &&
            parentStep !== "waiting_parent" &&
            !(parentStep === "cleared" && latestSub)
              ? guardedOpenCopy(parentStep, {
                  isPaid,
                  declinedByGuardian: myReq?.reviewer_notes === "Declined by guardian",
                })
              : null
          }
          refreshStatus={refreshStatus}
          requiresApproval={requiresApproval && !removedByHost}
        />

        {/* Compact "Your status" strip for paid games — driven by shared flow
            status so it never disagrees with the banner above. Shown for any
            paid-flow state so an approved-but-unpaid player sees "Payment due"
            here too, not just after they've submitted proof. */}
        {!isHost &&
          isPaid &&
          (() => {
            const stripCopy: Partial<
              Record<string, { text: string; tone: "warn" | "info" | "ok" | "bad" }>
            > = {
              payment_pending: {
                text: myHoldLabel
                  ? `Approved · Pay host directly to lock your spot · ⏳ ${myHoldLabel}`
                  : "Approved · Pay host directly to lock your spot",
                tone: "warn",
              },
              payment_submitted: {
                text: "Proof sent · Awaiting host confirmation",
                tone: "info",
              },
              payment_rejected: {
                text: "Payment declined by host · Resubmit proof or message host",
                tone: "bad",
              },
              payment_verified: { text: verifiedStatusLine(flowOnRoster), tone: "ok" },
              confirmed: { text: "You're in! Payment confirmed", tone: "ok" },
            };
            const entry = stripCopy[viewerFlowStatus];
            if (!entry) return null;
            const toneClass =
              entry.tone === "ok"
                ? "border-lime/40 bg-lime/10 text-lime"
                : entry.tone === "warn"
                  ? "border-coral/40 bg-coral/10 text-coral"
                  : entry.tone === "info"
                    ? "border-lime/30 bg-lime/5 text-lime"
                    : "border-destructive/50 bg-destructive/10 text-destructive";
            return (
              <div
                className={`flex items-center gap-3 rounded-2xl border px-4 py-2.5 text-xs ${toneClass}`}
                role="status"
                aria-live="polite"
                data-testid="your-status-strip"
                data-status={viewerFlowStatus}
              >
                <span className="font-bold uppercase tracking-wider">Your status</span>
                <span className="text-foreground/80">·</span>
                <span className="font-semibold">{entry.text}</span>
              </div>
            );
          })()}

        {/* Policies + host trust, right under the facts and visible before any join action. A game that is cancelled or
            over has no more joining rules; its refund terms stay in GamePaymentTerms. */}
        {!isHost && !resolved.terminal && (
          <GamePolicySummary
            policy={viewerPolicy}
            paymentTerms={termsView}
            heading={ownSpot ? "Game policies" : undefined}
          />
        )}
        <HostTrustPanel trust={hostTrust} hostName={game.host.name} />

        {!resolved.terminal && !calendarInBlock && (
          <div className="flex justify-end">{addToCalendar}</div>
        )}

        {/* The facility, when the game is at one: hidden while VenueHostedAt draws nothing. */}
        <div className="overflow-hidden rounded-2xl border border-border bg-surface empty:hidden [&>div]:border-t-0">
          <VenueHostedAt orgId={game.orgId} />
        </div>

        {/* WP 2.1: the host invites players available near the game and follows their answers. */}
        {isHost && (
          <GameInvitesPanel
            game={game}
            hostId={settings?.host_id ?? game.hostUserId ?? null}
            rosterIds={liveRoster.map((p) => p.userId)}
          />
        )}

        <GameHostSection
          canReviewHost={canReviewHost}
          game={game}
          hostRep={hostRep}
          hostTeam={hostTeam}
          ownsViaGame={ownsViaGame}
          reviewsOpen={reviewsOpen}
          setReviewsOpen={setReviewsOpen}
          settings={settings}
        />

        {/* About */}
        <div>
          <h2 className="section-eyebrow text-muted-foreground mb-2">About the game</h2>
          <p className="text-sm leading-relaxed">{game.description}</p>
          {/* Safety: risk notice + safety reporting entry point */}
          <div className="mt-3 rounded-2xl border border-border bg-surface px-4 py-3">
            <div className="flex items-center gap-2 section-eyebrow text-muted-foreground">
              <ShieldAlert className="h-4 w-4 text-lime" aria-hidden /> Safety
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-muted-foreground">
              {RISK_ACKNOWLEDGMENT.text} Games are organized by the host — BallaCity does not
              supervise play or inspect venues.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link
                to="/safety"
                className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold"
              >
                Safety Center
              </Link>
              {!isHost && reportedHostId && (
                <button
                  type="button"
                  onClick={() => setReportGameOpen(true)}
                  className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold text-destructive"
                >
                  Report a safety issue
                </button>
              )}
            </div>
          </div>

          {game.equipment.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {game.equipment.map((e: string) => (
                <span
                  key={e}
                  className="rounded-full border border-border bg-surface px-3 py-1 text-xs"
                >
                  {e}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Discussion */}
        <div>
          <h2 className="section-eyebrow text-muted-foreground mb-2">Discussion</h2>
          <PostEngagement subjectType="game" subjectId={game.id} />
        </div>

        <GamePaymentTerms
          game={game}
          isPaid={isPaid}
          refundTerms={refundTerms}
          settings={settings}
          paymentTerms={termsView}
        />

        {/* Positions needed */}
        {game.positionsNeeded && Object.keys(game.positionsNeeded).length > 0 && (
          <div id="waitlist" className="scroll-mt-24">
            <div className="flex items-center justify-between mb-2">
              <h2 className="section-eyebrow text-muted-foreground">Positions needed</h2>
              <button
                type="button"
                onClick={() => setPositionRosterOpen(true)}
                className="text-xs font-semibold text-lime hover:underline"
                aria-label="View roster by position"
              >
                View roster
              </button>
            </div>
            {viewerGate.waitlistOpen && (
              <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">
                {viewerGate.reason} You can still join a waitlist below: pick the position you want
                and your name is listed there as “waiting”. Waitlist spots appear on this position
                chip for everyone, and the host pulls from it when a spot frees up.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {Object.entries(game.positionsNeeded).map(([name, count]) => {
                const filled = liveRoster.filter((p) => p.position === name).length;
                const remaining = Math.max(0, count - filled);
                const isFull = remaining === 0;
                const posWaitlist = waitlistEntries.filter((w) => w.position === name);
                const viewerOnWaitlist = !!user && posWaitlist.some((w) => w.userId === user.id);
                const canJoinAs =
                  !isParentMode &&
                  !isFull &&
                  !isHost &&
                  !isConfirmed &&
                  !joined &&
                  !isPending &&
                  !requiresApproval &&
                  !isPaid &&
                  !gate.locked &&
                  spotsLeft > 0 &&
                  !!user &&
                  (!parentStep || parentStep === "cleared");
                const canWaitlist =
                  !isParentMode &&
                  (isFull || viewerGate.waitlistOpen) &&
                  !isHost &&
                  !isConfirmed &&
                  !joined &&
                  viewerGate.waitlistOpen &&
                  !!user;
                return (
                  <div key={name} className="inline-flex items-center gap-1">
                    <span
                      className={
                        isFull
                          ? "inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted-foreground line-through"
                          : "inline-flex items-center gap-1.5 rounded-full border border-lime/40 bg-lime/10 px-3 py-1 text-xs font-semibold text-lime"
                      }
                      aria-label={
                        isFull
                          ? `${name}: filled, ${posWaitlist.length} on waitlist`
                          : `${name}: ${remaining} of ${pluralize(count, "spot")} remaining`
                      }
                    >
                      <span>{name}</span>
                      <span
                        className={
                          isFull
                            ? "rounded-full bg-secondary px-1.5 py-0.5 text-[10px] tabular-nums"
                            : "rounded-full bg-lime/20 px-1.5 py-0.5 text-[10px] tabular-nums"
                        }
                      >
                        {isFull ? "Filled" : `${remaining} of ${count} left`}
                      </span>
                      {isFull && posWaitlist.length > 0 && (
                        <span className="rounded-full bg-coral/20 px-1.5 py-0.5 text-[10px] font-semibold text-coral tabular-nums normal-case">
                          {posWaitlist.length} waiting
                        </span>
                      )}
                    </span>
                    {canJoinAs && (
                      <button
                        type="button"
                        disabled={processing}
                        onClick={() => {
                          void leaveWaitlist(game.id, name).catch(() => {});
                          handleJoin(name);
                        }}
                        aria-label={`Join as ${name}`}
                        className="rounded-full border border-lime bg-lime px-2.5 py-1 text-[11px] font-bold text-background hover:opacity-90 active:scale-95 transition disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        Join as {name}
                      </button>
                    )}
                    {canWaitlist && !viewerOnWaitlist && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await joinWaitlist(game.id, name);
                            recordFirstSuccess(user?.id);
                            toast.success(`You're on the ${name} waitlist.`);
                            const gameHostId = settings?.host_id ?? game.hostUserId ?? null;
                            if (gameHostId && user && gameHostId !== user.id) {
                              const who =
                                myProfile?.name || emailLocalPart(user.email) || "A player";
                              void createNotification({
                                user_id: gameHostId,
                                type: "waitlist_join",
                                title: `${who} joined the ${name} waitlist`,
                                body: `${game.title}`,
                                link: `/games/${game.id}`,
                              }).catch(() => {});
                            }
                          } catch (e: any) {
                            toast.error(
                              errorText(e) === WAITLIST_SIGN_IN
                                ? WAITLIST_SIGN_IN
                                : userErrorMessage(
                                    e,
                                    "Couldn't join the waitlist. Please try again.",
                                  ),
                            );
                          }
                        }}
                        aria-label={`Join ${name} waitlist`}
                        className="rounded-full border border-coral/60 bg-coral/10 px-2.5 py-1 text-[11px] font-bold text-coral hover:bg-coral/20 active:scale-95 transition"
                      >
                        Join waitlist
                      </button>
                    )}
                    {viewerOnWaitlist &&
                      !isHost &&
                      (() => {
                        const mineHere = posWaitlist.find((w) => w.userId === user!.id);
                        return mineHere && mineHere.status !== "waiting" ? (
                          <WaitlistStatusPill status={mineHere.status} />
                        ) : null;
                      })()}
                    {viewerOnWaitlist && !isHost && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await leaveWaitlist(game.id, name);
                            toast(`Removed from the ${name} waitlist.`);
                          } catch (e: any) {
                            toast.error(
                              userErrorMessage(e, "Couldn't leave the waitlist. Please try again."),
                            );
                          }
                        }}
                        aria-label={`Leave ${name} waitlist`}
                        className="rounded-full border border-coral bg-coral px-2.5 py-1 text-[11px] font-bold text-background hover:opacity-90 active:scale-95 transition"
                      >
                        Leave waitlist
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {(() => {
              if (!user || isHost) return null;
              const mine = waitlistEntries.filter((w) => w.userId === user.id);
              if (mine.length === 0) return null;
              return (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-coral/40 bg-coral/5 px-3 py-2">
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    You’re on the waitlist for{" "}
                    <span className="font-semibold text-foreground">
                      {mine.map((w) => w.position).join(", ")}
                    </span>
                    . We’ll notify you if a spot opens up.
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await Promise.all(mine.map((w) => leaveWaitlist(game.id, w.position)));
                        toast(
                          mine.length > 1
                            ? "Removed from all waitlists for this game."
                            : `Removed from the ${mine[0]!.position} waitlist.`,
                        );
                      } catch (e: any) {
                        toast.error(
                          userErrorMessage(e, "Couldn't leave the waitlist. Please try again."),
                        );
                      }
                    }}
                    aria-label={mine.length > 1 ? "Leave all waitlists" : "Leave waitlist"}
                    className="rounded-full border border-coral bg-coral px-3 py-1.5 text-[11px] font-bold text-background hover:opacity-90 active:scale-95 transition"
                  >
                    {mine.length > 1 ? "Leave all waitlists" : "Leave waitlist"}
                  </button>
                </div>
              );
            })()}
          </div>
        )}

        <Sheet open={positionRosterOpen} onOpenChange={setPositionRosterOpen}>
          <SheetContent side="right" className="w-[min(100%,28rem)] overflow-y-auto">
            <SheetHeader>
              <SheetTitle>Roster by position</SheetTitle>
              <SheetDescription>
                {effectiveJoined}/{game.maxPlayers} confirmed
                {game.positionsNeeded && Object.keys(game.positionsNeeded).length > 0
                  ? " — grouped by role"
                  : null}
              </SheetDescription>
            </SheetHeader>

            <div className="mt-4 space-y-4">
              {Object.entries(game.positionsNeeded ?? {}).map(([name, count]) => {
                const filledPlayers = liveRoster.filter((p) => p.position === name);
                const remaining = Math.max(0, count - filledPlayers.length);
                const isFull = remaining === 0;
                const posWait = waitlistEntries.filter((w) => w.position === name);
                return (
                  <div key={name} className="rounded-2xl border border-border bg-surface p-3">
                    <div className="flex items-center justify-between mb-2">
                      <div className="font-display font-bold">{name}</div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold tabular-nums ${
                          isFull ? "bg-secondary text-muted-foreground" : "bg-lime/20 text-lime"
                        }`}
                      >
                        {isFull ? "Filled" : `${remaining} of ${count} left`}
                      </span>
                    </div>
                    {filledPlayers.length === 0 ? (
                      <div className="text-xs text-muted-foreground">No one confirmed yet.</div>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {filledPlayers.map((p) => (
                          <div key={p.userId} className="flex items-center gap-2">
                            <UserAvatar
                              name={p.displayName}
                              initials={p.avatarInitials}
                              avatarUrl={p.avatarUrl}
                              size="sm"
                            />
                            <span className="text-sm">{p.displayName}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <WaitlistManager
                      entries={posWait}
                      isHost={isHost}
                      gameTitle={game.title}
                      gameId={game.id}
                      spotsLeft={remaining}
                    />
                  </div>
                );
              })}

              {(() => {
                const namedPositions = new Set(Object.keys(game.positionsNeeded ?? {}));
                const unassigned = liveRoster.filter(
                  (p) => !p.position || !namedPositions.has(p.position),
                );
                if (unassigned.length === 0) return null;
                return (
                  <div className="rounded-2xl border border-dashed border-border bg-surface p-3">
                    <div className="font-display font-bold mb-2">Unassigned</div>
                    <div className="flex flex-col gap-2">
                      {unassigned.map((p) => (
                        <div key={p.userId} className="flex items-center gap-2">
                          <UserAvatar
                            name={p.displayName}
                            initials={p.avatarInitials}
                            avatarUrl={p.avatarUrl}
                            size="sm"
                          />
                          <span className="text-sm">{p.displayName}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}
            </div>
          </SheetContent>
        </Sheet>

        <GamePlayersSection
          applyOptimisticReview={applyOptimisticReview}
          effectiveJoined={effectiveJoined}
          game={game}
          isHost={isHost}
          liveRoster={liveRoster}
          meId={meId}
          pendingCount={pendingCount}
          players={players}
          spotsLeft={spotsLeft}
          viewerPending={viewerPending}
        />
      </div>

      {/* Host controls */}
      {isHost && (
        <div
          className={`page-shell mt-4 space-y-3 ${isPaid && activeTab !== "overview" ? "hidden" : ""}`}
        >
          {!game.cancelledAt &&
            game.status !== "cancelled" &&
            !game.completedAt &&
            Math.abs(new Date(game.date).getTime() - Date.now()) < 24 * 60 * 60 * 1000 && (
              <GameDayActionSheet
                gameId={game.id}
                gameTitle={game.title}
                startsAt={game.date}
                isPaid={isPaid}
                fee={fee}
                hostId={user?.id ?? ""}
                roster={liveRoster}
                approvedPlayerIds={hostRequests
                  .filter((r) => r.status === "approved")
                  .map((r) => r.player_id)}
                busyId={attendanceBusy}
                onMarkAttendance={(id, v) => void handleAttendance(id, v)}
              />
            )}
          {/* Manage game: edit, start, close joining */}
          <div className="rounded-2xl border border-border bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-sm">Manage game</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {gate.joinState === "in_progress"
                    ? "In progress — signups locked."
                    : gate.joinState === "completed"
                      ? "This game has ended."
                      : gate.joinState === "closed_by_host"
                        ? "Joining is closed. Reopen to accept more players."
                        : gate.joinState === "closed_cutoff"
                          ? gate.reason
                          : "Edit details, start the game, or close joining when full."}
                </p>
              </div>
              <span
                className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-1 micro-label ${
                  gate.joinState === "in_progress"
                    ? "bg-coral/15 text-coral border border-coral/40"
                    : gate.joinState === "completed"
                      ? "bg-secondary text-muted-foreground border border-border"
                      : gate.locked
                        ? "bg-secondary text-muted-foreground border border-border"
                        : "bg-lime/15 text-lime border border-lime/40"
                }`}
              >
                {gate.joinState === "in_progress"
                  ? "In progress"
                  : gate.joinState === "completed"
                    ? "Ended"
                    : gate.locked
                      ? "Signup closed"
                      : "Scheduled"}
              </span>
            </div>
            <div className="mt-3">
              <label
                htmlFor="signup-cutoff"
                className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
              >
                Signup cutoff
              </label>
              <select
                id="signup-cutoff"
                value={String(game.signupCutoffMin ?? 0)}
                onChange={(e) => {
                  const v = Number(e.target.value) || 0;
                  hostSetting.save(game.id, { signupCutoffMin: v } as never, {
                    saved:
                      v > 0
                        ? `Signups will close ${cutoffAmountLabel(v)} before start.`
                        : "Signup cutoff turned off.",
                    failed: "Couldn't save the signup cutoff. Try again.",
                  });
                }}
                disabled={hostSetting.saving || gate.joinState === "completed"}
                className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm disabled:opacity-50"
              >
                {SIGNUP_CUTOFF_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-muted-foreground">
                New signups stop automatically this long before kickoff. Approved players can still
                pay.
              </p>
            </div>
            <div className="mt-3">
              <label
                htmlFor="cancel-cutoff"
                className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
              >
                Cancellation cutoff
              </label>
              <select
                id="cancel-cutoff"
                value={String(normalizeCutoff(game.cancelCutoffMin))}
                onChange={(e) => {
                  const v = Number(e.target.value) || 0;
                  hostSetting.save(game.id, { cancelCutoffMin: v } as never, {
                    saved:
                      v > 0
                        ? `Cancellations within ${cutoffAmountLabel(v)} of start will count as late.`
                        : "Players can cancel any time without a late mark.",
                    failed: "Couldn't save the cancellation cutoff. Try again.",
                  });
                }}
                disabled={hostSetting.saving || gate.joinState === "completed"}
                className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm disabled:opacity-50"
              >
                {CANCEL_CUTOFF_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Players can still cancel after this, but it's recorded as a late cancellation and
                counts against their reliability like a no-show.
              </p>
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setEditOpen(true)}
                disabled={hostSetting.saving || game.status === "completed"}
                className="inline-flex flex-col items-center justify-center gap-1 rounded-xl border border-border bg-background py-2.5 text-xs font-semibold disabled:opacity-50"
              >
                <Pencil className="h-4 w-4" /> Edit
              </button>
              <button
                type="button"
                onClick={() => {
                  if (game.status === "in_progress") {
                    // Completion goes through the RPC so the database stamps
                    // completed_at, locks joins and opens attendance marking.
                    void (async () => {
                      try {
                        await completeGame(game.id);
                        await updateHostedGame(game.id, {
                          status: "completed",
                          completedAt: new Date().toISOString(),
                          joinsClosed: true,
                        });
                        toast.success("Game marked as ended. You can now mark attendance.");
                      } catch (err) {
                        toast.error(
                          userErrorMessage(err, "Couldn't end this game. Please try again."),
                        );
                      }
                    })();
                  } else {
                    hostSetting.save(
                      game.id,
                      { status: "in_progress", joinsClosed: true },
                      {
                        saved: "Game started. Have fun!",
                        failed: "Couldn't save that change. Try again.",
                      },
                    );
                  }
                }}
                disabled={hostSetting.saving || game.status === "completed"}
                className="inline-flex flex-col items-center justify-center gap-1 rounded-xl border border-lime/40 bg-lime/10 text-lime py-2.5 text-xs font-bold disabled:opacity-50"
              >
                <Play className="h-4 w-4" />
                {game.status === "in_progress" ? "End game" : "Start game"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !game.joinsClosed;
                  hostSetting.save(
                    game.id,
                    { joinsClosed: next },
                    {
                      saved: next ? "Joining closed." : "Joining reopened.",
                      failed: "Couldn't save that change. Try again.",
                    },
                  );
                }}
                disabled={
                  hostSetting.saving || (game.status !== "scheduled" && game.status !== undefined)
                }
                className="inline-flex flex-col items-center justify-center gap-1 rounded-xl border border-border bg-background py-2.5 text-xs font-semibold disabled:opacity-50"
              >
                {game.joinsClosed ? (
                  <>
                    <Unlock className="h-4 w-4" /> Reopen
                  </>
                ) : (
                  <>
                    <Lock className="h-4 w-4" /> Close joins
                  </>
                )}
              </button>
            </div>
            {!game.isPrivate ? (
              <div className="mt-2">
                <ListingVisibilityToggle kind="game" id={game.id} />
              </div>
            ) : (
              <p className="mt-2 rounded-xl border border-border bg-background px-3 py-2 text-[11px] text-muted-foreground">
                Private game: only people you invite can see it. Invite players from their
                availability card on the{" "}
                <Link to="/players" className="font-semibold underline">
                  Players tab
                </Link>
                .
              </p>
            )}
            {!game.cancelledAt && game.status !== "cancelled" ? (
              <button
                type="button"
                onClick={() => setCancelOpen(true)}
                disabled={game.status === "completed" || !!game.completedAt}
                className="mt-2 w-full inline-flex items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400 py-2.5 text-xs font-bold disabled:opacity-50"
              >
                <Ban className="h-4 w-4" /> Cancel game
              </button>
            ) : null}
            {(() => {
              // Deleting removes the game without telling anyone; once players are in,
              // Cancel is the one that notifies them (and handles refunds).
              const hasPlayers =
                liveRoster.length > 0 ||
                (liveParticipantCount ?? 0) > 0 ||
                (game.joined ?? 0) > 0 ||
                hostRequests.some((r) => r.status === "approved");
              return (
                <>
                  <button
                    type="button"
                    disabled={hasPlayers}
                    onClick={async () => {
                      if (
                        !window.confirm(
                          "Delete this game for good? Nobody has joined yet. This can't be undone.",
                        )
                      )
                        return;
                      try {
                        await deleteHostedGame(game.id);
                        toast.success("Game deleted.");
                        nav({ to: "/feed", replace: true });
                      } catch {
                        toast.error("Couldn't delete this game.");
                      }
                    }}
                    // Solid destructive-strong behind white text (4.8:1). Coral text on its own 10% tint
                    // over the card read 4.4:1, under WCAG AA (destructive-contrast.test.ts).
                    className="mt-2 w-full inline-flex items-center justify-center gap-2 rounded-xl bg-destructive-strong text-destructive-foreground py-2.5 text-xs font-bold disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" /> Delete game
                  </button>
                  {hasPlayers ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      Players are signed up, so this game can only be cancelled. Cancelling tells
                      everyone on the roster.
                    </p>
                  ) : null}
                </>
              );
            })()}
          </div>

          {hostRequests.length > 0 ? (
            <div>
              <h2 className="section-eyebrow text-muted-foreground mb-2">
                Pickup requests · {hostRequests.filter((r) => r.status === "pending").length}{" "}
                pending
              </h2>
              {guardianNeeds.failed ? (
                // No answer on which requests need a parent too: said, never shown as none.
                <ErrorState
                  className="mb-2 rounded-lg px-4 py-5"
                  title="Couldn't load parent approvals."
                  description="It's usually temporary — try again in a moment."
                  onRetry={guardianNeeds.retry}
                  retryBusy={guardianNeeds.fetching}
                />
              ) : null}
              <div className="space-y-2">
                {hostRequests.map((r) => (
                  <HostRequestRow
                    key={r.id}
                    req={r}
                    ageReq={ageReq}
                    gameTitle={game.title}
                    onOptimistic={applyOptimisticReview}
                    guardian={guardianNeedByRequest.get(r.id)}
                  />
                ))}
              </div>
            </div>
          ) : requiresApproval ? (
            <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-3 text-xs text-muted-foreground">
              No pickup requests yet. You'll see them here as players request a spot.
            </div>
          ) : null}

          {/* Players at the ask limit with no request row (a cancelled third ask): the host can let them ask again. */}
          <AskLimitedPlayersSection
            gameId={game.id}
            requestsKey={hostRequests.map((r) => `${r.id}:${r.status}`).join(",")}
          />

          {/* Roster (host view) */}
          <div>
            {(() => {
              // Approved requests, the live roster and placeholders while it loads (src/lib/roster-count.ts).
              const {
                approvedReqs,
                awaitingPaymentReqs,
                rosterFromLive,
                fallbackPlaceholderCount,
                totalConfirmed,
              } = hostRosterView({
                liveRoster,
                liveParticipantCount,
                cachedJoined: game.joined,
                requests: hostRequests,
                isPaid,
              });
              return (
                <>
                  <h2 className="section-eyebrow text-muted-foreground mb-2">
                    Roster · {totalConfirmed} / {game.maxPlayers}
                  </h2>

                  {/* Attendance: host-only, opens at start time. Feeds the
                      host's real attendance rate on the trust panel. The host's
                      attendance prompt (WP 5.6) links here: #attendance. */}
                  {isHost &&
                  !game.cancelledAt &&
                  liveRoster.length > 0 &&
                  Date.now() >= new Date(game.date).getTime() ? (
                    <HashScrollTarget
                      id="attendance"
                      className="mb-3 scroll-mt-24 rounded-2xl border border-border bg-surface p-3"
                    >
                      <div className="section-eyebrow text-muted-foreground">Attendance</div>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        Mark who showed up. This builds your host reliability score.
                      </p>
                      <div className="mt-2 space-y-1.5">
                        {liveRoster.map((p) => (
                          <div key={`att-${p.userId}`} className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-xs font-semibold">
                              {p.displayName}
                            </span>
                            <button
                              type="button"
                              aria-label={`Mark ${p.displayName} present`}
                              aria-pressed={p.attended === true}
                              disabled={attendanceBusy === p.userId}
                              onClick={() => void handleAttendance(p.userId, true)}
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-bold disabled:opacity-50 ${
                                p.attended === true
                                  ? "border-lime/40 bg-lime/10 text-lime"
                                  : "border-border bg-background text-muted-foreground"
                              }`}
                            >
                              <UserCheck className="h-3.5 w-3.5" /> Present
                            </button>
                            <button
                              type="button"
                              aria-label={`Mark ${p.displayName} as a no-show`}
                              aria-pressed={p.attended === false}
                              disabled={attendanceBusy === p.userId}
                              onClick={() => void handleAttendance(p.userId, false)}
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-bold disabled:opacity-50 ${
                                p.attended === false
                                  ? "border-coral/40 bg-coral/10 text-coral"
                                  : "border-border bg-background text-muted-foreground"
                              }`}
                            >
                              <UserX className="h-3.5 w-3.5" /> No-show
                            </button>
                          </div>
                        ))}
                      </div>
                    </HashScrollTarget>
                  ) : null}
                  <div className="space-y-2">
                    {totalConfirmed === 0 ? (
                      <div className="rounded-2xl border border-dashed border-border bg-surface/40 p-3 text-xs text-muted-foreground">
                        No confirmed players yet.
                      </div>
                    ) : (
                      <>
                        {approvedReqs.map((r) => (
                          <RosterPlayerRow
                            key={r.id}
                            req={r}
                            gameTitle={game.title}
                            feeRequired={isPaid}
                            fee={fee}
                            holdMinutes={settings?.payment_hold_minutes ?? null}
                            gameStartsAt={holdsReleaseUntil(game)}
                            onOptimistic={applyOptimisticReview}
                          />
                        ))}
                        {rosterFromLive.map((p) => {
                          const canRemove = isHost && user && p.userId !== user.id;
                          const isRemoving = removingId === p.userId;
                          return (
                            <div
                              key={`live-${p.userId}`}
                              className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3"
                            >
                              <Link
                                to="/players/$userId"
                                params={{ userId: p.userId }}
                                className="flex flex-1 items-center gap-3 min-w-0 hover:opacity-90"
                              >
                                <div className="grid h-10 w-10 place-items-center overflow-hidden rounded-full bg-secondary text-xs font-bold">
                                  {p.avatarUrl ? (
                                    <img
                                      src={p.avatarUrl}
                                      alt={p.displayName}
                                      className="h-full w-full object-cover"
                                      loading="lazy"
                                    />
                                  ) : (
                                    p.avatarInitials
                                  )}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="text-sm font-semibold truncate">
                                    {p.displayName}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground">
                                    Joined {new Date(p.joinedAt).toLocaleString()}
                                  </div>
                                </div>
                              </Link>
                              {canRemove ? (
                                <button
                                  type="button"
                                  aria-label={`Remove ${p.displayName} from roster`}
                                  disabled={isRemoving}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setRemoveTarget({ userId: p.userId, name: p.displayName });
                                  }}
                                  className="grid h-8 w-8 place-items-center rounded-full border border-border text-muted-foreground hover:border-coral/60 hover:text-coral disabled:opacity-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              ) : null}
                            </div>
                          );
                        })}

                        {Array.from({ length: fallbackPlaceholderCount }).map((_, i) => (
                          <div
                            key={`ph-${i}`}
                            className="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3"
                          >
                            <div className="grid h-10 w-10 place-items-center rounded-full bg-secondary text-xs font-bold">
                              {["MC", "AG", "JK", "RC", "TB", "SO", "PN", "DP", "EL", "VM"][i % 10]}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-semibold truncate">Player</div>
                              <div className="text-[11px] text-muted-foreground">
                                Loading roster…
                              </div>
                            </div>
                          </div>
                        ))}
                      </>
                    )}
                  </div>

                  {awaitingPaymentReqs.length > 0 && (
                    <div className="mt-4">
                      <h2 className="section-eyebrow text-amber-500 mb-2">
                        Awaiting payment · {awaitingPaymentReqs.length}
                      </h2>
                      <p className="mb-2 text-[11px] text-muted-foreground">
                        Approved, but their spot isn't locked until you confirm their payment.
                      </p>
                      <div className="space-y-2">
                        {awaitingPaymentReqs.map((r) => (
                          <RosterPlayerRow
                            key={r.id}
                            req={r}
                            gameTitle={game.title}
                            feeRequired={isPaid}
                            fee={fee}
                            holdMinutes={settings?.payment_hold_minutes ?? null}
                            gameStartsAt={holdsReleaseUntil(game)}
                            onOptimistic={applyOptimisticReview}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Sticky CTA */}
      <div
        ref={clearOfHelpLauncher}
        className="fixed bottom-[calc(env(safe-area-inset-bottom)+6rem)] left-0 right-0 z-30 px-4 pb-[max(env(safe-area-inset-bottom),0.75rem)] pt-3 backdrop-blur-xl bg-background/80 border-t border-border"
      >
        <div className="mx-auto w-[min(100%,28rem)]">
          {!isParentMode && !isHost && !joined && !isPending && !isConfirmed && !isApproved && (
            <JoinBlockedReason gate={viewerGate} className="mb-2" waitlistHint />
          )}
          {ageNotice && !spot && !isConfirmed && !isApproved && (
            <p className="mb-2 text-[11px] font-medium text-muted-foreground" role="status">
              🎂 {ageNotice}
            </p>
          )}
          {/* Only beside "Request Spot": a hidden member's name goes to the host with the request. */}
          {asksHostForSpot && <HostSeesNameNotice className="mb-2" />}
          <div className="flex items-center gap-2">
            <button
              disabled={messaging || !messagingDecision.allowed}
              aria-label="Message the host"
              onClick={() => void messageHost()}
              className="grid h-12 w-12 place-items-center rounded-2xl border border-border bg-surface disabled:opacity-50"
            >
              <MessageCircle className="h-5 w-5" />
            </button>
            {!isParentMode && !isHost && (
              // The one place that says it aloud when the viewer's own state changes. It stays while its content is
              // swapped (a button, a link, "You're in"): a region that arrives with its text is not read.
              <div className="flex min-w-0 flex-1" aria-live="polite">
                {(() => {
                  // Locked games (started / host-closed / inside the blackout window)
                  // block NEW joins, but keep leave/cancel and payment actions live.
                  // An approval does not reopen a cancelled game, or an ended one to a player without a place: the
                  // server refuses them a place and PayPal refuses the payment (gameTakesNoPayment).
                  // A player on the roster who still owes the fee on a cancelled game gets the disabled "Cancelled"
                  // button too, not "Pay Host" (unpaidOnGameTakingNoPayment).
                  const lockedForNewJoin =
                    (gate.locked &&
                      !joined &&
                      !isPending &&
                      !isConfirmed &&
                      (!isApproved || gameTakesNoPayment(gate.joinState, joined))) ||
                    unpaidOnGameTakingNoPayment({
                      joinState: gate.joinState,
                      holdsPlace: joined,
                      isPaid,
                      paymentCleared,
                      pending: isPending,
                    });
                  const alreadyInFlow = joined || isPending || isConfirmed;
                  // A parent/guardian must approve this account before a NEW
                  // join; leaving/withdrawing a join made before consent was
                  // revoked stays available.
                  const consentBlocksNewJoin = !alreadyInFlow && !participationDecision.allowed;
                  const canJoinAction = alreadyInFlow || spotsLeft > 0;
                  const waitlistCta =
                    spotsLeft <= 0 &&
                    !alreadyInFlow &&
                    !lockedForNewJoin &&
                    !consentBlocksNewJoin &&
                    viewerGate.waitlistOpen;
                  // A new join, request or payment waits for the host's join policy (joinPolicyPending): until then the
                  // button reads "Checking…" and does nothing, rather than offering "Request Spot" on a game that may
                  // need no approval. A player on the roster of a paid game waits too: their button depends on it.
                  const policyPendingForNewJoin =
                    joinPolicyPending &&
                    !lockedForNewJoin &&
                    !consentBlocksNewJoin &&
                    (spotsLeft > 0 || joined);
                  const buttonDisabled =
                    requesting ||
                    processing ||
                    (!canJoinAction && !waitlistCta) ||
                    lockedForNewJoin ||
                    consentBlocksNewJoin ||
                    policyPendingForNewJoin;
                  const hasPaymentAttempt =
                    latestSub?.status === "pending" || latestSub?.status === "rejected";
                  const canEnterPaymentFlow =
                    spotsLeft > 0 || joined || hasPaymentAttempt || isApproved;
                  // The paid CTA is a link straight to /pay, so handleJoin's checks never run for it: a locked game or a
                  // consent-blocked account gets the disabled button below instead ("Signup closed", "Parent approval
                  // needed"), as on the button path. The pay page asks again (payEntryView) for a direct visit.
                  const paymentAction = payHostLinkShown({
                    joinState: gate.joinState,
                    holdsPlace: joined,
                    paymentPending: latestSub?.status === "pending",
                    isPaid,
                    paymentCleared,
                    approvalCleared,
                    canEnterPaymentFlow,
                    parentAsk: !!parentAsk,
                    lockedForNewJoin,
                    consentBlocksNewJoin,
                  });
                  const paymentSearch: { invite?: true; from?: string } = {};
                  if (isInvite) paymentSearch.invite = true;
                  if (inviteFrom) paymentSearch.from = inviteFrom;
                  const paymentCtaLabel =
                    latestSub?.status === "pending"
                      ? "Payment pending · View status"
                      : latestSub?.status === "rejected"
                        ? "Payment rejected · Pay again"
                        : `Pay Host · $${fee.toFixed(2)}`;
                  const LiveSpots = () => (
                    <span
                      className="inline-flex items-baseline"
                      aria-live="polite"
                      aria-atomic="true"
                      aria-label={`${spotsLeft} spot${spotsLeft === 1 ? "" : "s"} left`}
                    >
                      <AnimatePresence mode="popLayout" initial={false}>
                        <motion.span
                          key={spotsLeft}
                          initial={{ y: -6, opacity: 0 }}
                          animate={{ y: 0, opacity: 1 }}
                          exit={{ y: 6, opacity: 0 }}
                          transition={{ duration: 0.18 }}
                          className="tabular-nums"
                        >
                          {spotsLeft}
                        </motion.span>
                      </AnimatePresence>
                      <span className="ml-1">spot{spotsLeft === 1 ? "" : "s"} left</span>
                    </span>
                  );
                  if (myWait?.onParent && !myWait.onHost) {
                    return (
                      <div className="flex-1">
                        <button
                          type="button"
                          disabled
                          aria-disabled
                          className="flex w-full items-center justify-center gap-2 rounded-2xl border border-coral/40 bg-surface py-3.5 font-bold text-coral opacity-80"
                        >
                          <Clock className="h-4 w-4" /> Waiting for your parent
                        </button>
                        <div className="mt-1.5 text-center">
                          <LeaveFlowButton gameId={game.id} gameTitle={game.title} variant="link" />
                        </div>
                      </div>
                    );
                  }
                  if (paymentAction) {
                    return (
                      <motion.div whileTap={{ scale: 0.97 }} className="flex-1">
                        <Link
                          to="/games/$gameId/pay"
                          params={{ gameId: game.id }}
                          search={paymentSearch}
                          className="flex w-full items-center justify-center gap-2 rounded-2xl bg-lime-gradient py-3.5 font-bold text-primary-foreground glow-lime transition-colors"
                        >
                          <Wallet className="h-4 w-4" /> {paymentCtaLabel}
                        </Link>
                        {/* Approved but not paid yet: a way out without opening the pay page. */}
                        <div className="mt-1.5 text-center">
                          <LeaveFlowButton gameId={game.id} gameTitle={game.title} variant="link" />
                        </div>
                      </motion.div>
                    );
                  }
                  if (spot) {
                    // A state, not a button: "Leave game" is in the block at the top.
                    return (
                      <p
                        data-testid="viewer-spot"
                        className={`flex flex-1 items-center justify-center gap-2 rounded-2xl border px-3 py-3.5 text-center font-bold ${
                          resolved.terminal
                            ? "border-border bg-surface text-muted-foreground"
                            : "border-lime/40 bg-lime/15 text-lime"
                        }`}
                      >
                        {resolved.terminal ? (
                          resolved.status === "cancelled" ? (
                            "Cancelled"
                          ) : (
                            "Game ended"
                          )
                        ) : (
                          <>
                            <Check className="h-4 w-4 shrink-0" aria-hidden /> {SPOT_LABEL[spot]}
                          </>
                        )}
                      </p>
                    );
                  }
                  return (
                    <motion.button
                      whileTap={{ scale: 0.97 }}
                      onClick={() => {
                        if (policyPendingForNewJoin) return;
                        if (consentBlocksNewJoin) {
                          toast.error(
                            participationDecision.reason ||
                              "A parent or guardian must approve this account first.",
                          );
                          return;
                        }
                        if (waitlistCta) {
                          document
                            .getElementById("waitlist")
                            ?.scrollIntoView({ behavior: "smooth", block: "start" });
                          return;
                        }
                        const wantsFreeJoin =
                          !joined &&
                          !isPending &&
                          spotsLeft > 0 &&
                          !(requiresApproval && !isApproved) &&
                          !isPaid &&
                          !parentAsk;
                        if (joined && !isPaid) {
                          // On the roster with a request still open: the button reads "Request pending", and taking that
                          // back leaves the game too (executeJoinAction), so it asks first, like "Leave game".
                          setConfirmAction("leave");
                          return;
                        }
                        if (wantsFreeJoin) {
                          // Refuse before "Join this game?" too, not after it.
                          const refusal = joinPreflightRefusal(joinPreflight);
                          if (refusal) {
                            refuseJoin(refusal);
                            return;
                          }
                          void handleJoin(undefined, { confirm: true });
                          return;
                        }
                        void handleJoin();
                      }}
                      disabled={buttonDisabled}
                      aria-disabled={buttonDisabled}
                      className={`flex-1 rounded-2xl py-3.5 font-bold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
                        isPending
                          ? "bg-surface border border-coral/40 text-coral"
                          : joined
                            ? "bg-surface border border-lime/40 text-lime"
                            : lockedForNewJoin || spotsLeft <= 0 || consentBlocksNewJoin
                              ? "bg-surface border border-border text-muted-foreground"
                              : "bg-lime-gradient text-primary-foreground glow-lime"
                      }`}
                    >
                      {isPending ? (
                        <>
                          <Clock className="h-4 w-4" />{" "}
                          {latestSub?.status === "pending"
                            ? "Payment pending · Tap to withdraw"
                            : "Request pending · Tap to cancel"}
                        </>
                      ) : consentBlocksNewJoin ? (
                        <>
                          <Lock className="h-4 w-4" /> Parent approval needed
                        </>
                      ) : lockedForNewJoin ? (
                        <>
                          <Lock className="h-4 w-4" />{" "}
                          {gate.joinState === "in_progress"
                            ? "In progress"
                            : gate.joinState === "completed"
                              ? "Game ended"
                              : gate.joinState === "cancelled"
                                ? "Cancelled"
                                : "Signup closed"}
                        </>
                      ) : spotsLeft <= 0 && !policyPendingForNewJoin ? (
                        <>
                          <span
                            className="inline-block h-2 w-2 rounded-full bg-coral animate-pulse"
                            aria-hidden
                          />
                          Join Waitlist
                        </>
                      ) : checkingRiskAck || policyPendingForNewJoin ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Checking…
                        </>
                      ) : parentAsk ? (
                        <>
                          {parentStep === "declined" ? ASK_PARENT_AGAIN_LABEL : ASK_PARENT_LABEL} ·{" "}
                          <LiveSpots />
                        </>
                      ) : requiresApproval && !isApproved ? (
                        removedByHost ? (
                          <>{REMOVED_ASK_LABEL}</>
                        ) : (
                          <>
                            Request Spot · <LiveSpots />
                          </>
                        )
                      ) : isPaid ? (
                        <>
                          <Wallet className="h-4 w-4" /> Pay Host · ${fee.toFixed(2)}
                        </>
                      ) : (
                        <>
                          Join Game · <LiveSpots />
                        </>
                      )}
                    </motion.button>
                  );
                })()}
              </div>
            )}
          </div>
        </div>
      </div>

      {isHost && editOpen && (
        <EditGameModal
          // One editor per game: its fields start from that game. It is not remounted when the settings arrive,
          // which threw away what the host had typed: it keeps its payment fields closed until they are read, then
          // opens them on what was read (EditGameModal).
          key={game.id}
          game={game}
          hostId={settings?.host_id ?? game.hostUserId ?? user?.id ?? ""}
          settings={settings}
          settingsLoaded={settingsKnown}
          settingsRetrying={settingsRetrying}
          onClose={() => setEditOpen(false)}
          onSettingsSaved={(s) => {
            // The saved settings are newer than any settings read already out, so the save claims
            // a read number of its own and a read sent before it cannot answer after and undo it.
            setSettingsReadFor(settingsReadKey);
            claimLocalWrite(settingsReads);
            setSettings(s);
          }}
          onSettingsUnknown={() => {
            // The save may have changed the settings and their row did not come back, so the copy held here is from
            // before it. It stops counting as read, and the editor next opens on a fresh read. A read sent before the
            // save could still answer with the old row; the claim keeps it from landing and marking it read again.
            claimLocalWrite(settingsReads);
            setSettingsReadFor(null);
            // The claim also drops a read already out that may carry the newer row, and the editor's own read runs
            // only while it is open. The host may have closed it during the Save, so the page reads them again now.
            // This read takes its number when it is sent, after the claim, so it can land.
            void refreshStatus();
          }}
        />
      )}

      <AlertDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave this game?</AlertDialogTitle>
            <AlertDialogDescription>{leaveWords(spot).gives}</AlertDialogDescription>
          </AlertDialogHeader>
          {isLateCancel(game.date, game.cancelCutoffMin) && (
            <p
              role="alert"
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs font-medium text-amber-500"
            >
              {lateCancelWarning(game.cancelCutoffMin)}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{leaveWords(spot).stay}</AlertDialogCancel>
            <AlertDialogAction
              disabled={processing}
              onClick={(e) => {
                e.preventDefault();
                const action = confirmAction;
                setConfirmAction(null);
                // A confirmed leave leaves (leaveThisGame), whatever the join rules say right now.
                if (action === "leave") void runLeave();
              }}
              className="bg-destructive-strong text-destructive-foreground hover:bg-destructive-strong/90"
            >
              {isLateCancel(game.date, game.cancelCutoffMin) ? "Leave anyway" : "Leave game"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removingId) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {removeTarget?.name ?? "player"} from this game?
            </AlertDialogTitle>
            <AlertDialogDescription>
              They'll be notified and their spot will open up. They can request a spot again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!removingId}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!!removingId}
              onClick={(e) => {
                e.preventDefault();
                if (removeTarget) {
                  void handleRemoveParticipant(removeTarget.userId, removeTarget.name);
                }
              }}
              className="bg-destructive-strong text-destructive-foreground hover:bg-destructive-strong/90"
            >
              Remove player
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
