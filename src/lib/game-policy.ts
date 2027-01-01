/**
 * Canonical host-responsibility acknowledgments and game policy model.
 *
 * Everything in this file is CONFIGURABLE COPY. All legal-flavoured strings are
 * placeholders marked with `LEGAL_REVIEW_LABEL` and must be reviewed by counsel
 * before launch.
 *
 * IMPORTANT (legal):
 * - BallaCity does NOT organize, supervise, or guarantee the safety of any game.
 * - Host acknowledgments are a plain-language notice of responsibility. They are
 *   NOT a waiver or release of liability and are not universally enforceable.
 */

import { LEGAL_REVIEW_LABEL, SAFETY_ACK_VERSION } from "@/lib/safety";
import {
  DEFAULT_REFUND_RULE,
  normalizeRefundPolicy,
  refundPolicySummary,
  type RefundRule,
  type RefundTerms,
} from "@/lib/refund-policy";
import { DEFAULT_CANCEL_CUTOFF_MIN, normalizeCutoff } from "@/lib/cancel-window";
import { cutoffAmountLabel } from "@/lib/live-status";

export { LEGAL_REVIEW_LABEL, SAFETY_ACK_VERSION };

/** Bump when the host acknowledgment list changes. Stored with each consent. */
export const HOST_POLICY_VERSION = SAFETY_ACK_VERSION;

export type HostAckItem = {
  id: string;
  /** Short label — keep to a few words. */
  label: string;
  /** One concise sentence. */
  text: string;
};

/**
 * The configurable host acknowledgments shown during game creation. Concise by
 * design: one line each, one checkbox for the whole set.
 */
export const HOST_ACK_ITEMS: HostAckItem[] = [
  {
    id: "info",
    label: "Accurate game info",
    text: "Sport, date, time, and skill level are correct, and I'll update them if they change.",
  },
  {
    id: "location",
    label: "Accurate location",
    text: "The venue is real, I'm allowed to use it, and players can find it.",
  },
  {
    id: "limit",
    label: "Player limit",
    text: "I won't take more players than the space and my limit allow.",
  },
  {
    id: "rules",
    label: "Game rules",
    text: "I'll post the format and house rules players need before they join.",
  },
  {
    id: "cancellation",
    label: "Cancellation",
    text: "I'll tell players promptly if I cancel, move, or reschedule.",
  },
  {
    id: "facility",
    label: "Facility rules",
    text: "I'll share entry, parking, and facility rules and follow staff instructions.",
  },
  {
    id: "conduct",
    label: "Participant conduct",
    text: "I'll set the conduct I expect and report unsafe behavior.",
  },
  {
    id: "payment",
    label: "Payment info",
    text: "Any fee, deadline, and refund terms I post are accurate — I collect payment directly, not BallaCity.",
  },
];

/** Single checkbox label covering the whole acknowledgment set. */
export const HOST_ACK_CHECKBOX_LABEL =
  "I understand I'm organizing this game and that the details, policies, and conduct are my responsibility.";

/** Configurable legal copy — pending review. */
export const HOST_ACK_DISCLAIMER =
  "BallaCity does not organize, supervise, or guarantee the safety of any game. This acknowledgment is a statement of host responsibility, not a waiver or release of liability, and may not be enforceable everywhere.";

// ---------------------------------------------------------------------------
// Cancellation policy
// ---------------------------------------------------------------------------

/** What a cutoff means for a player: cancelling after it counts as late. */
function dropOutWords(cutoffMin: number) {
  const ahead = cutoffAmountLabel(cutoffMin);
  return {
    short: ahead ? `Cancel up to ${ahead} ahead` : "Cancel anytime",
    text: `Players can drop out ${
      ahead ? `up to ${ahead} before start without it counting as late` : "any time before start"
    }.`,
  };
}

/** The words of "Flexible" with this cutoff. */
function flexibleWords(cutoffMin: number) {
  const { short, text } = dropOutWords(cutoffMin);
  return { short, text: `${text} Refunds, if a fee was paid, are at the host's discretion.` };
}

export const CANCELLATION_POLICIES = [
  {
    id: "flexible",
    label: "Flexible",
    /** Cancellation cutoff (minutes before start) this preset sets. */
    cutoffMin: 120 as number | null,
    ...flexibleWords(120),
  },
  {
    id: "standard",
    label: "Standard",
    short: "Cancel 24h ahead",
    cutoffMin: 1440 as number | null,
    text: "Players should drop out at least 24 hours before start so the host can fill the spot.",
  },
  {
    id: "strict",
    label: "Strict",
    short: "No late cancels",
    cutoffMin: 2880 as number | null,
    text: "Spots are committed once approved. Late drop-outs may not be refunded and can affect reliability.",
  },
  {
    id: "custom",
    label: "Custom",
    short: "Host's own policy",
    cutoffMin: null as number | null,
    text: "The host set their own cancellation terms — read them below.",
  },
] as const;

