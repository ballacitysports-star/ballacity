import { Check, X as XIcon, Lock, DollarSign, Home, ShieldCheck } from "lucide-react";
import { SPORTS, imageFor } from "@/lib/sample-data";
import { TierChips } from "@/components/sports/TierChips";
import { AgeRequirementFields } from "@/components/games/AgeRequirementFields";
import { formatAllDayStart, formatDatedWhen } from "@/lib/format";
import { gameEndsAt, storedEndsAt } from "@/lib/game-time";
import {
  ALL_DAY_MIN,
  DEFAULT_TIME_ZONE,
  MINUTE_MS,
  addDaysToKey,
  allDayLastKey,
  dateKeyInZone,
  daysBetweenKeys,
  isDateKey,
  isValidTimeZone,
  zonedTimeToInstant,
} from "@/lib/datetime";
import { GamePolicyFields } from "@/components/games/GamePolicyFields";
import { normalizeGamePolicy, validateGamePolicy, type GamePolicy } from "@/lib/game-policy";
import { normalizeRefundPolicy } from "@/lib/refund-policy";
import { toast } from "sonner";
import { userErrorMessage } from "@/lib/user-error";
import { imageUploadErrorMessage } from "@/lib/image-upload-errors";
import { useEffect, useId, useRef, useState } from "react";
import { LocationAutocomplete } from "@/components/LocationAutocomplete";
import {
  getGamePaymentSettings,
  saveGamePaymentSettingsIfUnchanged,
  listMyPaymentMethods,
  paymentTypeMeta,
  type PaymentMethod,
  type GamePaymentSettings,
  type GamePaymentSettingsInput,
} from "@/lib/payments";
import { PAYMENT_HOLD_OPTIONS } from "@/lib/payment-hold";
import { holdsSent } from "@/lib/payment-settings-held";
import { geocodeAddress } from "@/lib/geocode.functions";
import { updateHostedGame } from "@/lib/hosted-games-store";
import {
  ANY_SKILL,
  parseSkillTiers,
  scaleForSport,
  serializeSkillTiers,
  toggleSkillTier,
} from "@/lib/sport-levels";
import type { Game } from "@/lib/sample-data";
import { PositionsPicker, positionsCleanup } from "@/components/PositionsPicker";
import { listMyTeams } from "@/lib/teams.functions";
import { listMyOrgs } from "@/lib/trainer-orgs.functions";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { computeLiveStatus } from "@/lib/live-status";
import { useAuth } from "@/hooks/use-auth";
import { createNotification } from "@/lib/notifications";
import { supabase } from "@/integrations/supabase/client";
import { isAllowedImageMime, MAX_IMAGE_BYTES } from "@/lib/image-validation";
import { uploadImageFileToBucket } from "@/lib/image-upload";
import { useBlockedUsersList } from "@/lib/moderation";
import { Field } from "@/components/game-detail/GameDetailBits";
import { readUntilAnswered } from "@/lib/read-retry";
import { datetimeLocalValue, instantToSave } from "@/lib/datetime-local-value";

type EditGameModalProps = {
  game: Game;
  hostId: string;
  settings: GamePaymentSettings | null;
  /**
   * Whether `settings` is what a read of this game's settings answered (null is then "no settings row"). Before a read
   * has answered, and after reads that failed, null means nothing.
   */
  settingsLoaded: boolean;
  /** A read of the settings failed or ran long and is being tried again. */
  settingsRetrying?: boolean;
  onClose: () => void;
  onSettingsSaved: (s: GamePaymentSettings) => void;
  /**
   * The settings the page holds may not be the stored ones: Save found them saved somewhere else since the fields were
   * set (and wrote nothing over them), or the write failed and may still have landed. The page must stop treating its
   * copy as read and read them again; the payment fields stay closed until that read answers.
   */
  onSettingsUnknown: () => void;
};

/** The settings are not read yet and a try has failed: the page is reading them again. */
const SETTINGS_RETRYING_MESSAGE = "Couldn't load this game's payment settings yet. Trying again…";
/** The host's payment methods are not read yet and a try has failed: the form is reading them again. */
const METHODS_RETRYING_MESSAGE = "Couldn't load your payment methods yet. Trying again…";
/** Save could not check the stored payment settings before writing them, so it left them out. */
const PAYMENT_UNCHECKED_MESSAGE =
  "Game updated, but its payment settings couldn't be checked, so they weren't changed. Please try again.";
/** A Save left out the payment fields: the stored settings are not the ones the form was showing. */
const PAYMENT_OVERTAKEN_MESSAGE =
  "Game updated. Its payment settings were just saved somewhere else, so they weren't changed here. Check them and save again.";
/** The open payment fields were set again from settings saved somewhere else while the form was open. */
const PAYMENT_REPLACED_MESSAGE =
  "This game's payment settings were just saved somewhere else, so the form now shows them. Your other changes are kept.";

/**
 * The payment fields as a settings row gives them, and as a game with no settings row starts (`settings` null once a
 * read has answered none): no methods, deadline, hold, refund notes or instructions, and approval on, as the server
 * takes a game with no settings row.
 */
function paymentFieldsFrom(settings: GamePaymentSettings | null, game: Game) {
  const refund = normalizeRefundPolicy(settings?.refund_rule, settings?.late_refund_pct);
  return {
    requiresApproval: settings ? !!settings.requires_approval : true,
    acceptedMethodIds: new Set<string>(settings?.accepted_method_ids ?? []),
    paymentHoldMinutes: settings?.payment_hold_minutes ?? null,
    paymentDeadline: datetimeLocalValue(settings?.payment_deadline),
    storedDeadline: settings?.payment_deadline ?? null,
    refundPolicy: settings?.refund_policy ?? "",
    paymentInstructions: settings?.payment_instructions ?? "",
    entryFee: Number(settings?.entry_fee ?? game.price ?? 0) || 0,
    refundRule: refund.rule,
    lateRefundPct: refund.latePct,
  };
}

/**
 * The settings the payment fields were set from, by content, to tell a re-read of the same settings (a new object each
 * time) from changed ones. A game with no settings row is one value whatever its price: the editor's own Save puts the
 * new price in the hosted-games store before it writes anything, and that is no change made somewhere else.
 */
