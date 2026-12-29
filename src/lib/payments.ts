import { supabase } from "@/integrations/supabase/client";
import type { TablesUpdate } from "@/integrations/supabase/types";
import { getCurrentUserId } from "@/lib/current-user-id";
import { validateImageMeta } from "@/lib/image-validation";
import { requireStrippedImageFile } from "@/lib/image-metadata-file";
import { cancelPendingGameInvitesFor } from "@/lib/game-invites";
import { isMissingFunctionError } from "@/lib/managed-profile-names";
import { hostAnswersRequest, isGuardianOnlyRequest } from "@/lib/guarded-open-join";
import type { CancellationReason, PaymentSubmissionStatus } from "@/lib/payment-states";
import type { PaymentMode } from "@/lib/monetization/fees";
import {
  PAYMENT_SAVE_FAILED_MESSAGE,
  PAYMENTS_AGE_REQUIRED_MESSAGE,
  PAYMENTS_BLOCKED_MESSAGE,
} from "@/lib/payments-policy";
import { PaymentClaimUnconfirmedError, type PaymentClaim } from "@/lib/payment-claim";
import { holdsSent } from "@/lib/payment-settings-held";
import { FEATURE_ERROR_MESSAGES, paymentSubmissionErrorMessage } from "@/lib/user-error";

export type PaymentType =
  "venmo" | "cashapp" | "zelle" | "paypal" | "applecash" | "googlepay" | "cash" | "custom";

export type PaymentMethod = {
  id: string;
  host_id: string;
  payment_type: PaymentType;
  label: string | null;
  username: string | null;
  payment_url: string | null;
  contact_info: string | null;
  instructions: string | null;
  is_enabled: boolean;
};

export type GamePaymentSettings = {
  id: string;
  game_id: string;
  host_id: string;
  entry_fee: number;
  accepted_method_ids: string[];
  payment_deadline: string | null;
  /** Minutes an approved player has to pay before the spot auto-releases. */
  payment_hold_minutes?: number | null;
  /** Structured refund rule (see lib/refund-policy). */
  refund_rule?: string | null;
  late_refund_pct?: number | null;
  refund_policy: string | null;
  payment_instructions: string | null;
  requires_approval: boolean;
  /** `direct_host` today; `ballacity_processed` is reserved for a future processor. */
  payment_mode?: PaymentMode;
  created_at: string;
  /**
   * When the row was last written: every UPDATE sets it (trigger trg_game_payment_settings_updated, even one that
   * changes nothing). saveGamePaymentSettingsIfUnchanged sends it back to find the row unchanged, so keep the exact
   * string the read gave: it has microseconds, and a trip through Date cuts them to milliseconds, which never matches.
   */
  updated_at: string;
};

export type JoinRequest = {
  id: string;
  game_id: string;
  player_id: string;
  host_id: string;
  status: "pending" | "approved" | "rejected";
  message: string | null;
  reviewer_notes: string | null;
  created_at: string;
  reviewed_at: string | null;
  attempt_count?: number;
  last_rejected_at?: string | null;
  /** Set when a guardian has approved this request for a minor. */
  guardian_approved_at?: string | null;
  /** Stable per player and game; `guardian-only:` marks a request only a guardian answers (see guarded-open-join). */
  idempotency_key?: string | null;
};

export const JOIN_RESUBMIT_COOLDOWN_MS = 15 * 60 * 1000;
export const JOIN_RESUBMIT_MAX_ATTEMPTS = 3;

/**
 * Milliseconds remaining before the caller may resubmit after a rejection.
 * 0 means no active cooldown. Client-side gate that mirrors the DB trigger
 * so the UI can disable the CTA and show a countdown before the network round-trip.
 */
export function joinResubmitCooldownRemainingMs(req: JoinRequest | null): number {
  if (!req || req.status !== "rejected" || !req.last_rejected_at) return 0;
  const until = new Date(req.last_rejected_at).getTime() + JOIN_RESUBMIT_COOLDOWN_MS;
  return Math.max(0, until - Date.now());
}

export function joinResubmitCapReached(req: JoinRequest | null): boolean {
  if (!req || req.status !== "rejected") return false;
  return (req.attempt_count ?? 1) >= JOIN_RESUBMIT_MAX_ATTEMPTS;
}

export type PaymentSubmission = {
  id: string;
  player_id: string;
  game_id: string;
  host_id: string;
  payment_method_id: string | null;
  payment_type: string | null;
  screenshot_path: string | null;
  transaction_reference: string | null;
  paid_amount: number | null;
  paid_at: string | null;
  notes: string | null;
  status: PaymentSubmissionStatus;
  reviewer_notes: string | null;
  submitted_at: string;
  reviewed_at: string | null;
  dispute_reason?: string | null;
  disputed_at?: string | null;
  disputed_by?: string | null;
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  /** Set when the refund policy has been applied (see lib/refund-policy). */
  refund_status?: "owed" | "refunded" | "kept" | null;
  refund_amount?: number | null;
  refund_pct?: number | null;
  refund_reason?: "player_cancelled" | "no_show" | "game_cancelled" | null;
  refunded_at?: string | null;
};

/** Host confirms they sent a refund the policy says is owed. */
export async function markRefundSent(submissionId: string) {
  const { error } = await supabase.rpc("mark_refund_sent", { _submission: submissionId });
  if (error) throw error;
}

export const PAYMENT_TYPES: {
  id: PaymentType;
  name: string;
  emoji: string;
  fields: { username?: string; url?: string; contact?: string };
}[] = [
  {
    id: "venmo",
    name: "Venmo",
    emoji: "💸",
    fields: { username: "Venmo username", url: "Payment link (venmo.com/u/…)" },
  },
  {
    id: "cashapp",
    name: "Cash App",
    emoji: "💵",
    fields: { username: "Cashtag ($yourname)", url: "Payment link (cash.app/$…)" },
  },
  { id: "zelle", name: "Zelle", emoji: "⚡", fields: { contact: "Email or phone" } },
  {
    id: "paypal",
    name: "PayPal F&F",
    emoji: "🅿️",
    fields: { username: "PayPal username", url: "PayPal.me link" },
  },
  { id: "applecash", name: "Apple Cash", emoji: "🍎", fields: { contact: "Phone number" } },
  { id: "googlepay", name: "Google Pay", emoji: "🇬", fields: { contact: "Email or phone" } },
  { id: "cash", name: "Cash (in person)", emoji: "💰", fields: {} },
  {
    id: "custom",
    name: "Custom method",
    emoji: "✨",
    fields: { username: "Method name", contact: "Instructions" },
  },
];

export function paymentTypeMeta(t: string) {
  return PAYMENT_TYPES.find((p) => p.id === t) ?? PAYMENT_TYPES[PAYMENT_TYPES.length - 1];
}

/**
 * Builds a 1-tap pay link with the host, amount and game title pre-filled
 * where the provider supports it. Falls back to the host's saved link.
 * `copyText` is the handle/contact copied to the clipboard on launch.
 */