export type CancellationPolicyId = (typeof CANCELLATION_POLICIES)[number]["id"];

export const DEFAULT_CANCELLATION_POLICY: CancellationPolicyId = "flexible";

export function isCancellationPolicyId(v: unknown): v is CancellationPolicyId {
  return CANCELLATION_POLICIES.some((p) => p.id === v);
}

export function cancellationPolicyMeta(id: string | null | undefined) {
  const found = CANCELLATION_POLICIES.find((p) => p.id === id);
  return found ?? CANCELLATION_POLICIES[0];
}

/**
 * The policy's words for a game. "Flexible" and "Standard" name their cutoff, and the host can change the cutoff apart
 * from the policy: the words then name the game's own, which decides what counts as late.
 */
function cancellationWords(policy: string | null | undefined, cutoffMin: number) {
  const meta = cancellationPolicyMeta(policy);
  if (meta.id === "flexible") return flexibleWords(cutoffMin);
  if (meta.id === "standard" && cutoffMin !== meta.cutoffMin) return dropOutWords(cutoffMin);
  return meta;
}

/** Player-facing sentence for a game's cancellation policy. */
export function describeCancellationPolicy(input: {
  policy?: string | null;
  notes?: string | null;
  cutoffMin?: number | null;
}): string {
  const cutoff = normalizeCutoff(input.cutoffMin);
  const notes = (input.notes ?? "").trim();
  if (input.policy === "custom") return notes || flexibleWords(cutoff).text;
  const { text } = cancellationWords(input.policy, cutoff);
  return notes ? `${text} ${notes}` : text;
}

// ---------------------------------------------------------------------------
// Game policy model
// ---------------------------------------------------------------------------

export type GamePolicy = {
  cancellationPolicy: CancellationPolicyId;
  cancellationNotes: string;
  minPlayers: number;
  maxPlayers: number;
  allowWaitlist: boolean;
  /** Entry fee in dollars; 0 = free. */
  entryFee: number;
  requiresApproval: boolean;
  /** Structured refund rule; the time frame is the game's cancellation cutoff. */
  refundRule: RefundRule;
  /** Share refunded for late cancellations and no-shows (0 = fee kept). */
  lateRefundPct: number;
  /** Minutes before start that the refund rule's cutoff falls. */
  cancelCutoffMin: number;
  /** Optional extra refund notes from the host. */
  refundPolicy: string;
  gameRules: string;
};

export const MAX_GAME_PLAYERS = 30;
export const MIN_GAME_PLAYERS = 2;

export function defaultGamePolicy(maxPlayers = 10): GamePolicy {
  return {
    cancellationPolicy: DEFAULT_CANCELLATION_POLICY,
    cancellationNotes: "",
    minPlayers: 0,
    maxPlayers,
    allowWaitlist: true,
    entryFee: 0,
    requiresApproval: true,
    refundRule: DEFAULT_REFUND_RULE,
    lateRefundPct: 0,
    cancelCutoffMin: DEFAULT_CANCEL_CUTOFF_MIN,
    refundPolicy: "",
    gameRules: "",
  };
}

/** Coerce arbitrary stored values into a safe policy object. */
export function normalizeGamePolicy(input: Partial<GamePolicy> | null | undefined): GamePolicy {
  const base = defaultGamePolicy();
  const maxPlayers = clamp(
    Math.round(Number(input?.maxPlayers ?? base.maxPlayers) || base.maxPlayers),
    MIN_GAME_PLAYERS,
    MAX_GAME_PLAYERS,
  );
  const rawMin = Math.round(Number(input?.minPlayers ?? 0) || 0);
  return {
    cancellationPolicy: isCancellationPolicyId(input?.cancellationPolicy)
      ? input!.cancellationPolicy!
      : DEFAULT_CANCELLATION_POLICY,
    cancellationNotes: (input?.cancellationNotes ?? "").trim(),
    minPlayers: clamp(rawMin, 0, maxPlayers),
    maxPlayers,
    allowWaitlist: input?.allowWaitlist ?? true,
    entryFee: Math.max(0, Number(input?.entryFee ?? 0) || 0),
    requiresApproval: input?.requiresApproval ?? true,
    ...(() => {
      const r = normalizeRefundPolicy(input?.refundRule, input?.lateRefundPct);
      return { refundRule: r.rule, lateRefundPct: r.latePct };
    })(),
    cancelCutoffMin: normalizeCutoff(input?.cancelCutoffMin),
    refundPolicy: (input?.refundPolicy ?? "").trim(),
    gameRules: (input?.gameRules ?? "").trim(),
  };
}