function settingsContentKey(settings: GamePaymentSettings | null, game: Game): string {
  if (!settings) return "no settings row";
  const fields = paymentFieldsFrom(settings, game);
  return JSON.stringify({
    ...fields,
    acceptedMethodIds: Array.from(fields.acceptedMethodIds).sort(),
  });
}

/** A Save whose payment settings write failed: the settings its fields were set from, and what it sent. */
type FailedSettingsSend = {
  /** The settings the fields were set from when that Save was tapped, by content (settingsContentKey). */
  fromKey: string | null;
  /** null when the write failed before it was sent. */
  sent: GamePaymentSettingsInput | null;
};

/**
 * The host's game editor.
 *
 * Its payment fields (entry fee, methods, deadline, hold, refund terms, instructions, approval) start from the game's
 * settings row, and a Save with them sends every one of them back. Fields left on their defaults after a failed read
 * would overwrite the saved settings with blanks and turn approval on or off. So until a read of the settings has
 * answered (`settingsLoaded`), the payment fields stay closed: the form says it is loading them (or trying again), and
 * Save sends the game's own fields only. It leaves out the price too, since the entry fee in the settings is the same
 * number. When the read answers while the form is open, the payment fields open on what it read; the host's edits to
 * the other fields stay.
 */
export function EditGameModal({
  game,
  hostId,
  settings,
  settingsLoaded,
  settingsRetrying,
  onClose,
  onSettingsSaved,
  onSettingsUnknown,
}: EditGameModalProps) {
  const { user } = useAuth();
  const [title, setTitle] = useState(game.title);
  const [sport, setSport] = useState<Game["sport"]>(game.sport);
  const [skill, setSkill] = useState<Game["skill"]>(game.skill);
  // Tier list follows the game's sport, matching the profile scale.
  const selectedSkillTiers = parseSkillTiers(sport, skill);
  const skillMulti = scaleForSport(sport).multi ?? false;
  useEffect(() => {
    if (skill === ANY_SKILL) return;
    const kept = serializeSkillTiers(sport, parseSkillTiers(sport, skill));
    if (kept !== skill) setSkill(kept);
  }, [sport, skill]);
  const [location, setLocation] = useState(game.location);
  const [neighborhood, setNeighborhood] = useState(game.neighborhood ?? "");
  const [dateLocal, setDateLocal] = useState(() => {
    const d = new Date(game.date);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  });
  // The game's length as the form opened, and whether that was an all-day game's.
  const [duration] = useState(game.duration);
  const [allDay, setAllDay] = useState(!!game.allDay);
  const [endLocal, setEndLocal] = useState(() => toLocalInput(storedEndsAt(game)));
  // An all-day game's days are the ones its times cover, in the game's zone, whatever zone this phone is in: the stored
  // times until the host taps "All-day event" here, then the times in the form.
  const zone = isValidTimeZone(game.timezone) ? game.timezone! : DEFAULT_TIME_ZONE;
  const [timesFromForm, setTimesFromForm] = useState(!game.allDay);
  const covered = allDay
    ? timesFromForm
      ? daysCovered(new Date(dateLocal).getTime(), new Date(endLocal).getTime(), zone)
      : daysCovered(new Date(game.date).getTime(), storedEndsAt(game), zone, true)
    : null;
  // The first day the host picked instead; the last one moves along with it.
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  const firstDay = pickedDay ?? covered?.first ?? "";
  const movedBy = covered && isDateKey(firstDay) ? daysBetweenKeys(covered.first, firstDay) : 0;
  const lastDay = covered ? addDaysToKey(covered.last, movedBy) : "";
  const toggleAllDay = () => {
    if (movedBy) {
      const move = (local: string) =>
        local && `${addDaysToKey(local.slice(0, 10), movedBy)}${local.slice(10)}`;
      setDateLocal(move);
      setEndLocal(move);
    }
    setPickedDay(null);
    setTimesFromForm(true);
    setAllDay(!allDay);
  };
  const [maxPlayers, setMaxPlayers] = useState<number>(
    Math.max(2, Math.min(30, Number(game.maxPlayers) || 10)),
  );
  // The entry fee as the settings hold it (the game's price when it has no settings row). The payment setup page saves
  // the fee to the settings alone, so the game's price can be behind it; starting from the price wrote the old fee back.
  const [price, setPrice] = useState<number>(() =>
    Math.max(0, paymentFieldsFrom(settings, game).entryFee),
  );
  const [indoor, setIndoor] = useState(!!game.indoor);
  const [isPrivate, setIsPrivate] = useState(!!game.isPrivate);
  const [image, setImage] = useState(game.image ?? "");
  const [description, setDescription] = useState(game.description);
  const [positionsNeeded, setPositionsNeeded] = useState<Record<string, number>>(
    game.positionsNeeded ?? {},
  );
  // The payment fields as the settings give them. While the settings are unread these are placeholders nobody sees
  // or saves (paymentOpen); they are set again from the settings once a read answers.
  const [openedFrom] = useState(() => paymentFieldsFrom(settings, game));
  const [requiresApproval, setRequiresApproval] = useState<boolean>(openedFrom.requiresApproval);
  const [minAge, setMinAge] = useState<number | null>(game.minAge ?? null);
  const [maxAge, setMaxAge] = useState<number | null>(game.maxAge ?? null);
  const [acceptedMethodIds, setAcceptedMethodIds] = useState<Set<string>>(
    openedFrom.acceptedMethodIds,
  );
  const [paymentHoldMinutes, setPaymentHoldMinutes] = useState<number | null>(
    openedFrom.paymentHoldMinutes,
  );
  const [paymentDeadline, setPaymentDeadline] = useState<string>(openedFrom.paymentDeadline);
  // The deadline as the settings hold it: Save sends it back as it is while the field still shows it.
  const [storedDeadline, setStoredDeadline] = useState<string | null>(openedFrom.storedDeadline);
  const [refundPolicy, setRefundPolicy] = useState<string>(openedFrom.refundPolicy);
  // Shared policy editor state. maxPlayers / refundPolicy stay mirrored into
  // the existing save payload so nothing downstream changes shape.
  const [editPolicy, setEditPolicy] = useState<GamePolicy>(() =>
    normalizeGamePolicy({
      cancellationPolicy: (game.cancellationPolicy ??
        undefined) as GamePolicy["cancellationPolicy"],
      cancellationNotes: game.cancellationNotes ?? "",
      minPlayers: game.minPlayers ?? 0,
      maxPlayers: Math.max(2, Math.min(30, Number(game.maxPlayers) || 10)),
      allowWaitlist: game.allowWaitlist ?? true,
      entryFee: openedFrom.entryFee,
      requiresApproval: openedFrom.requiresApproval,
      refundRule: openedFrom.refundRule,
      lateRefundPct: openedFrom.lateRefundPct,
      cancelCutoffMin: game.cancelCutoffMin,
      refundPolicy: openedFrom.refundPolicy,
      gameRules: game.gameRules ?? "",
    }),
  );
  const applyPolicy = (next: GamePolicy) => {
    setEditPolicy(next);
    setMaxPlayers(next.maxPlayers);
    setRefundPolicy(next.refundPolicy);
  };
  const [paymentInstructions, setPaymentInstructions] = useState<string>(
    openedFrom.paymentInstructions,
  );
  // Whether the payment fields are open: only once they were set from settings a read answered. When the settings stop
  // being known while the form is open, they close again, and open on the next read's answer.
  const [paymentOpen, setPaymentOpen] = useState(settingsLoaded);
  const [saving, setSaving] = useState(false);
  // The game before a save that failed. That save can have landed with only its answer lost, and the page's copy then has
  // the new schedule: a second try would find nothing new to tell the players.
  const playersKnow = useRef<Game | null>(null);
  // The settings the open payment fields were last set from, by content. The page reads the settings again (on focus,
  // on a change) and hands the editor a new object each time, which is no reason to drop the host's edits. State, not a
  // ref: Save takes it from the same render as the field values it sends.
  const [shownKey, setShownKey] = useState<string | null>(() =>
    settingsLoaded ? settingsContentKey(settings, game) : null,
  );
  // The open payment fields were set again from settings saved somewhere else; the form says so.
  const [paymentReplaced, setPaymentReplaced] = useState(false);
  // The last Save whose settings write failed. Its outcome is unknown, so the fields close until the page's fresh read
  // answers, and that answer tells what became of the host's values (below).
  const failedSend = useRef<FailedSettingsSend | null>(null);
  useEffect(() => {
    if (!settingsLoaded) {
      setPaymentOpen(false);
      return;
    }
    const key = settingsContentKey(settings, game);
    // Open on these settings already (a re-read answered the same): the host's edits stay.
    if (paymentOpen && key === shownKey) return;
    // While a Save is out, the open fields are what it sends; other settings are taken once it is over (on success the
    // editor closes).
    if (paymentOpen && saving) return;
    // Closed fields that open after this editor's settings write failed keep what the host typed or start from what is
    // stored. Either way the send is used up here: from now on the fields hold what the host goes on from.
    const failed = paymentOpen ? null : failedSend.current;
    failedSend.current = null;
    if (
      failed &&
      (key === failed.fromKey || (settings && failed.sent && holdsSent(settings, failed.sent)))
    ) {
      // The settings are still the ones the fields were set from (the write did not land and nothing else was saved),
      // or they hold what the write sent (it landed and its answer was lost). Nothing sets the fields while they are
      // closed, so they still hold what the host last typed, edits made while the Save was out included. They open as
      // they are, and the next Save's check finds the settings it expects.
      setPaymentReplaced(false);
      setShownKey(key);
      setPaymentOpen(true);
      return;
    }
    const from = paymentFieldsFrom(settings, game);
    // Otherwise the fields open on what was read, or, open already, the page now holds other settings than the ones
    // they show: saved somewhere else while the form was open, or a settings row made for a game that had none. Save
    // sends every payment field, so fields left on the older settings would write them back over the newer ones.
    // After a failed write, these are settings saved somewhere else, and the host's values are gone from the fields.
    const replaced = paymentOpen || failed !== null;
    setPaymentReplaced(replaced);
    // Said in a toast too, each time: its live region is always there, so a screen reader hears every replacement.
    if (replaced) toast.info(PAYMENT_REPLACED_MESSAGE);
    setShownKey(key);
    setRequiresApproval(from.requiresApproval);
    setAcceptedMethodIds(from.acceptedMethodIds);
    setPaymentHoldMinutes(from.paymentHoldMinutes);
    setPaymentDeadline(from.paymentDeadline);
    setStoredDeadline(from.storedDeadline);
    setRefundPolicy(from.refundPolicy);
    setPaymentInstructions(from.paymentInstructions);
    // The game's own policy fields keep what the host typed.
    setEditPolicy((p) => ({
      ...p,
      entryFee: from.entryFee,
      requiresApproval: from.requiresApproval,
      refundRule: from.refundRule,
      lateRefundPct: from.lateRefundPct,
      refundPolicy: from.refundPolicy.trim(),
    }));
    // The price is the entry fee: it starts from the fee that was read, as on open.
    setPrice(Math.max(0, from.entryFee));
    setPaymentOpen(true);
  }, [settingsLoaded, settings, game, paymentOpen, saving, shownKey]);
  const [myMethods, setMyMethods] = useState<PaymentMethod[]>([]);
  const [methodsRead, setMethodsRead] = useState<"loading" | "retrying" | "read">("loading");
  const [coverUploading, setCoverUploading] = useState(false);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  // Whether the editor is still on screen. A Save goes on after the host leaves the page (Back) while it runs, and
  // closing the editor then would navigate them back to the game.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Host-as (team/gym) — only editable before the game starts.
  const hasStarted = computeLiveStatus(game) !== "scheduled";
  const geocode = useServerFn(geocodeAddress);
  const fetchMyTeams = useServerFn(listMyTeams);
  const fetchMyOrgs = useServerFn(listMyOrgs);
  const myTeamsQuery = useQuery({
    queryKey: ["my-teams", user?.id ?? "anon"],
    queryFn: () => fetchMyTeams(),
    enabled: !!user && !hasStarted,
    staleTime: 30_000,
  });
  const myOrgsQuery = useQuery({
    queryKey: ["my-orgs", user?.id ?? "anon"],
    queryFn: () => fetchMyOrgs(),
    enabled: !!user && !hasStarted,
    staleTime: 30_000,
  });
  type EditAffiliation = {
    source: "team" | "org";
    id: string;
    name: string;
    kind?: "team" | "coach";
  };
  const editAffiliations: EditAffiliation[] = [
    ...(myTeamsQuery.data ?? []).map((t) => ({
      source: "team" as const,
      id: t.id,
      name: t.name,
      kind: t.kind,
    })),
    ...(myOrgsQuery.data ?? []).map((o) => ({ source: "org" as const, id: o.id, name: o.name })),
  ];
  const affLabel = (a: EditAffiliation) =>
    a.source === "org" ? "Gym" : a.kind === "coach" ? "Trainer" : "Team";
  const initialAff: EditAffiliation | null = game.teamId
    ? { source: "team", id: game.teamId, name: "", kind: "team" }
    : game.orgId
      ? { source: "org", id: game.orgId, name: "" }
      : null;
  const [selectedAff, setSelectedAff] = useState<EditAffiliation | null>(initialAff);
  useEffect(() => {
    if (!selectedAff) return;
    const match = editAffiliations.find(
      (a) => a.source === selectedAff.source && a.id === selectedAff.id,
    );
    if (match && match.name && !selectedAff.name) setSelectedAff(match);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editAffiliations.length]);

  // The host's payment methods, tried until a read answers: a failed read is not "No payment methods yet". Until one
  // answers, the accepted methods can't be changed here, and Save sends the ones the settings hold.
  useEffect(
    () =>
      readUntilAnswered(
        (signal) => listMyPaymentMethods(signal),
        (m) => {
          setMyMethods(m.filter((x) => x.is_enabled));
          setMethodsRead("read");
        },
        () => setMethodsRead("retrying"),
      ),
    [],
  );

  const save = async () => {
    if (saving) return;
    setSaving(true);
    // Decided once, when Save is tapped: a read that answers while the save is out must not add the payment fields to it.
    const savesPayment = paymentOpen;
    // The settings the field values this Save sends were set from.
    const sentFromKey = shownKey;
    try {
      const policyCheck = validateGamePolicy({
        ...editPolicy,
        entryFee: Math.max(0, Number(price) || 0),
        requiresApproval,
      });
      if (!policyCheck.ok) {
        toast.error(policyCheck.error);
        setSaving(false);
        return;
      }
      const mp = Math.max(2, Math.min(30, Number(maxPlayers) || game.maxPlayers));
      const pr = Math.max(0, Number(price) || 0);
      if (allDay && !isDateKey(firstDay)) {
        toast.error("Pick a start date.");
        return;
      }
      const iso = allDay ? "" : new Date(dateLocal).toISOString();
      const startMs = new Date(dateLocal).getTime();
      const endMs = new Date(endLocal).getTime();
      if (!allDay && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs <= startMs) {
        toast.error("End time must be after the start time.");
        return;
      }
      const nextDurationMin =
        !allDay && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
          ? Math.round((endMs - startMs) / 60000)
          : null;
      // Re-resolve venue coordinates whenever the host edits the address so
      // viewer-relative distance stays accurate.
      const nextLocation = location.trim() || game.location;
      let venue: { lat: number; lng: number } | null = null;
      let venueChanged = false;
      if (nextLocation !== game.location) {
        venueChanged = true;
        try {
          const res = await geocode({ data: { address: nextLocation } });
          venue = { lat: res.lat, lng: res.lng };
        } catch {
          venue = null;
        }
      }
      const trimmedImage = image.trim();
      const finalImage = trimmedImage || imageFor(sport);
      const schedule: Schedule = allDay
        ? allDaySchedule(firstDay, lastDay, zone)
        : {
            date: Number.isFinite(startMs) ? iso : game.date,
            duration: nextDurationMin ? `${nextDurationMin} min` : duration.trim() || game.duration,
            endsAt: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
            allDay: false,
          };
      const before = playersKnow.current ?? game;
      const changes = {
        title: title.trim() || game.title,
        sport,
        skill,
        minAge,
        maxAge,
        location: nextLocation,
        neighborhood: neighborhood.trim(),
        ...(venueChanged ? { lat: venue?.lat ?? null, lng: venue?.lng ?? null } : {}),
        ...schedule,
        maxPlayers: mp,
        minPlayers: Math.min(editPolicy.minPlayers, mp),
        allowWaitlist: editPolicy.allowWaitlist,
        cancellationPolicy: editPolicy.cancellationPolicy,
        cancellationNotes: editPolicy.cancellationNotes || null,
        cancelCutoffMin: editPolicy.cancelCutoffMin,
        gameRules: editPolicy.gameRules || null,
        indoor,
        isPrivate,
        image: finalImage,
        description,
        positionsNeeded: positionsCleanup(positionsNeeded),
        ...(hasStarted
          ? {}
          : {
              teamId: selectedAff?.source === "team" ? selectedAff.id : null,
              orgId: selectedAff?.source === "org" ? selectedAff.id : null,
            }),
      } as Partial<Game>;
      // A failed save leaves the page on the stored game, not on values nobody else sees. The form keeps what was typed.
      const updated = await updateHostedGame(game.id, changes, { undoOnError: true }).catch(
        (err: unknown) => {
          toast.error(userErrorMessage(err, "Couldn't save your changes. Please try again."));
          return undefined;
        },
      );
      if (!updated) {
        playersKnow.current = before;
        return;
      }
      playersKnow.current = null;

      // Payment fields still closed (settings unread): the save is the game's own fields, and the settings stay as
      // they are. Nothing about them changed, so the page's copy (unread) stays as it is too.
      // Open: the stored settings are read first. When they are not the ones the fields were set from (saved somewhere
      // else since), writing the fields would put the older settings back over them, so the payment part, price
      // included, is left out and the host is asked to look again. The page is told its copy is out of date, so it reads
      // the settings again and the fields open on the newest (that read is numbered when it is sent, so a read the page
      // already has out can't be dropped for this one's older answer). A check that fails leaves the payment part out
      // too. None of this rests on the editor still being open or on the page having heard of the change.
      // The write then goes only over the row this check read (saveGamePaymentSettingsIfUnchanged): a save elsewhere
      // that lands between the check and the write turns it into the same "saved somewhere else", and nothing is
      // written over it.
      let paymentOvertaken = false;
      let paymentUnchecked = false;
      // The settings write or the price write failed; its own toast says which.
      let paymentFailed = false;
      let stored: GamePaymentSettings | null = null;
      if (savesPayment) {
        try {
          stored = await getGamePaymentSettings(game.id);
          if (settingsContentKey(stored, game) !== sentFromKey) {
            paymentOvertaken = true;
            onSettingsUnknown();
          }
        } catch {
          paymentUnchecked = true;
        }
      }
      if (savesPayment && !paymentOvertaken && !paymentUnchecked) {
        let settingsWritten = false;
        // What the write sends. It stays null when working it out throws, and then nothing was sent.
        let sent: GamePaymentSettingsInput | null = null;
        try {
          sent = {
            game_id: game.id,
            entry_fee: pr,
            accepted_method_ids: pr > 0 ? Array.from(acceptedMethodIds) : [],
            payment_deadline: instantToSave(paymentDeadline, storedDeadline),
            // Only send the hold when it's set or the column is already live, so
            // this save still works if the client ships before the migration.
            ...(paymentHoldMinutes !== null || (settings && "payment_hold_minutes" in settings)
              ? { payment_hold_minutes: pr > 0 ? paymentHoldMinutes : null }
              : {}),
            refund_policy: refundPolicy.trim() || null,
            ...(pr > 0
              ? { refund_rule: editPolicy.refundRule, late_refund_pct: editPolicy.lateRefundPct }
              : {}),
            payment_instructions: paymentInstructions.trim() || null,
            requires_approval: requiresApproval,
          };
          const result = await saveGamePaymentSettingsIfUnchanged(sent, stored);
          if (result.kind === "changed") {
            // Saved somewhere else between the check and the write: nothing was written over it.
            paymentOvertaken = true;
            onSettingsUnknown();
          } else {
            settingsWritten = true;
            // A failed write before this one has nothing left to put back.
            failedSend.current = null;
            onSettingsSaved(result.row);
            // The open fields are what was just stored, and the page now holds that row. An editor kept open after a
            // failed price write must not take it for settings saved somewhere else.
            setShownKey(settingsContentKey(result.row, game));
          }
        } catch (err: unknown) {
          paymentFailed = true;
          // Kept before the page is told: telling it closes the fields, and its next read opens them again.
          failedSend.current = { fromKey: sentFromKey, sent };
          // The settings may have changed all the same: the write failed after it landed, or a read after a write that
          // matched nothing failed. Reopening on the page's copy from before the save would write it back over them.
          onSettingsUnknown();
          toast.error(
            userErrorMessage(
              err,
              "Saved the game, but couldn't update its payment settings. Please try again.",
            ),
          );
        }
        // The price is the entry fee the settings hold. It goes to the game once the settings are written with it, so
        // a Save that leaves the settings out leaves the price out too. Sent every time: the game's price this browser
        // holds is set before its write and kept when the write fails, so it can't tell whether the stored one matches.
        if (settingsWritten) {
          await updateHostedGame(game.id, { price: pr } as Partial<Game>).catch((err: unknown) => {
            paymentFailed = true;
            toast.error(
              userErrorMessage(
                err,
                "Saved the payment settings, but couldn't update the game's price. Please try again.",
              ),
            );
          });
        }
      }

      // Tell confirmed players when the schedule changed: their plans and calendar invites depend on it.
      const news = scheduleNews(before, schedule, title.trim() || game.title, zone);
      if (news) {
        void (async () => {
          try {
            const { data: roster } = await supabase
              .from("game_participants")
              .select("user_id")
              .eq("game_id", game.id);
            const targets = (roster ?? [])
              .map((r: { user_id: string }) => String(r.user_id))
              .filter((uid) => uid && uid !== user?.id);
            await Promise.all(
              targets.map((uid) =>
                createNotification({
                  user_id: uid,
                  type: "game_time_changed",
                  title: `Schedule updated: ${title.trim() || game.title}`,
                  body: news,
                  link: `/games/${game.id}`,
                }).catch(() => {}),
              ),
            );
          } catch {
            /* best effort */
          }
        })();
      }

      if (paymentOvertaken || paymentUnchecked) {
        // The editor stays open: when other settings were stored, its payment fields close until the page's fresh read
        // answers and then open on it; otherwise the host can save again.
        toast.error(paymentOvertaken ? PAYMENT_OVERTAKEN_MESSAGE : PAYMENT_UNCHECKED_MESSAGE);
        return;
      }
      if (paymentFailed) {
        // Its error toast has said what failed, and "Game updated." after it would read as if all of it was saved. The
        // editor stays open for the host to save again; what was written stays written.
        return;
      }
      toast.success(
        savesPayment ? "Game updated." : "Game updated. Its payment settings weren't changed.",
      );
      // Once the host has left the page, closing the editor would navigate them back to it.
      if (mounted.current) onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm grid place-items-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div className="w-[min(100%,40rem)] rounded-2xl border border-border bg-surface p-4 max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 id={titleId} className="font-display text-lg font-bold">
            Edit game
          </h2>
          <button
            onClick={onClose}
            disabled={saving}
            className="grid h-9 w-9 place-items-center rounded-full border border-border disabled:opacity-60"
            aria-label="Close"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-3 space-y-4">
          {/* Host as (team/gym) — locked once the game starts */}
          <Field label={hasStarted ? "Host as (locked — game has started)" : "Host as"} group>
            {hasStarted ? (
              <div className="rounded-xl border border-border bg-background px-3 py-2 text-sm text-muted-foreground">
                {game.teamId ? "Team" : game.orgId ? "Gym" : "Personal"} affiliation is locked after
                the game starts.
              </div>
            ) : editAffiliations.length === 0 ? (
              <div className="rounded-xl border border-border bg-background px-3 py-2 text-sm text-muted-foreground">
                No teams or gyms available.
              </div>
            ) : (
              <div className="flex gap-2 overflow-x-auto scrollbar-hide -mx-1 px-1">
                {editAffiliations.map((a) => {
                  const active = selectedAff?.source === a.source && selectedAff.id === a.id;
                  return (
                    <button
                      type="button"
                      key={`${a.source}:${a.id}`}
                      onClick={() => setSelectedAff(a)}
                      className={`shrink-0 flex items-center gap-2 rounded-full border px-3 py-2 text-sm font-semibold ${
                        active
                          ? "border-lime bg-lime/10 text-lime"
                          : "border-border bg-background text-muted-foreground"
                      }`}
                    >
                      <span className="grid h-6 w-6 place-items-center rounded-full bg-surface text-xs font-bold">
                        {(a.name || "?").slice(0, 1).toUpperCase()}
                      </span>
                      <span className="truncate max-w-[10rem]">{a.name || "Loading…"}</span>
                      <span className="micro-label opacity-70">{affLabel(a)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </Field>

          {/* Sport grid */}
          <Field label="Sport" group>
            <div className="grid grid-cols-3 gap-2">
              {SPORTS.map((s) => {
                const active = sport === s.name;
                return (
                  <button
                    type="button"
                    key={s.name}
                    onClick={() => {
                      setSport(s.name);
                      setPositionsNeeded({});
                    }}
                    className={`flex flex-col items-center gap-1 rounded-2xl border px-2 py-3 text-xs font-semibold transition-all ${
                      active
                        ? "border-lime bg-lime/10 text-lime"
                        : "border-border bg-background text-muted-foreground"
                    }`}
                  >
                    <span className="text-2xl">{s.emoji}</span>
                    <span>{s.name}</span>
                  </button>
                );
              })}
            </div>
          </Field>

          {/* Cover photo */}
          <Field label="Cover photo" group>
            <div className="relative overflow-hidden rounded-2xl border border-border bg-background">
              <img
                src={image || imageFor(sport)}
                alt="Game cover preview"
                className="h-32 w-full object-cover"
              />
              <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/70 to-transparent p-2">
                <span className="text-[11px] text-white/90">
                  {image ? "Custom cover" : "Default cover"}
                </span>
                <div className="flex items-center gap-2">
                  {image && (
                    <button
                      type="button"
                      onClick={() => setImage("")}
                      className="grid h-7 w-7 place-items-center rounded-full bg-black/60 text-white"
                      aria-label="Remove cover"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={coverUploading || !user}
                    onClick={() => coverInputRef.current?.click()}
                    className="rounded-full bg-lime px-3 py-1 text-[11px] font-bold text-primary-foreground disabled:opacity-60"
                  >
                    {coverUploading ? "Uploading…" : image ? "Replace" : "Upload"}
                  </button>
                </div>
              </div>
              <input
                ref={coverInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file || !user) return;
                  const ext = (file.name.split(".").pop() || "").toLowerCase();
                  if (!["jpg", "jpeg", "png", "webp"].includes(ext)) {
                    toast.error("Please choose a JPG, PNG or WEBP image.");
                    return;
                  }
                  if (file.type && !isAllowedImageMime(file.type)) {
                    toast.error("Please choose a JPG, PNG or WEBP image.");
                    return;
                  }
                  if (file.size > MAX_IMAGE_BYTES) {
                    toast.error("Image too large (max 8MB).");
                    return;
                  }
                  setCoverUploading(true);
                  try {
                    // G3b: staged privately, then validated, stripped and safety-scanned by the server, which
                    // publishes the clean copy. A reference (storage://game-covers/...) is kept, not a signed URL.
                    setImage(await uploadImageFileToBucket("game-covers", user.id, file));
                  } catch (err: unknown) {
                    // Our own refusals (the safety hold, the stored-bytes checks) show as they are (WP 4.0).
                    toast.error(
                      imageUploadErrorMessage(err, "Couldn't upload that image. Please try again."),
                    );
                  } finally {
                    setCoverUploading(false);
                  }
                }}
              />
            </div>
            <input
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="Or paste image URL…"
              className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2 text-xs"
            />
          </Field>

          <Field label="Title">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
            />
          </Field>

          <Field label="Venue address">
            <LocationAutocomplete
              value={location}
              onChange={setLocation}
              placeholder="Search court, park or venue"
            />
          </Field>

          <Field label="Neighborhood">
            <input
              value={neighborhood}
              onChange={(e) => setNeighborhood(e.target.value)}
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
            />
          </Field>

          {/* Skill chips */}
          <Field label={`Skill level · ${scaleForSport(sport).system}`} group>
            <TierChips
              scale={scaleForSport(sport)}
              selected={selectedSkillTiers}
              size="lg"
              ariaPrefix={sport}
              onToggle={(tier) => setSkill(toggleSkillTier(sport, skill, tier))}
              leading={
                <button
                  type="button"
                  aria-pressed={selectedSkillTiers.length === 0}
                  onClick={() => setSkill(ANY_SKILL)}
                  className={`shrink-0 rounded-full border px-4 py-2 text-xs font-semibold ${
                    selectedSkillTiers.length === 0
                      ? "border-lime bg-lime text-primary-foreground"
                      : "border-border bg-surface text-muted-foreground"
                  }`}
                >
                  {ANY_SKILL}
                </button>
              }
            />
            {skillMulti && (
              <p className="mt-2 text-[11px] text-muted-foreground">
                Pick a level in each football format — selections combine.
              </p>
            )}
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label={allDay ? "First day" : "Date & time"}>
              <input
                type={allDay ? "date" : "datetime-local"}
                value={allDay ? firstDay : dateLocal}
                onChange={(e) =>
                  allDay ? setPickedDay(e.target.value) : setDateLocal(e.target.value)
                }
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm [color-scheme:dark]"
              />
            </Field>
            <Field label={allDay ? "Last day" : "Ends (date & time)"}>
              <input
                type={allDay ? "date" : "datetime-local"}
                value={allDay ? lastDay : endLocal}
                min={allDay ? firstDay : dateLocal}
                disabled={allDay}
                onChange={(e) => setEndLocal(e.target.value)}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm [color-scheme:dark] disabled:opacity-50"
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleAllDay}
              className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${
                allDay
                  ? "border-lime bg-lime/10 text-lime"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              All-day event
            </button>
            {!allDay &&
              [60, 90, 120, 180].map((min) => (
                <button
                  key={min}
                  type="button"
                  onClick={() => {
                    const start = new Date(dateLocal).getTime();
                    if (Number.isFinite(start)) setEndLocal(toLocalInput(start + min * 60000));
                  }}
                  className="rounded-full border border-border bg-background px-3 py-1.5 text-xs font-semibold text-muted-foreground"
                >
                  {min < 120 ? `${min} min` : `${min / 60} h`}
                </button>
              ))}
          </div>

          {/* Game policy: limits, waitlist, cancellation, refunds, rules */}
          <Field label="Game policy" group>
            <GamePolicyFields
              value={{
                ...editPolicy,
                entryFee: Math.max(0, Number(price) || 0),
                requiresApproval,
                refundPolicy,
              }}
              onChange={applyPolicy}
              idPrefix="edit-policy"
              showPayment={paymentOpen}
            />
          </Field>

          {/* Paid game toggle */}
          <Field label="Details" group>
            {paymentOpen && paymentReplaced && (
              <p className="mb-2 rounded-2xl border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                {PAYMENT_REPLACED_MESSAGE}
              </p>
            )}
            {!paymentOpen ? (
              <div className="rounded-2xl border border-border bg-background px-3 py-2.5">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <DollarSign className="h-4 w-4 text-muted-foreground" aria-hidden />
                  Payment settings
                </div>
                <p className="mt-1 text-xs text-muted-foreground" role="status">
                  {settingsRetrying
                    ? SETTINGS_RETRYING_MESSAGE
                    : "Loading this game's payment settings…"}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  You can save your other changes now. The entry fee, payment methods and approval
                  setting stay as they are.
                </p>
              </div>
            ) : (
              <div className="rounded-2xl border border-border bg-background px-3 py-2.5">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm">
                    <DollarSign
                      className={`h-4 w-4 ${price > 0 ? "text-lime" : "text-muted-foreground"}`}
                    />
                    <span className="font-medium">Paid game</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setPrice(price > 0 ? 0 : 10)}
                    className={`relative h-6 w-10 rounded-full transition-colors ${price > 0 ? "bg-lime" : "bg-secondary"}`}
                    aria-label="Toggle paid game"
                  >
                    <span
                      className="absolute top-0.5 h-5 w-5 rounded-full bg-background shadow transition-all"
                      style={{ left: price > 0 ? "calc(100% - 1.375rem)" : "0.125rem" }}
                    />
                  </button>
                </div>
                {price > 0 && (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Entry fee
                    </span>
                    <div className="relative flex-1">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                        $
                      </span>
                      <input
                        type="number"
                        min={1}
                        step="0.01"
                        value={price}
                        onChange={(e) => setPrice(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full rounded-xl border border-border bg-surface pl-7 pr-3 py-1.5 text-sm outline-none focus:border-lime"
                      />
                    </div>
                    <span className="text-[11px] text-muted-foreground">per player</span>
                  </div>
                )}
              </div>
            )}
            <EditToggle
              icon={<Home className="h-4 w-4" />}
              label="Indoor venue"
              value={indoor}
              onChange={setIndoor}
            />
            <EditToggle
              icon={<Lock className="h-4 w-4" />}
              label="Private (invite only)"
              value={isPrivate}
              onChange={setIsPrivate}
            />
            {paymentOpen && (
              <EditToggle
                icon={<ShieldCheck className="h-4 w-4" />}
                label="Require my approval to join"
                value={requiresApproval}
                onChange={setRequiresApproval}
              />
            )}
            {paymentOpen && requiresApproval && (
              <p className="px-1 text-[11px] text-muted-foreground">
                Players send a pickup request and you approve or decline each one.
              </p>
            )}
            <AgeRequirementFields
              minAge={minAge}
              maxAge={maxAge}
              onChange={(n) => {
                setMinAge(n.minAge);
                setMaxAge(n.maxAge);
              }}
              idPrefix="edit-age"
            />
          </Field>

          {paymentOpen && price > 0 && (
            <Field label="Accepted payment methods" group>
              {methodsRead !== "read" ? (
                <div className="rounded-2xl border border-border bg-background p-3 text-xs">
                  <p className="text-muted-foreground" role="status">
                    {methodsRead === "retrying"
                      ? METHODS_RETRYING_MESSAGE
                      : "Loading your payment methods…"}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    The methods this game accepts stay as they are.
                  </p>
                </div>
              ) : myMethods.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-coral/40 bg-coral/5 p-3 text-xs">
                  <div className="font-semibold text-coral">No payment methods yet</div>
                  <p className="mt-1 text-muted-foreground">
                    Add Venmo, Cash App, Zelle, or others in the Payments tab so players can pay.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {myMethods.map((m) => {
                    const meta = paymentTypeMeta(m.payment_type);
                    const on = acceptedMethodIds.has(m.id);
                    return (
                      <button
                        type="button"
                        key={m.id}
                        onClick={() => {
                          const n = new Set(acceptedMethodIds);
                          if (on) n.delete(m.id);
                          else n.add(m.id);
                          setAcceptedMethodIds(n);
                        }}
                        className={`flex w-full items-center gap-3 rounded-2xl border p-2.5 text-left ${
                          on ? "border-lime bg-lime/5" : "border-border bg-background"
                        }`}
                      >
                        <div className="grid h-8 w-8 place-items-center rounded-xl bg-secondary text-base">
                          {meta.emoji}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-semibold">
                            {m.label || meta.name}
                          </div>
                          <div className="truncate text-[11px] text-muted-foreground">
                            {m.username || m.contact_info}
                          </div>
                        </div>
                        <div
                          className={`grid h-5 w-5 place-items-center rounded-full ${
                            on ? "bg-lime text-primary-foreground" : "border border-border"
                          }`}
                        >
                          {on && <Check className="h-3 w-3" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>
          )}

          {paymentOpen && price > 0 && (
            <Field label="Payment deadline (optional)">
              <input
                type="datetime-local"
                value={paymentDeadline}
                onChange={(e) => setPaymentDeadline(e.target.value)}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm [color-scheme:dark]"
              />
            </Field>
          )}

          {paymentOpen && price > 0 && (
            <Field label="Hold approved spots for">
              <select
                value={paymentHoldMinutes ?? ""}
                onChange={(e) =>
                  setPaymentHoldMinutes(e.target.value ? Number(e.target.value) : null)
                }
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
              >
                {PAYMENT_HOLD_OPTIONS.map((o) => (
                  <option key={o.label} value={o.minutes ?? ""}>
                    {o.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Approved players who haven't sent payment by then lose the spot, and the next player
                on the waitlist is notified. Holds never release after tip-off.
              </p>
            </Field>
          )}

          {paymentOpen && price > 0 && (
            <Field label="Payment instructions (optional)">
              <textarea
                value={paymentInstructions}
                onChange={(e) => setPaymentInstructions(e.target.value)}
                rows={2}
                placeholder="e.g. Include your full name in the payment note."
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm resize-none"
              />
            </Field>
          )}

          <Field label="Description">
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
            />
          </Field>

          <Field label="Positions needed" group>
            <PositionsPicker sport={sport} value={positionsNeeded} onChange={setPositionsNeeded} />
          </Field>
        </div>
        <BlockedUsersSection hostId={hostId} />
        <div className="mt-4 flex items-center gap-2">
          <button
            onClick={onClose}
            disabled={saving}
            className="flex-1 rounded-xl border border-border bg-background py-2.5 text-sm font-semibold disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            onClick={save}
            disabled={saving}
            className="flex-1 rounded-xl bg-lime-gradient py-2.5 text-sm font-bold text-primary-foreground disabled:opacity-60"
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditToggle({
  icon,
  label,
  value,
  onChange,
}: {
  icon: React.ReactNode;
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!value)}
      className="mt-2 flex w-full items-center justify-between rounded-2xl border border-border bg-background px-3 py-2.5 text-sm"
    >
      <span className="flex items-center gap-2">
        <span className={value ? "text-lime" : "text-muted-foreground"}>{icon}</span>
        <span className="font-medium">{label}</span>
      </span>
      <span
        className={`relative h-6 w-10 rounded-full transition-colors ${value ? "bg-lime" : "bg-secondary"}`}
      >
        <span
          className="absolute top-0.5 h-5 w-5 rounded-full bg-background shadow transition-all"
          style={{ left: value ? "calc(100% - 1.375rem)" : "0.125rem" }}
        />
      </span>
    </button>
  );
}

type Schedule = Pick<Game, "date" | "duration" | "allDay"> & { endsAt?: string | null };

/** The first and last day that times (ms) cover in the game's zone, or null when there is no start. */
function daysCovered(start: number, end: number, zone: string, allDay = false) {
  if (!Number.isFinite(start)) return null;
  let last = end > start ? end : start;
  // Whole days of an all-day game count from its start (allDayLastDay): 48 hours from Friday 6 PM would end on
  // Saturday. With a minute less, a timed game made all-day ends on the day its times did, Sunday.
  if (!allDay && (last - start) % (ALL_DAY_MIN * MINUTE_MS) === 0) last -= MINUTE_MS;
  return {
    first: dateKeyInZone(start, zone),
    last: allDayLastKey(new Date(start), new Date(last), zone),
  };
}

/** Stored as a game created all-day (whenRangeToPlan): from midnight in its zone, in whole days. */
function allDaySchedule(first: string, last: string, zone: string): Schedule {
  const start = zonedTimeToInstant(first, "00:00", zone);
  const minutes = (daysBetweenKeys(first, last) + 1) * ALL_DAY_MIN;
  return {
    date: start.toISOString(),
    duration: `${minutes} min`,
    endsAt: new Date(start.getTime() + minutes * MINUTE_MS).toISOString(),
    allDay: true,
  };
}

/**
 * What players are told about a changed schedule, or "" when it is the same to the minute. It is stored and pushed, and
 * maybe read on a later day, so it names the date, never "Today" or "Tomorrow".
 */
function scheduleNews(before: Schedule, after: Schedule, title: string, zone: string): string {
  if (after.allDay) {
    // Only a new first day is news: in the game's zone, or as the app shows it, which can change alone when old times
    // are put right.
    const day = (s: Schedule) => `${dateKeyInZone(s.date, zone)} ${formatDatedWhen(s)}`;
    if (before.allDay && day(before) === day(after)) return "";
    return `${title} is now an all-day event ${formatAllDayStart(after)}.`;
  }
  const line = (label: string, was: number, now: number) =>
    before.allDay || toLocalInput(was) !== toLocalInput(now)
      ? `New ${label} time: ${formatDatedWhen({ date: new Date(now).toISOString() })}.`
      : "";
  return [
    line("start", new Date(before.date).getTime(), new Date(after.date).getTime()),
    line("end", gameEndsAt(before), gameEndsAt(after)),
  ]
    .filter(Boolean)
    .join(" ");
}

/** ms -> value for a <input type="datetime-local"> in local time. */
function toLocalInput(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function BlockedUsersSection({ hostId }: { hostId: string }) {
  const { users, loading, unblock, unblocking } = useBlockedUsersList();

  if (!hostId) return null;

  return (
    <div className="mt-4 rounded-xl border border-border bg-background p-3">
      <div className="micro-label text-muted-foreground mb-2">Blocked accounts</div>
      {loading ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : users.length === 0 ? (
        <div className="text-xs text-muted-foreground">
          You haven&apos;t blocked anyone. Blocked accounts can&apos;t request a spot in your games,
          message you or follow you.
        </div>
      ) : (
        <ul className="space-y-1.5">
          {users.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold truncate">{u.displayName}</span>
              <button
                type="button"
                disabled={unblocking}
                onClick={() =>
                  void unblock(u.id).then(
                    () => toast.success(`${u.displayName} unblocked.`),
                    () => toast.error("Couldn't unblock. Try again."),
                  )
                }
                className="rounded-full border border-border bg-surface px-3 py-1 text-[11px] font-semibold hover:bg-secondary disabled:opacity-60"
              >
                Unblock
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