export function resolvePaymentDeepLink(
  method: Pick<PaymentMethod, "payment_type" | "username" | "payment_url" | "contact_info">,
  fee: number | null | undefined,
  gameTitle: string,
): { url: string | null; copyText: string | null } {
  const amount = fee && fee > 0 ? (Math.round(fee * 100) / 100).toString() : "";
  const handle = (method.username ?? "").trim().replace(/^[@$]/, "");
  const safe = /^[A-Za-z0-9._-]{1,60}$/.test(handle) ? handle : "";
  const note = encodeURIComponent(`BallaCity: ${gameTitle}`.slice(0, 120));
  const copyText = method.username?.trim() || method.contact_info?.trim() || null;
  switch (method.payment_type) {
    case "venmo":
      if (safe)
        return {
          url: `https://venmo.com/?txn=pay&recipients=${encodeURIComponent(safe)}${amount ? `&amount=${amount}` : ""}&note=${note}`,
          copyText,
        };
      break;
    case "cashapp":
      if (safe)
        return {
          url: `https://cash.app/$${encodeURIComponent(safe)}${amount ? `/${amount}` : ""}`,
          copyText,
        };
      break;
    case "paypal":
      if (safe)
        return {
          url: `https://paypal.me/${encodeURIComponent(safe)}${amount ? `/${amount}USD` : ""}`,
          copyText,
        };
      break;
  }
  return { url: method.payment_url ?? null, copyText };
}

// ----- Host payment methods -----
/**
 * The signed-in host's payment methods. A read that could not tell who is signed in (getCurrentUserId answers null when
 * the session read fails) throws rather than answer "no methods", so a page shows it is trying again, not "No payment
 * methods yet".
 * `signal` cancels the request (a readUntilAnswered try that is no longer wanted): a cancelled read throws like any
 * other failure, never answers "no methods". The session read before it (getCurrentUserId) takes no signal.
 */
export async function listMyPaymentMethods(signal?: AbortSignal): Promise<PaymentMethod[]> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to see your payment methods.");
  const call = supabase
    .from("host_payment_methods")
    .select("*")
    .eq("host_id", userId)
    .order("created_at", { ascending: true });
  const { data, error } = await (signal ? call.abortSignal(signal) : call);
  if (error) throw error;
  return (data ?? []) as PaymentMethod[];
}

export async function listPaymentMethodsForHost(
  hostId: string,
  gameId?: string,
): Promise<PaymentMethod[]> {
  const { data, error } = gameId
    ? await supabase.rpc("get_game_host_payment_methods", { _host_id: hostId, _game_id: gameId })
    : await supabase.rpc("get_host_payment_methods", { _host_id: hostId });
  if (error) throw error;
  return (data ?? []) as PaymentMethod[];
}

export async function createPaymentMethod(
  input: Omit<PaymentMethod, "id" | "host_id" | "is_enabled"> & { is_enabled?: boolean },
) {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to add payment methods.");
  const { error } = await supabase.from("host_payment_methods").insert({
    ...input,
    host_id: userId,
    is_enabled: input.is_enabled ?? true,
  });
  if (error) throw error;
}

/** No row came back from a method write: the method is gone or not this host's, so nothing changed. */
const PAYMENT_METHOD_NOT_SAVED = "Couldn't save this payment method. Please try again.";

export async function updatePaymentMethod(id: string, patch: Partial<PaymentMethod>) {
  const { data, error } = await supabase
    .from("host_payment_methods")
    .update(patch)
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data?.length) throw new Error(PAYMENT_METHOD_NOT_SAVED);
}

export async function deletePaymentMethod(id: string) {
  const { data, error } = await supabase
    .from("host_payment_methods")
    .delete()
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data?.length) throw new Error(PAYMENT_METHOD_NOT_SAVED);
}

// ----- Host PayPal checkout connection -----
export type HostPayPalAccount = {
  host_id: string;
  merchant_id: string;
  email: string | null;
  connected_at: string;
};

/**
 * The signed-in host's PayPal connection; null when they have none. Payment setup offers "Connect PayPal" on null, and
 * connecting writes over the saved connection, so a read that could not tell who is signed in (getCurrentUserId answers
 * null when the session read fails) throws rather than answer "not connected".
 * `signal` cancels the request (a readUntilAnswered try that is no longer wanted): a cancelled read throws like any
 * other failure, never answers "not connected". The session read before it (getCurrentUserId) takes no signal.
 */
export async function getMyPayPalAccount(signal?: AbortSignal): Promise<HostPayPalAccount | null> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to connect PayPal.");
  const call = supabase.from("host_paypal_accounts").select("*").eq("host_id", userId);
  const { data, error } = await (signal ? call.abortSignal(signal) : call).maybeSingle();
  if (error) throw error;
  return (data as HostPayPalAccount) ?? null;
}

export async function saveMyPayPalAccount(merchantId: string, email?: string | null) {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to connect PayPal.");
  const clean = merchantId.trim();
  if (!/^[A-Za-z0-9]{3,64}$/.test(clean)) {
    throw new Error(
      "Enter your PayPal Merchant ID (13 letters/numbers, from your PayPal business settings).",
    );
  }
  const { error } = await supabase.from("host_paypal_accounts").upsert({
    host_id: userId,
    merchant_id: clean,
    email: email?.trim() || null,
  });
  if (error) throw error;
}

/** Removes the signed-in host's PayPal connection. Without a known user it throws: it must not report a removal it did not make. */
export async function disconnectMyPayPalAccount() {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to connect PayPal.");
  const { error } = await supabase.from("host_paypal_accounts").delete().eq("host_id", userId);
  if (error) throw error;
}

// ----- Game settings -----
/**
 * The newest settings row for the game that this viewer may read; null when there is none (no row, or row level
 * security hides it). `signal` cancels the request (a readUntilAnswered try that is no longer wanted): a cancelled read
 * throws like any other failure, never answers "no settings".
 */
export async function getGamePaymentSettings(
  gameId: string,
  signal?: AbortSignal,
): Promise<GamePaymentSettings | null> {
  const call = supabase
    .from("game_payment_settings")
    .select("*")
    .eq("game_id", gameId)
    .order("created_at", { ascending: false })
    .limit(1);
  const { data, error } = await (signal ? call.abortSignal(signal) : call).maybeSingle();
  if (error) throw error;
  return (data as GamePaymentSettings) ?? null;
}

/**
 * The host's refund terms, readable by anyone who can see the game (the full
 * settings row is restricted to the host and linked players).
 */
export async function getGameRefundTerms(gameId: string): Promise<{
  refund_rule: string;
  late_refund_pct: number;
  refund_policy: string | null;
} | null> {
  const { data, error } = await supabase.rpc("get_game_refund_terms", { _game_id: gameId });
  if (error) throw error;
  return data?.[0] ?? null;
}

/**
 * The game's join policy — whether the host screens joiners — for anyone who can
 * see the game. The full settings row is restricted to the host and linked
 * players, but `requires_approval` is a non-sensitive join-UX flag, so it is
 * exposed on its own (public.get_game_join_policy) so a prospective viewer sees
 * the host's actual setting instead of the request-to-join default. Returns null
 * when the game has no settings row (the caller keeps approval-by-default).
 * `signal` cancels the read (useGameJoinPolicy's per-try deadline): a cancelled
 * read throws like any other failure.
 */
export async function getGameJoinPolicy(
  gameId: string,
  signal?: AbortSignal,
): Promise<{ requires_approval: boolean } | null> {
  const call = supabase.rpc("get_game_join_policy", { _game_id: gameId });
  const { data, error } = await (signal ? call.abortSignal(signal) : call);
  if (error) throw error;
  const row = data?.[0];
  return row ? { requires_approval: !!row.requires_approval } : null;
}

/**
 * What a prospective player may know about the payment before the host approves them or they pay (docs/paid-path-gates.md
 * section 6 (c)): the entry fee PayPal charges, the deadline, the accepted payment apps by NAME and whether the host
 * approves players first. The handles and the host's free-text instructions are not part of it.
 */