/** What the game page knows when it builds the policy a player reads. */
export type ViewerPolicySource = {
  game:
    | {
        cancellationPolicy?: string | null;
        cancellationNotes?: string | null;
        minPlayers?: number | null;
        maxPlayers?: number | null;
        allowWaitlist?: boolean | null;
        price?: number | null;
        cancelCutoffMin?: number | null;
        gameRules?: string | null;
      }
    | null
    | undefined;
  /** The host's settings row: readable by the host and linked players only. */
  settings: { entry_fee?: number | string | null } | null;
  /**
   * Whether joining needs the host's approval, as the join button decides it:
   * the settings row when readable, otherwise the public join policy
   * (get_game_join_policy); null while unknown, which means approval.
   */
  requiresApproval: boolean | null;
  /** Refund terms: the settings row when readable, otherwise the public terms. */
  refundTerms: RefundTerms | null;
  /**
   * The payment terms a viewer who cannot read the row may know (payTermsView: get_game_payment_terms): the entry fee
   * PayPal charges, which wins over the game's price. Omitted or null when the row is readable or nothing was told.
   */
  paymentTerms?: { entryFee: number } | null;
};

/**
 * The policy shown in "Before you join". A visitor or a player who has not asked
 * to join cannot read the host's settings row; they get the same public reads the
 * join button and the payment terms use, so this block never contradicts them
 * (P0-7). With the row readable, the result is what it always was.
 */