export type GamePaymentTerms = {
  entryFee: number;
  currency: string;
  /** ISO timestamp, or null when the host set none. */
  paymentDeadline: string | null;
  /** The accepted payment apps, in the order the host added them; each name is the app's own ("Venmo", "Cash App"). */
  methods: { type: PaymentType; name: string }[];
  requiresApproval: boolean;
};

const PAYMENT_TYPE_IDS: ReadonlySet<string> = new Set(PAYMENT_TYPES.map((p) => p.id));

/**
 * The server's row as the app uses it. Anything that is not exactly what the function promises (no row, a fee that is not
 * a positive number, a method type this app does not know) is dropped, never guessed: a row with no usable fee is no row.
 */
export function gamePaymentTermsFrom(row: unknown): GamePaymentTerms | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const fee = Number(r.entry_fee);
  if (!Number.isFinite(fee) || fee <= 0) return null;
  const deadline =
    typeof r.payment_deadline === "string" && !Number.isNaN(new Date(r.payment_deadline).getTime())
      ? r.payment_deadline
      : null;
  const types = Array.isArray(r.accepted_methods) ? r.accepted_methods : [];
  const methods: GamePaymentTerms["methods"] = [];
  for (const t of types) {
    if (typeof t !== "string" || !PAYMENT_TYPE_IDS.has(t)) continue;
    if (methods.some((m) => m.type === t)) continue;
    methods.push({ type: t as PaymentType, name: paymentTypeMeta(t).name });
  }
  return {
    entryFee: fee,
    currency: typeof r.currency === "string" && r.currency ? r.currency : "USD",
    paymentDeadline: deadline,
    methods,
    requiresApproval: r.requires_approval === true,
  };
}

/**
 * The payment terms a signed-in player who may join this game is told before approval or payment
 * (public.get_game_payment_terms). Null when the server tells them nothing (a game with no fee or settings, or one the
 * rules refuse them). Throws when the call fails, including when the function does not exist yet: callers show what they
 * showed before.
 */
export async function getGamePaymentTerms(gameId: string): Promise<GamePaymentTerms | null> {
  const { data, error } = await supabase.rpc("get_game_payment_terms", { _game_id: gameId });
  if (error) throw error;
  return gamePaymentTermsFrom(data?.[0] ?? null);
}

/**
 * The signed-in host's settings row for a game; null when they have none. The payment setup form starts from it and
 * saves every field back, so a read that could not tell who is signed in (getCurrentUserId answers null when the
 * session read fails) throws rather than answer "no settings".
 * `signal` cancels the request (a readUntilAnswered try that is no longer wanted): a cancelled read throws like any
 * other failure, never answers "no settings". The session read before it (getCurrentUserId) takes no signal.
 */
export async function getMyGamePaymentSettings(
  gameId: string,
  signal?: AbortSignal,
): Promise<GamePaymentSettings | null> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to configure payments.");
  const call = supabase
    .from("game_payment_settings")
    .select("*")
    .eq("game_id", gameId)
    .eq("host_id", userId);
  const { data, error } = await (signal ? call.abortSignal(signal) : call).maybeSingle();
  if (error) throw error;
  return (data as GamePaymentSettings) ?? null;
}

/** The settings a host's save sends. Fields left undefined are not sent, so the stored value stays. */
export type GamePaymentSettingsInput = {
  game_id: string;
  entry_fee: number;
  accepted_method_ids: string[];
  payment_deadline?: string | null;
  payment_hold_minutes?: number | null;
  refund_rule?: string;
  late_refund_pct?: number;
  refund_policy?: string | null;
  payment_instructions?: string | null;
  requires_approval?: boolean;
  /**
   * Only `direct_host` is live: the player pays the host in their own payment
   * app. `ballacity_processed` exists so a future processor slots in without a
   * schema redesign, and the database rejects it until one is wired.
   */
  payment_mode?: PaymentMode;
};

/**
 * What a save did: wrote the settings (`row` is what is stored now), or wrote nothing because the stored settings are
 * not the ones it was given to start from.
 */
export type GamePaymentSettingsWrite =
  { kind: "written"; row: GamePaymentSettings } | { kind: "changed" };

/** The fields a save may send. Nothing else from the input reaches the database (no id, host or timestamps). */
const SETTINGS_INPUT_FIELDS = [
  "entry_fee",
  "accepted_method_ids",
  "payment_deadline",
  "payment_hold_minutes",
  "refund_rule",
  "late_refund_pct",
  "refund_policy",
  "payment_instructions",
  "requires_approval",
] as const;

/** What a settings row holds: every column but the row's id and timestamps (src/lib/payment-settings-writes.test.ts). */
export const SETTINGS_CONTENT_COLUMNS = [
  "game_id",
  "host_id",
  ...SETTINGS_INPUT_FIELDS,
  "payment_mode",
] as const;
/** The columns a save hands back and reads again: the row's content, its id and its timestamps. */
const SETTINGS_ROW_COLUMNS = ["id", ...SETTINGS_CONTENT_COLUMNS, "created_at", "updated_at"].join(
  ", ",
);

/**
 * Whether two reads of a settings row hold the same settings: every content column, as stored (an accepted-methods
 * list in another order counts as different; a column missing on one side counts as null).
 */
export function sameSettingsContent(a: GamePaymentSettings, b: GamePaymentSettings): boolean {
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  return SETTINGS_CONTENT_COLUMNS.every(
    (key) => JSON.stringify(ra[key] ?? null) === JSON.stringify(rb[key] ?? null),
  );
}

/** A save tried at most this many times while saves elsewhere keep writing the same settings (see below). */
const SAME_SETTINGS_TRIES = 3;

/**
 * Write the signed-in host's settings for a game, but only over the row they were read from: nothing is ever written
 * over settings the caller has not seen.
 *
 * - `readFrom` is the row the caller's form was set from, as read (its `updated_at` unchanged), or null when the read
 *   answered that the game has no settings row. Never pass null for a read that failed.
 * - With a row, the write is an UPDATE of that row that matches only while its `updated_at` is the one read. When it
 *   matches nothing, the row is read again. Different settings, no row, or another row: `changed`, and nothing is
 *   written. The same settings with a newer `updated_at` (a save elsewhere that wrote them unchanged): tried again on
 *   that row, up to SAME_SETTINGS_TRIES writes in all. The same `updated_at`: the row was there and unchanged but the
 *   write matched nothing, so it was refused (not a conflict); that throws.
 * - A row written since that already holds every value this save sends is `written`, with that row: an earlier try of
 *   this save landed and its answer was lost (the caller still holds the old row), or a save elsewhere stored the same.
 *   Nothing is written over it.
 * - With null, the write is an INSERT only; a row made since (another tab, the series job) is a unique violation. The
 *   row is then read: `written` if it holds what this save sends, as above, else (or if it cannot be read) `changed`.
 *   It never falls back to writing over a row it did not read.
 * - Read policy: an UPDATE that hands back its row also needs the row to be readable. A host who stops being the game's
 *   payee can neither read nor write it, so the write matches nothing and the read again finds no row: `changed`.
 *   (No payee change exists today; supabase/tests/342_payment_settings_cas.test.sql pins this.)
 * - Errors (a refused write, a CHECK, a failed read after a miss) throw: the outcome is not known, or not a conflict.
 */
export async function saveGamePaymentSettingsIfUnchanged(
  input: GamePaymentSettingsInput,
  readFrom: GamePaymentSettings | null,
): Promise<GamePaymentSettingsWrite> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to configure payments.");
  const payment_mode = input.payment_mode ?? "direct_host";
  if (payment_mode !== "direct_host") {
    throw new Error("BallaCity does not process game payments yet — hosts collect directly.");
  }
  const patch: TablesUpdate<"game_payment_settings"> = { payment_mode };
  for (const field of SETTINGS_INPUT_FIELDS) {
    if (input[field] !== undefined) (patch as Record<string, unknown>)[field] = input[field];
  }

  // This host's row for the game, as stored now.
  const readStored = () =>
    supabase
      .from("game_payment_settings")
      .select(SETTINGS_ROW_COLUMNS)
      .eq("game_id", input.game_id)
      .eq("host_id", userId)
      .maybeSingle();

  if (readFrom === null) {
    const { data, error } = await supabase
      .from("game_payment_settings")
      .insert({ ...patch, game_id: input.game_id, host_id: userId })
      .select(SETTINGS_ROW_COLUMNS);
    if (error?.code === "23505") {
      // Nothing was written. A row that cannot be read counts as changed: this save wrote nothing either way.
      const { data: there, error: readError } = await readStored();
      const current = readError ? null : ((there as unknown as GamePaymentSettings | null) ?? null);
      if (
        current &&
        current.game_id === input.game_id &&
        current.host_id === userId &&
        holdsSent(current, patch)
      ) {
        return { kind: "written", row: current };
      }
      return { kind: "changed" };
    }
    if (error) throw error;
    const row = (data as unknown as GamePaymentSettings[] | null)?.[0];
    if (!row) throw new Error("The saved payment settings were not returned.");
    return { kind: "written", row };
  }

  if (readFrom.game_id !== input.game_id) {
    throw new Error("These payment settings are for another game.");
  }
  if (readFrom.host_id !== userId) {
    // Not this host's row: only the game's host writes its settings (the same refusal the database gives).
    throw Object.assign(new Error("Only the game's host can change its payment settings."), {
      code: "42501",
    });
  }
  if (!readFrom.updated_at) throw new Error("The payment settings read had no updated_at.");

  let expected = readFrom;
  for (let tries = 0; tries < SAME_SETTINGS_TRIES; tries++) {
    const { data, error } = await supabase
      .from("game_payment_settings")
      .update(patch)
      .eq("id", expected.id)
      .eq("game_id", input.game_id)
      .eq("host_id", userId)
      .eq("updated_at", expected.updated_at)
      .select(SETTINGS_ROW_COLUMNS);
    if (error) throw error;
    const row = (data as unknown as GamePaymentSettings[] | null)?.[0];
    if (row) return { kind: "written", row };

    const { data: again, error: readError } = await readStored();
    if (readError) throw readError;
    const current = (again as unknown as GamePaymentSettings | null) ?? null;
    if (!current || current.id !== readFrom.id) return { kind: "changed" };
    // Written since, and already holding what this save sends (its earlier try landed, the answer lost): it stands.
    if (current.updated_at !== expected.updated_at && holdsSent(current, patch)) {
      return { kind: "written", row: current };
    }
    if (!sameSettingsContent(current, readFrom)) return { kind: "changed" };
    if (current.updated_at === expected.updated_at) {
      throw new Error("The payment settings write was refused.");
    }
    expected = current;
  }
  return { kind: "changed" };
}

// ----- Submissions -----

/**
 * The SHA-256 of each proof screenshot uploaded in this page session, by its storage path. Every upload goes to a new
 * path, so a player who reopens the form and attaches the same picture again sends it under another path: it is still
 * the same picture (claimMatchesProof). Best effort: a picture whose digest could not be taken matches only its own
 * path.
 */
const proofScreenshotDigests = new Map<string, string>();

async function sha256Hex(file: Blob): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const digest = new Uint8Array(await subtle.digest("SHA-256", await file.arrayBuffer()));
    return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

export async function uploadProofScreenshot(file: File): Promise<string> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to upload proof.");
  // Proof screenshots are images only — reject anything else before it lands in
  // storage, and pin the stored content type so it can never be served as HTML.
  const invalid = validateImageMeta({ mime: file.type, bytes: file.size });
  if (invalid) throw new Error(invalid);
  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const path = `${userId}/${crypto.randomUUID()}.${ext}`;
  // G3: proofs go straight to storage with no server step, so a phone photo's location and camera tags come off
  // here. A file that cannot be cleaned is not sent.
  const clean = await requireStrippedImageFile(file);
  // The digest of what is stored, taken while it uploads.
  const digest = sha256Hex(clean);
  const { error } = await supabase.storage.from("payment-proofs").upload(path, clean, {
    cacheControl: "3600",
    upsert: false,
    contentType: file.type,
  });
  if (error) throw error;
  const hex = await digest;
  if (hex) proofScreenshotDigests.set(path, hex);
  return path;
}

export async function getSignedProofUrl(path: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from("payment-proofs")
    .createSignedUrl(path, 60 * 10);
  if (error) return null;
  return data?.signedUrl ?? null;
}

/**
 * How long the two reads that word a refusal before a manual claim is sent (`game_payments_allowed`, then
 * `age_verified` after a false) may take together. They only choose the words: the `enforce_game_payment_cohort`
 * trigger asks `game_payments_allowed` again on the insert and refuses the same accounts. So no answer in time counts
 * as no answer, as an RPC error always has: the claim is sent and the database decides. The same 4 s as the page's
 * other best-effort read, the payment terms.
 */
export const PAYMENT_PRECHECK_DEADLINE_MS = 4000;

/**
 * How long a manual claim's insert is waited for before the app looks the claim up by its id. It is not a cancel: the
 * request is not aborted and may still land, which is why the claim carries its own id (PaymentClaim) and why "no
 * answer" is followed by a look-up rather than "not saved". The same 15 s as the PayPal server calls.
 */
export const PAYMENT_CLAIM_WRITE_DEADLINE_MS = 15_000;

/** How long the look-up of a claim by its id may take: the pay page's 6 s read bound. */
export const PAYMENT_CLAIM_LOOKUP_DEADLINE_MS = 6000;

/**
 * The answer of `call` if it settles within `ms`, or null when it rejects or is still out at `ms` (logged; the call is
 * not aborted and its late answer is ignored). A timer, not an abort signal, because a stalled access-token refresh
 * inside the client's fetch wrapper is out of a signal's reach.
 */