export function viewerGamePolicy({
  game,
  settings,
  requiresApproval,
  refundTerms,
  paymentTerms,
}: ViewerPolicySource): GamePolicy {
  return normalizeGamePolicy({
    cancellationPolicy: (game?.cancellationPolicy ?? undefined) as GamePolicy["cancellationPolicy"],
    cancellationNotes: game?.cancellationNotes ?? "",
    minPlayers: game?.minPlayers ?? 0,
    maxPlayers: game?.maxPlayers ?? 10,
    allowWaitlist: game?.allowWaitlist ?? true,
    entryFee: Number(settings?.entry_fee ?? paymentTerms?.entryFee ?? game?.price ?? 0) || 0,
    requiresApproval: requiresApproval ?? true,
    refundRule: (refundTerms?.refund_rule ?? undefined) as GamePolicy["refundRule"],
    lateRefundPct: refundTerms?.late_refund_pct ?? 0,
    cancelCutoffMin: game?.cancelCutoffMin ?? undefined,
    refundPolicy: refundTerms?.refund_policy ?? "",
    gameRules: game?.gameRules ?? "",
  });
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

export type PolicyValidation = { ok: true } | { ok: false; error: string };

export function validateGamePolicy(policy: GamePolicy): PolicyValidation {
  if (policy.maxPlayers < MIN_GAME_PLAYERS) {
    return { ok: false, error: `A game needs at least ${MIN_GAME_PLAYERS} spots.` };
  }
  if (policy.minPlayers < 0) {
    return { ok: false, error: "Minimum players can't be negative." };
  }
  if (policy.minPlayers > policy.maxPlayers) {
    return { ok: false, error: "Minimum players can't be more than the player limit." };
  }
  if (policy.cancellationPolicy === "custom" && !policy.cancellationNotes.trim()) {
    return { ok: false, error: "Describe your custom cancellation policy." };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Participant-facing summary
// ---------------------------------------------------------------------------

export type PolicyLine = {
  id: string;
  label: string;
  value: string;
  /** Critical lines are shown first and never collapsed. */
  critical?: boolean;
};

/**
 * The policy lines a player must be able to read BEFORE joining. Ordered so the
 * critical ones (payment, approval, cancellation) come first.
 */
export function gamePolicyLines(
  policy: GamePolicy,
  /** What a viewer who cannot read the settings row may know of the payment (payTermsView), shown on the Payment line. */
  paymentTerms?: { deadline: string | null; methodNames: string[] } | null,
  /** The viewer's own way to a spot, where the game's rule is not all of it (joiningInPolicy). */
  joining?: string,
): PolicyLine[] {
  const lines: PolicyLine[] = [];

  lines.push({
    id: "payment",
    label: "Payment",
    critical: true,
    value:
      policy.entryFee > 0
        ? [
            `$${formatMoney(policy.entryFee)} per player, paid directly to the host. BallaCity doesn't process payments.`,
            ...paymentTermsSentences(paymentTerms),
          ].join(" ")
        : "Free to join — the host isn't collecting an entry fee here.",
  });

  lines.push({
    id: "approval",
    label: "Joining",
    critical: true,
    value:
      joining ??
      (policy.requiresApproval
        ? "The host approves each request before your spot is confirmed."
        : "Spots are first come, first served — no approval needed."),
  });

  lines.push({
    id: "cancellation",
    label: "Cancellation",
    critical: true,
    value: describeCancellationPolicy({
      policy: policy.cancellationPolicy,
      notes: policy.cancellationNotes,
      cutoffMin: policy.cancelCutoffMin,
    }),
  });

  if (policy.entryFee > 0) {
    lines.push({
      id: "refund",
      label: "Refunds",
      critical: true,
      value: [
        refundPolicySummary(
          { rule: policy.refundRule, latePct: policy.lateRefundPct },
          policy.cancelCutoffMin,
        ),
        policy.refundPolicy,
        "Refunds come from the host directly — BallaCity can't hold or return money.",
      ]
        .filter(Boolean)
        .join(" "),
    });
  }

  lines.push({
    id: "players",
    label: "Players",
    value:
      policy.minPlayers > 0
        ? `${policy.minPlayers}–${policy.maxPlayers} players. The host may call it off below ${policy.minPlayers}.`
        : `Up to ${policy.maxPlayers} players.`,
  });

  lines.push({
    id: "waitlist",
    label: "Waitlist",
    value: policy.allowWaitlist
      ? "When it's full you can join the waitlist and take a spot if someone drops."
      : "No waitlist — once it's full, it's closed.",
  });

  if (policy.gameRules) {
    lines.push({ id: "rules", label: "Game rules", value: policy.gameRules });
  }

  return lines;
}

/** The deadline and the accepted payment apps, as two calm sentences (none when there is nothing to say). */
export function paymentTermsSentences(
  terms: { deadline: string | null; methodNames: string[] } | null | undefined,
): string[] {
  if (!terms) return [];
  const out: string[] = [];
  const when = terms.deadline ? new Date(terms.deadline) : null;
  if (when && !Number.isNaN(when.getTime())) out.push(`Pay by ${when.toLocaleString()}.`);
  const names = terms.methodNames;
  if (names.length > 0) {
    out.push(
      `The host accepts ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`}.`,
    );
  }
  return out;
}

/** One-line teaser used on cards and above the join button. */
export function gamePolicyTeaser(
  policy: GamePolicy,
  /** The viewer's own way to a spot, where it is not the game's rule; null leaves it out. */
  joining: string | null = policy.requiresApproval ? "Host approval" : "Instant join",
): string {
  const bits: string[] = [];
  bits.push(policy.entryFee > 0 ? `$${formatMoney(policy.entryFee)} entry` : "Free");
  if (joining) bits.push(joining);
  bits.push(cancellationWords(policy.cancellationPolicy, policy.cancelCutoffMin).short);
  return bits.join(" · ");
}

export function formatMoney(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

// ---------------------------------------------------------------------------
// Host trust info
// ---------------------------------------------------------------------------

export type HostTrust = {
  /** Games this host has published (completed + upcoming). */
  gamesHosted: number;
  /** Average review rating, or null when there aren't any reviews yet. */
  rating: number | null;
  reviewCount: number;
  /**
   * Share of confirmed participants that actually showed up, 0–1, or null when
   * the app has no attendance signal for this host.
   */
  attendanceRate: number | null;
  /** True ONLY when a real verification record exists. */
  verified: boolean;
  /** What the verification actually covers, when verified. */
  verifiedLabel?: string | null;
};

export type HostTrustStat = { id: string; label: string; value: string; hint?: string };

/**
 * Trust stats to display. Unknown signals are reported as "Not enough data"
 * rather than an invented number, and no verification badge is emitted unless
 * `verified` is true.
 */
export function hostTrustStats(trust: HostTrust): HostTrustStat[] {
  const stats: HostTrustStat[] = [
    {
      id: "hosted",
      label: "Games hosted",
      value: trust.gamesHosted > 0 ? String(trust.gamesHosted) : "First game",
    },
    {
      id: "rating",
      label: "Host rating",
      value:
        trust.rating != null && trust.reviewCount > 0
          ? `${trust.rating.toFixed(1)} ★`
          : "No reviews yet",
      hint:
        trust.rating != null && trust.reviewCount > 0
          ? `${trust.reviewCount} review${trust.reviewCount === 1 ? "" : "s"}`
          : undefined,
    },
  ];

  stats.push({
    id: "attendance",
    label: "Attendance",
    value:
      trust.attendanceRate == null
        ? "Not enough data"
        : `${Math.round(trust.attendanceRate * 100)}% showed up`,
  });

  return stats;
}

export function hostVerificationLabel(trust: HostTrust): string | null {
  if (!trust.verified) return null;
  return trust.verifiedLabel?.trim() || "Verified team profile";
}