async function answerWithin<T>(
  call: PromiseLike<T>,
  ms: number,
  label: string,
): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(call).then(
        (value) => ({ value }),
        () => null,
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => {
            console.warn(`[pay] ${label} did not answer within ${ms}ms`);
            resolve(null);
          },
          Math.max(0, ms),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type WriteError = { code?: string | null; message?: string | null };

/** This claim's id is already in the table: a 23505 on the primary key. Read back before calling it success. */
function claimIdTaken(error: WriteError): boolean {
  return error.code === "23505" && /\bpayment_submissions_pkey\b/.test(error.message ?? "");
}

/**
 * Errors that say the connection to the database broke, possibly after the commit: the statement's outcome is unknown.
 * SQLSTATE class 08 (connection exception), 57P01 and 57P02 (the server shut the session down), and PostgREST's
 * PGRST001 ("Database client error", its connection lost mid-request). PGRST000, PGRST002 and PGRST003 come before any
 * statement runs, so they stay refusals.
 */
const CONNECTION_LOST = /^(?:08[0-9A-Z]{3}|57P0[12]|PGRST001)$/;

/**
 * The database or the API answered and refused the statement, so nothing was written: a SQLSTATE or PostgREST code
 * (but not a lost connection, CONNECTION_LOST), or a 4xx other than a timeout. A failed request (status 0, whatever
 * its code) or a gateway page with no code may have committed, so it is not one of these.
 */
function claimNotWritten(error: WriteError, status: number | undefined): boolean {
  if (!status) return false;
  const code = error.code ?? "";
  if (CONNECTION_LOST.test(code)) return false;
  if (/^(?:[0-9A-Z]{5}|PGRST\w+)$/.test(code)) return true;
  return status >= 400 && status < 500 && status !== 408;
}

/** The parts of a recorded claim the pay page compares with a proof it sent, and shows or tells the host. */
export type RecordedPaymentClaim = Pick<
  PaymentSubmission,
  | "id"
  | "status"
  | "payment_method_id"
  | "payment_type"
  | "screenshot_path"
  | "transaction_reference"
  | "paid_amount"
  | "paid_at"
  | "notes"
>;
const RECORDED_CLAIM_COLUMNS =
  "id, status, payment_method_id, payment_type, screenshot_path, transaction_reference, paid_amount, paid_at, notes";

/**
 * How a sent claim was recorded: `written`, this send's insert answered; `found`, a look-up by its id found it (an
 * earlier send of the same claim landed). A found claim may hold an earlier version of the proof, or be reviewed
 * already: the caller compares it (claimMatchesProof) and reads its status.
 */
export type PaymentClaimResult =
  { kind: "written" } | { kind: "found"; claim: RecordedPaymentClaim };

/**
 * The signed-in player's claim with this id: the row, false when it is not in the table, null when the look-up failed
 * or timed out.
 */
async function paymentClaimRecorded(
  id: string,
  userId: string,
): Promise<RecordedPaymentClaim | false | null> {
  const answer = await answerWithin(
    supabase
      .from("payment_submissions")
      .select(RECORDED_CLAIM_COLUMNS)
      .eq("id", id)
      .eq("player_id", userId)
      .limit(1),
    PAYMENT_CLAIM_LOOKUP_DEADLINE_MS,
    "payment claim look-up",
  );
  if (!answer || answer.value.error) return null;
  const row = ((answer.value.data ?? []) as unknown as RecordedPaymentClaim[]).find(
    (r) => r.id === id,
  );
  return row ?? false;
}

/** What the pay page sends as a manual claim (createPaymentSubmission's input). */
export type PaymentClaimInput = {
  game_id: string;
  host_id: string;
  payment_method_id: string | null;
  payment_type: string | null;
  screenshot_path: string | null;
  transaction_reference?: string | null;
  paid_amount?: number | null;
  paid_at?: string | null;
  notes?: string | null;
};

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? null) === (b ?? null);
const sameNumber = (a: unknown, b: unknown) =>
  a == null || b == null ? a == null && b == null : Number(a) === Number(b);
const sameInstant = (a: string | null | undefined, b: string | null | undefined) =>
  !a || !b ? !a && !b : Date.parse(a) === Date.parse(b);

/** Whether two proof screenshot paths hold the same picture: the same path, or the same bytes uploaded twice. */
function sameScreenshot(a: string | null | undefined, b: string | null | undefined): boolean {
  if (sameText(a, b)) return true;
  if (!a || !b) return false;
  const digest = proofScreenshotDigests.get(a);
  return digest !== undefined && digest === proofScreenshotDigests.get(b);
}

/**
 * Whether a recorded claim holds this proof: the same method, screenshot (the same path, or the same picture uploaded
 * again in this page session), reference, amount, date and note. A claim a look-up found for a re-send may hold the
 * version sent first, before the player changed the form.
 */
export function claimMatchesProof(claim: RecordedPaymentClaim, proof: PaymentClaimInput): boolean {
  return (
    sameText(claim.payment_method_id, proof.payment_method_id) &&
    sameText(claim.payment_type, proof.payment_type) &&
    sameScreenshot(claim.screenshot_path, proof.screenshot_path) &&
    sameText(claim.transaction_reference, proof.transaction_reference) &&
    sameText(claim.notes, proof.notes) &&
    sameNumber(claim.paid_amount, proof.paid_amount) &&
    sameInstant(claim.paid_at, proof.paid_at)
  );
}

/**
 * The signed-in player's id from the stored session, for a claim: null when there is no session (signed out), and
 * undefined when the read failed (a refresh that errored or threw), which says neither.
 */
async function claimSessionUserId(): Promise<string | null | undefined> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) return undefined;
    return data.session?.user?.id ?? null;
  } catch {
    return undefined;
  }
}

/**
 * Sends a manual claim ("I have paid") under `claim.id`. Resolves once the claim is recorded: the insert succeeded
 * (`written`), or a look-up by id found it (`found`, with the recorded row). Throws the player-facing refusal when the database refused it (nothing written), or a
 * PaymentClaimUnconfirmedError when the outcome is unknown. Never hangs: the session read and the look-up have
 * PAYMENT_CLAIM_LOOKUP_DEADLINE_MS each, the wording reads PAYMENT_PRECHECK_DEADLINE_MS together, the insert
 * PAYMENT_CLAIM_WRITE_DEADLINE_MS. Nothing is re-sent here; a re-send is the player's own tap, under the same id.
 */
export async function createPaymentSubmission(
  input: PaymentClaimInput,
  claim: PaymentClaim,
): Promise<PaymentClaimResult> {
  // The stored session, which goes to the network only to refresh the access token. A refresh that does not answer, or
  // fails (auth-js keeps a failed refresh's error for a while and answers with it at once), sends nothing and says
  // nothing about the player being signed out: "not saved" for a first send, still unknown for an id sent before.
  const session = await answerWithin(
    claimSessionUserId(),
    PAYMENT_CLAIM_LOOKUP_DEADLINE_MS,
    "session read",
  );
  const userId = session ? session.value : undefined;
  if (userId === undefined) {
    if (claim.sentBefore) throw new PaymentClaimUnconfirmedError();
    throw new Error(PAYMENT_SAVE_FAILED_MESSAGE);
  }
  if (userId === null) throw new Error("Sign in to submit proof.");
  // A refusal of an id sent before may be refusing a second copy of a claim that is already in: look it up first.
  const refuse = async (message: string): Promise<PaymentClaimResult> => {
    if (claim.sentBefore) {
      const recorded = await paymentClaimRecorded(claim.id, userId);
      if (recorded) return { kind: "found", claim: recorded };
      if (recorded === null) throw new PaymentClaimUnconfirmedError();
    }
    throw new Error(message);
  };
  // Wording only (see PERMISSION_MATRIX.game_payments): `enforce_game_payment_cohort` asks game_payments_allowed again
  // on this insert and refuses the same accounts (docs/paid-path-gates.md 3b). No answer within
  // PAYMENT_PRECHECK_DEADLINE_MS counts as no answer, as an RPC error always has: the claim goes and the database
  // decides. A false in time writes nothing.
  const until = Date.now() + PAYMENT_PRECHECK_DEADLINE_MS;
  const allowed = await answerWithin<{ data: unknown }>(
    (supabase.rpc as any)("game_payments_allowed", { _user: userId }),
    PAYMENT_PRECHECK_DEADLINE_MS,
    "game_payments_allowed",
  );
  if (allowed?.value?.data === false) {
    // No date of birth on file is the one refusal the player can fix themselves: say so. A date of birth on file is the
    // general refusal. Nothing is written either way. No answer in the time left, or an error, words nothing: the claim
    // goes, and enforce_game_payment_cohort refuses it with the right words (AGE_VERIFICATION_REQUIRED or
    // PAYMENTS_NOT_AVAILABLE), writing nothing.
    const verified = await answerWithin<{ data: unknown }>(
      supabase.rpc("age_verified", { _user: userId }),
      until - Date.now(),
      "age_verified",
    );
    if (verified?.value?.data === false) return refuse(PAYMENTS_AGE_REQUIRED_MESSAGE);
    if (verified?.value?.data === true) return refuse(PAYMENTS_BLOCKED_MESSAGE);
  }
  // player_id after the spread, so the input can never set it.
  const sent = await answerWithin(
    supabase.from("payment_submissions").insert({ ...input, id: claim.id, player_id: userId }),
    PAYMENT_CLAIM_WRITE_DEADLINE_MS,
    "payment claim insert",
  );
  const error = sent ? sent.value.error : null;
  if (sent && !error) return { kind: "written" };
  if (error && !claimIdTaken(error) && claimNotWritten(error, sent?.value.status)) {
    return refuse(paymentSubmissionErrorMessage(error));
  }
  // No answer in time (or the call threw), a failed request, a lost connection or a gateway page, or this id already
  // taken: the claim may be in.
  const recorded = await paymentClaimRecorded(claim.id, userId);
  if (recorded) return { kind: "found", claim: recorded };
  throw new PaymentClaimUnconfirmedError();
}

/**
 * The viewer's own claims for a game. A read that could not tell who is signed in (getCurrentUserId answers null when
 * the session read fails) throws rather than answer "no claims": a screen would say "Not submitted yet" to a player
 * whose payment the host has verified.
 */
export async function listMySubmissionsForGame(gameId: string): Promise<PaymentSubmission[]> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Couldn't load your payments. Please try again.");
  const { data, error } = await supabase
    .from("payment_submissions")
    .select("*")
    .eq("game_id", gameId)
    .eq("player_id", userId)
    .order("submitted_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as PaymentSubmission[];
}

/** The signed-in host's claims to review. Without a known user it throws: never "no submissions". */
export async function listHostSubmissions(
  status?: PaymentSubmissionStatus,
): Promise<PaymentSubmission[]> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Couldn't load payments. Please try again.");
  let q = supabase
    .from("payment_submissions")
    .select("*")
    .eq("host_id", userId)
    .order("submitted_at", { ascending: false });
  if (status) q = q.eq("status", status);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []) as PaymentSubmission[];
}

/**
 * The host's note to the player on a claim they just reviewed. The review itself goes through reviewPaymentAction
 * (expected status, roster place), which takes no note. A write that matched no row throws: the note was not saved.
 */
export async function saveReviewerNote(id: string, note: string) {
  const { data, error } = await supabase
    .from("payment_submissions")
    .update({ reviewer_notes: note })
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data?.length) throw new Error("Couldn't save your note. Please try again.");
}

/**
 * Player-side cancel. A player may only ever move their own claim to
 * `cancelled` — the database guard blocks any attempt to self-confirm.
 */
export async function cancelMyPaymentSubmission(
  id: string,
  reason: CancellationReason = "player_cancelled",
  notes?: string,
) {
  const { error } = await supabase
    .from("payment_submissions")
    .update({
      status: "cancelled",
      cancellation_reason: reason,
      cancelled_at: new Date().toISOString(),
      notes: notes?.trim().slice(0, 500) ?? undefined,
    } as never)
    .eq("id", id);
  if (error) throw error;
}

/** Either party can flag a payment as disputed; BallaCity never moves money. */
export async function disputeMyPaymentSubmission(id: string, reason: string) {
  const trimmed = reason.trim().slice(0, 500);
  if (!trimmed) throw new Error("Tell us what went wrong with this payment.");
  const { error } = await supabase
    .from("payment_submissions")
    .update({
      status: "disputed",
      dispute_reason: trimmed,
      disputed_at: new Date().toISOString(),
    } as never)
    .eq("id", id);
  if (error) throw error;
}

/** Host-side cancel, e.g. the game itself is off. */
export async function hostCancelPaymentSubmission(
  id: string,
  reason: CancellationReason,
  notes?: string,
) {
  const { error } = await supabase
    .from("payment_submissions")
    .update({
      status: "cancelled",
      cancellation_reason: reason,
      cancelled_at: new Date().toISOString(),
      reviewer_notes: notes?.trim().slice(0, 500) ?? null,
    } as never)
    .eq("id", id);
  if (error) throw error;
}

// ----- Withdraw submission -----
/**
 * Delete one of the viewer's unreviewed payment claims. Only a pending claim: a verified one, or the refund record
 * the database writes when a player leaves (settle_paid_spot), must stay, whatever the caller's local copy says.
 */
export async function deleteMyPendingSubmission(id: string) {
  const { error } = await supabase
    .from("payment_submissions")
    .delete()
    .eq("id", id)
    .eq("status", "pending");
  if (error) throw error;
}

// ----- Join requests -----
/**
 * Create a join request idempotently.
 *
 * `idempotency_key` is unique per player. Re-submitting with the same key
 * (rapid double-tap, retry after a network blip, a second tab) resolves to
 * the row created by the first request instead of a duplicate. The default
 * key is stable per (game_id, player_id) so any accidental re-submission
 * for the same game deduplicates server-side, even across tabs/devices.
 */
export async function createJoinRequest(input: {
  game_id: string;
  host_id: string;
  message?: string | null;
  idempotency_key?: string;
}): Promise<JoinRequest> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Sign in to request a spot.");

  const idempotency_key = input.idempotency_key ?? `join:${input.game_id}`;

  const attemptInsert = async () =>
    supabase
      .from("join_requests")
      .insert({
        game_id: input.game_id,
        host_id: input.host_id,
        player_id: userId,
        message: input.message ?? null,
        idempotency_key,
      })
      .select("*")
      .single();

  const { data, error } = await attemptInsert();
  if (!error && data) {
    void import("@/lib/guardian-push.functions").then((m) =>
      m.pingGuardians("join_request", (data as JoinRequest).id),
    );
    return data as JoinRequest;
  }

  // 23505 = unique_violation. Either (player_id, idempotency_key) or the
  // (game_id, player_id) constraint fired. If the existing row is 'rejected',
  // the host previously declined — flip it back to pending (UPDATE) so the
  // resubmit trigger can enforce the 15-minute cooldown and 3-attempt cap
  // against the prior row's `attempt_count` / `last_rejected_at`.
  // Otherwise (pending/approved) return the existing row so callers see a
  // successful idempotent result.
  if (error && (error as { code?: string }).code === "23505") {
    const { data: existing, error: readErr } = await supabase
      .from("join_requests")
      .select("*")
      .eq("player_id", userId)
      .or(`idempotency_key.eq.${idempotency_key},and(game_id.eq.${input.game_id})`)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (readErr) throw readErr;
    if (existing) {
      const prev = existing as JoinRequest;
      if (prev.status === "rejected") {
        // Pre-check on client so we can raise a friendly message before the
        // DB trigger fires. The trigger is still the source of truth.
        if (joinResubmitCapReached(prev)) {
          throw new Error(
            `You've reached the maximum of ${JOIN_RESUBMIT_MAX_ATTEMPTS} resubmit attempts for this game. Message the host instead.`,
          );
        }
        const cooldownMs = joinResubmitCooldownRemainingMs(prev);
        if (cooldownMs > 0) {
          const secs = Math.ceil(cooldownMs / 1000);
          throw new Error(`Please wait ${formatCooldown(secs)} before resubmitting this request.`);
        }
        const { data: retryData, error: retryErr } = await supabase
          .from("join_requests")
          .update({
            status: "pending",
            message: input.message ?? null,
            // reviewer_notes / reviewed_at are cleared by the trigger.
          } as never)
          .eq("id", prev.id)
          .eq("status", "rejected")
          .select("*")
          .single();
        if (retryErr) {
          // Trigger raises P0001 with a human-readable message for cap/cooldown.
          throw new Error(retryErr.message);
        }
        void import("@/lib/guardian-push.functions").then((m) =>
          m.pingGuardians("join_request", prev.id),
        );
        return retryData as JoinRequest;
      }
      return prev;
    }
  }

  throw error;
}

function formatCooldown(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

export async function cancelMyJoinRequest(gameId: string) {
  const userId = await getCurrentUserId();
  if (!userId) return;
  const { error } = await supabase
    .from("join_requests")
    .delete()
    .eq("game_id", gameId)
    .eq("player_id", userId)
    .eq("status", "pending");
  if (error) throw error;
}

/**
 * Release the caller's approved join request for a game. Used when a
 * confirmed player taps "Leave" — without this the approval gate stays
 * cleared and the roster refetch flips them right back to Confirmed.
 * RLS scopes deletes to `player_id = auth.uid()`.
 *
 * An approved request left behind with no roster row seats the player again on their next visit and holds a place on
 * a paid game, so callers must not swallow a failure here. A failed delete (an answered error or a throw) is tried
 * once more: it reaches only the player's own approved row for the game, so repeating it is safe. The error left
 * after that is thrown as it came, for userErrorMessage.
 */
export async function withdrawMyApprovedJoinRequest(gameId: string) {
  const userId = await getCurrentUserId();
  if (!userId) return;
  const release = async () => {
    const { error } = await supabase
      .from("join_requests")
      .delete()
      .eq("game_id", gameId)
      .eq("player_id", userId)
      .eq("status", "approved");
    if (error) throw error;
  };
  try {
    await release();
  } catch {
    await release();
  }
}

/** host_remove_player (20261129130000) is not in the generated types yet. */
type HostRemovePlayerRpc = (
  fn: "host_remove_player",
  args: { _game: string; _player: string },
) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/**
 * host_remove_player (20261129130000) for the game's host: in one transaction it takes the player's roster row, declines
 * their request ("Removed by host"), cancels their pending invitation and (since 20261202100000) records the removal, so
 * the join gate keeps them out until the host lets them back. A deadlock (40P01: the payment-hold sweep or a guardian's
 * cancel on the same player at that moment) undoes the whole call, and the call can be repeated safely: it is tried
 * once more. Answers the error left after that, or null; never throws. Shared by the roster row's Remove
 * (RosterPlayerRow) and the bin's (hostRemoveParticipant).
 */
export async function hostRemovePlayer(
  gameId: string,
  playerId: string,
): Promise<{ code?: string; message?: string } | null> {
  const rpc = supabase.rpc.bind(supabase) as unknown as HostRemovePlayerRpc;
  const remove = () => rpc("host_remove_player", { _game: gameId, _player: playerId });
  let { error } = await remove();
  if (error?.code === "40P01") ({ error } = await remove());
  return error ?? null;
}

/** host_allow_ask_again (20261207110000) is not in the generated types yet. */
type HostAllowAskAgainRpc = (
  fn: "host_allow_ask_again",
  args: { p_game_id: string; p_player_id: string },
) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/**
 * The host's "Let them ask again" (host_allow_ask_again, 20261207110000). A player's asks to join a game are counted on
 * a record the player cannot delete (a Cancel no longer starts them over), so a player at the cap of
 * JOIN_RESUBMIT_MAX_ATTEMPTS stays at it until the host approves them or lets them ask again. The function, for the
 * game's host or a moderator, deletes that record and puts a pending or declined request back to attempt 1 with no
 * cooldown, so the player can send it again at once (a declined request then has two more sends; with no request
 * the player starts over at ask 1). A removed player is not reset (their way back
 * is the host's invitation): the answer is then `{ ok: false }`. A refusal (AUTH_REQUIRED, NOT_GAME_HOST) or a missing
 * function is thrown as it came, for userErrorMessage.
 */
export async function hostAllowAskAgain(
  gameId: string,
  playerId: string,
): Promise<{ ok: boolean; reset: boolean }> {
  const rpc = supabase.rpc.bind(supabase) as unknown as HostAllowAskAgainRpc;
  const { data, error } = await rpc("host_allow_ask_again", {
    p_game_id: gameId,
    p_player_id: playerId,
  });
  if (error) throw error;
  const answer = (data ?? {}) as { ok?: unknown; reset?: unknown };
  return { ok: answer.ok === true, reset: answer.reset === true };
}

/** One player at the ask cap for a game with no request row (host_ask_limited_players). */
export type AskLimitedPlayer = { player_id: string; asks: number; last_ask_at: string | null };

/** host_ask_limited_players is not in the generated types yet. */
type HostAskLimitedPlayersRpc = (
  fn: "host_ask_limited_players",
  args: { p_game_id: string },
) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/**
 * The host's "At the ask limit" list (host_ask_limited_players): players who used all their asks for this game and
 * have no request row, so the request list does not show them (a player who cancelled their own third ask). The server
 * leaves out removed players and blocks either way, and answers only the game's host or a moderator. While the function
 * is not in the database yet (PGRST202/42883) the list is empty; any other error is thrown as it came.
 */
export async function hostListAskLimited(gameId: string): Promise<AskLimitedPlayer[]> {
  const rpc = supabase.rpc.bind(supabase) as unknown as HostAskLimitedPlayersRpc;
  const { data, error } = await rpc("host_ask_limited_players", { p_game_id: gameId });
  if (error) {
    if (isMissingFunctionError(error)) return [];
    throw error;
  }
  return Array.isArray(data) ? (data as AskLimitedPlayer[]) : [];
}

/**
 * Host-side removal of a player from a game, through host_remove_player (20261129130000): in one transaction it takes
 * the player's roster row, declines their join request for the game (as a host's decline, "Removed by host", so the
 * game page's auto-join cannot put them back) and cancels their pending invitation to it. Only the game's host may call
 * it; a refusal is thrown as it came, for userErrorMessage. A deadlock (40P01) is retried once; the removal is
 * idempotent and the failed attempt kept nothing. Then, best-effort, any pending/verified payment submission
 * for that player on this game is deleted so payment chips don't linger.
 *
 * While the function is not in the database yet (PGRST202/42883), the old statements run instead: delete the roster
 * row (RLS: the game's host), try to delete the request (hosts have no delete rule there, so it stays approved), delete
 * the payment residue, and end the pending invitation through game_cancel_invite, best-effort.
 */
export async function hostRemoveParticipant(params: {
  gameId: string;
  playerId: string;
}): Promise<void> {
  const { gameId, playerId } = params;
  const rpcErr = await hostRemovePlayer(gameId, playerId);
  if (rpcErr && !isMissingFunctionError(rpcErr)) throw rpcErr;
  if (!rpcErr) {
    await deletePaymentResidue(gameId, playerId);
    return;
  }
  const { error: partErr } = await supabase
    .from("game_participants")
    .delete()
    .eq("game_id", gameId)
    .eq("user_id", playerId);
  if (partErr) throw partErr;
  // Best-effort: strip request + payment residue so the row disappears
  // everywhere. Failures here shouldn't roll back the removal.
  await supabase
    .from("join_requests")
    .delete()
    .eq("game_id", gameId)
    .eq("player_id", playerId)
    .then(
      () => undefined,
      () => undefined,
    );
  await deletePaymentResidue(gameId, playerId);
  await cancelPendingGameInvitesFor(gameId, playerId);
}

/** Best-effort: the removed player's payment submissions for the game (RLS: the game's host). Never throws. */
async function deletePaymentResidue(gameId: string, playerId: string): Promise<void> {
  await supabase
    .from("payment_submissions")
    .delete()
    .eq("game_id", gameId)
    .eq("player_id", playerId)
    .then(
      () => undefined,
      () => undefined,
    );
}

/** public.game_removals (20261202100000) is not in the generated types yet. */
const removalsTable = () => supabase.from("game_removals" as never);

/**
 * Whether the host removed the signed-in viewer from this game and has not let them back (their own row in
 * public.game_removals, 20261202100000; row level security shows a player only their own). Best effort: a missing
 * table (the migration not applied yet) or a failed read counts as not removed, and the database still refuses the
 * place itself (REMOVED_BY_HOST).
 */
export async function getMyGameRemoval(gameId: string): Promise<boolean> {
  const userId = await getCurrentUserId();
  if (!userId) return false;
  try {
    const { data, error } = await removalsTable()
      .select("game_id")
      .eq("game_id", gameId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) return false;
    return !!data;
  } catch {
    return false;
  }
}

/**
 * Which of these games the host removed the signed-in viewer from (their own rows in public.game_removals,
 * 20261202100000). Best effort, as getMyGameRemoval: a missing table or a failed read answers none.
 */
export async function listMyGameRemovals(gameIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (gameIds.length === 0) return out;
  const userId = await getCurrentUserId();
  if (!userId) return out;
  try {
    const { data, error } = await removalsTable()
      .select("game_id")
      .eq("user_id", userId)
      .in("game_id", [...new Set(gameIds)]);
    if (error) return out;
    for (const r of (data ?? []) as { game_id: string }[]) out.add(r.game_id);
  } catch {
    // None.
  }
  return out;
}

export async function getMyJoinRequest(gameId: string): Promise<JoinRequest | null> {
  const userId = await getCurrentUserId();
  if (!userId) return null;
  const { data, error } = await supabase
    .from("join_requests")
    .select("*")
    .eq("game_id", gameId)
    .eq("player_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (data as JoinRequest) ?? null;
}

/** The signed-in host's join requests. Without a known user it throws: never "no requests". */
export async function listHostJoinRequests(
  status?: "pending" | "approved" | "rejected",
): Promise<JoinRequest[]> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Couldn't load join requests. Please try again.");
  let q = supabase
    .from("join_requests")
    .select("*")
    .eq("host_id", userId)
    .order("created_at", { ascending: false });
  if (status) q = q.eq("status", status);
  const { data, error } = await q;
  if (error) throw error;
  return withoutGuardianOnly((data ?? []) as JoinRequest[]);
}

/**
 * Leaves out the requests a host does not answer: a guarded minor's request to their guardian on a game that is
 * open (requires_approval false). One read of the settings, and only when such a request is in the list. If the
 * read fails the requests are kept: showing the host one too many is harmless, hiding one they must answer is not.
 * A minor the host removed from that game is the exception (20261202100000): only the host's approval lets them back,
 * so their request (sent again with its old guardian-only key) is kept. The host reads the removals for their own
 * games; if that read fails, or the table is not there yet, the request is left out as before.
 */
export async function withoutGuardianOnly<
  T extends { game_id: string; idempotency_key?: string | null; player_id?: string | null },
>(rows: T[]): Promise<T[]> {
  const gameIds = [...new Set(rows.filter(isGuardianOnlyRequest).map((r) => r.game_id))];
  if (gameIds.length === 0) return rows;
  const { data, error } = await supabase
    .from("game_payment_settings")
    .select("game_id, requires_approval")
    .in("game_id", gameIds);
  if (error) return rows;
  const requires = new Map(
    ((data ?? []) as { game_id: string; requires_approval: boolean | null }[]).map((s) => [
      s.game_id,
      s.requires_approval,
    ]),
  );
  const hidden = rows.filter((r) => !hostAnswersRequest(r, requires.get(r.game_id)) && r.player_id);
  const removed = new Set<string>();
  if (hidden.length > 0) {
    try {
      const { data: rm, error: rmErr } = await removalsTable()
        .select("game_id, user_id")
        .in("game_id", [...new Set(hidden.map((r) => r.game_id))]);
      if (!rmErr) {
        for (const x of (rm ?? []) as { game_id: string; user_id: string }[]) {
          removed.add(`${x.game_id}:${x.user_id}`);
        }
      }
    } catch {
      // Left out as before.
    }
  }
  return rows.filter(
    (r) =>
      hostAnswersRequest(r, requires.get(r.game_id)) || removed.has(`${r.game_id}:${r.player_id}`),
  );
}

/** The signed-in player's own join requests. Without a known user it throws: never "no requests". */
export async function listMyJoinRequests(
  status?: "pending" | "approved" | "rejected",
): Promise<JoinRequest[]> {
  const userId = await getCurrentUserId();
  if (!userId) throw new Error("Couldn't load your requests. Please try again.");
  let q = supabase
    .from("join_requests")
    .select("*")
    .eq("player_id", userId)
    .order("created_at", { ascending: false });
  if (status) q = q.eq("status", status);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []) as JoinRequest[];
}

/**
 * A host's decision on a join request. A decline also ends the player's invitation to that game if they have not
 * answered it yet (best-effort, after the decline has been saved): an invitation the host has taken back should not stay
 * open to accept. The server (20261127120000) also refuses such an accept while the declined request is still there, but
 * the player can delete that request, or rewrite its decline time when sending it again, so this cancel is the only
 * protection that survives that (a known gap, WP 5.5 follow-up).
 *
 * A decline never lands on a request that is already approved: the player may have accepted the host's invitation in the
 * meantime (on a free game that puts them on the roster), and turning that approval into a decline would leave them on
 * the roster with a declined request. The host is told to use Remove instead. `removing` is for the roster's Remove,
 * which declines an approved request on purpose and takes the roster row away itself.
 */
export async function reviewJoinRequest(
  id: string,
  status: "approved" | "rejected",
  notes?: string,
  opts?: { removing?: boolean },
) {
  const update = supabase
    .from("join_requests")
    .update({
      status,
      reviewer_notes: notes ?? null,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", id);
  if (status === "rejected" && !opts?.removing) {
    const { data, error } = await update.neq("status", "approved").select("id");
    if (error) throw error;
    if (!data?.length && (await requestStatus(id)) === "approved") {
      throw new Error(FEATURE_ERROR_MESSAGES.declineAlreadyApproved);
    }
  } else {
    const { error } = await update;
    if (error) throw error;
  }
  if (status === "rejected") await endInvitationForRequest(id);
}

/** The request's status as the host reads it now; null when it cannot be read (or is gone). */
async function requestStatus(id: string): Promise<string | null> {
  const { data } = await supabase.from("join_requests").select("status").eq("id", id).maybeSingle();
  return (data as { status?: string } | null)?.status ?? null;
}

/** Best-effort: end the pending invitation of a declined request's player to its game. Never throws. */
async function endInvitationForRequest(requestId: string): Promise<void> {
  try {
    const { data } = await supabase
      .from("join_requests")
      .select("game_id, player_id")
      .eq("id", requestId)
      .maybeSingle();
    if (data) await cancelPendingGameInvitesFor(data.game_id, data.player_id);
  } catch {
    // best-effort
  }
}
