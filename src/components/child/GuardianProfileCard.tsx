import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Phone, ShieldCheck } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { GUARDIAN_CHECK_DEADLINE_MS } from "@/hooks/use-game-payment-guardian-ready";
import { readWithin } from "@/lib/read-within";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * How long each read of the guardian-account check may take (the profile row, the managed children, the guardian
 * links) before the check counts as failed: the pay page's guardian check bound (GUARDIAN_CHECK_DEADLINE_MS).
 */
export const GUARDIAN_ACCOUNT_READ_DEADLINE_MS = GUARDIAN_CHECK_DEADLINE_MS;

/** Reads the signed-in adult's account type straight from their own profile row. */
/**
 * Parents are stored with account_type "player" (the database allows only four
 * types), so a guardian is recognised by what they did: chose Parent / Guardian
 * at sign-up, or manage / are linked to at least one child.
 *
 * The check fails closed. Each of its reads has a deadline (GUARDIAN_ACCOUNT_READ_DEADLINE_MS), and a read that
 * failed or ran past it fails the check: it is never taken as "not a guardian". Until there is an answer, `loading`
 * (still asking, offline included) or `isError` (it failed; `refetch` asks again) is true and `isGuardian` is false,
 * so a caller that must know shows neither the guardian's nor the player's screen then. An answer already in is kept
 * while a later refresh fails.
 */
export function useIsGuardianAccount(): {
  /** The answer is in and it is yes. */
  isGuardian: boolean;
  /** Signed in, no answer yet, and the check has not failed: still asking, or held until the device is back online. */
  loading: boolean;
  /** Signed in, no answer, and the check failed (an error, or no answer within the deadline). */
  isError: boolean;
  /** Ask again (Try again). */
  refetch: () => void;
} {
  const { user } = useAuth();
  const q = useQuery({
    queryKey: ["is-guardian-account", user?.id],
    enabled: !!user,
    // One more try for a dropped request; then the caller says it failed, with Try again.
    retry: 1,
    queryFn: async ({ signal }) => {
      const meta = (user!.user_metadata ?? {}) as Record<string, unknown>;
      if (meta["is_guardian"] === true) return true;
      // Google/Apple sign-up can't carry metadata; persist the choice now.
      let pending = false;
      try {
        pending = window.localStorage.getItem("ballacity.pending_guardian") === "1";
      } catch {
        /* ignore */
      }
      if (pending) {
        // The answer is known here already; saving it must not hold the check past the deadline either. The choice
        // stays on this device until the save has answered without an error, so a save that failed or never answered
        // is tried again next time.
        const saved = await readWithin(
          () => supabase.auth.updateUser({ data: { is_guardian: true } }),
          signal,
          GUARDIAN_ACCOUNT_READ_DEADLINE_MS,
        )
          .then((result) => !result.error)
          .catch(() => false);
        if (saved) {
          try {
            window.localStorage.removeItem("ballacity.pending_guardian");
          } catch {
            /* ignore */
          }
        }
        return true;
      }
      const uid = user!.id;
      // React Query cancelling the check (a Try again, or nobody left waiting) cancels its reads.
      const reads = new AbortController();
      const stopReads = () => reads.abort();
      signal.addEventListener("abort", stopReads, { once: true });
      /**
       * A read's answer, picked from its result by `answer`. A read that failed (an error, no answer in its result, or
       * no answer within the deadline) throws instead, and cancels the check's other reads: it is not a "no". Nothing
       * of the database's reaches the screen.
       */
      const within = <Q extends PromiseLike<{ error: unknown }>, V>(
        read: (s: AbortSignal) => Q,
        answer: (result: Awaited<Q>) => V | undefined,
      ): Promise<V> =>
        readWithin(read, reads.signal, GUARDIAN_ACCOUNT_READ_DEADLINE_MS)
          .then((result) => {
            const value = result.error ? undefined : answer(result);
            if (value === undefined) throw new Error("guardian account check: a read failed");
            return value;
          })
          .catch((e: unknown) => {
            reads.abort();
            throw e;
          });
      /** A count read's answer; a result with no count has none. */
      const counted = (result: { count: number | null }) => result.count ?? undefined;
      try {
        const [accountType, managed, linked] = await Promise.all([
          within(
            (s: AbortSignal) =>
              supabase
                .from("profiles")
                .select("account_type")
                .eq("id", uid)
                .abortSignal(s)
                .maybeSingle(),
            // No profile row is an answer (not a parent's).
            (result) => (result.data?.account_type as string | null | undefined) ?? null,
          ),
          within(
            (s: AbortSignal) =>
              supabase
                .from("managed_accounts")
                .select("child_user_id", { count: "exact", head: true })
                .eq("managed_by", uid)
                .abortSignal(s),
            counted,
          ),
          within(
            (s: AbortSignal) =>
              supabase
                .from("guardian_links")
                .select("id", { count: "exact", head: true })
                .eq("parent_user_id", uid)
                .neq("status", "revoked")
                .abortSignal(s),
            counted,
          ),
        ]);
        return accountType === "parent" || managed > 0 || linked > 0;
      } finally {
        signal.removeEventListener("abort", stopReads);
      }
    },
  });
  const { refetch } = q;
  const askAgain = useCallback(() => void refetch(), [refetch]);
  const answered = q.data !== undefined;
  return {
    isGuardian: q.data === true,
    loading: !!user && !answered && !q.isError,
    isError: !!user && !answered && q.isError,
    refetch: askAgain,
  };
}

/** Guardian identity + private emergency contact, shown in the Parent Center. */
export function GuardianProfileCard() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const profile = useQuery({
    queryKey: ["guardian-profile", user?.id],
    enabled: !!user,
    queryFn: async () => {
      const [{ data: p }, { data: ec }] = await Promise.all([
        supabase
          .from("profiles")
          .select("display_name, avatar_url")
          .eq("id", user!.id)
          .maybeSingle(),
        supabase.rpc("get_my_emergency_contact"),
      ]);
      const row = Array.isArray(ec) ? ec[0] : ec;
      return {
        name: p?.display_name ?? "",
        avatar: p?.avatar_url ?? null,
        contactName: row?.contact_name ?? "",
        contactPhone: row?.contact_phone ?? "",
        relationship: row?.relationship ?? "",
      };
    },
  });
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ contactName: "", contactPhone: "", relationship: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (profile.data) {
      const { contactName, contactPhone, relationship } = profile.data;
      setForm({ contactName, contactPhone, relationship });
    }
  }, [profile.data]);

  if (!user) return null;
  const d = profile.data;
  const hasContact = !!(d?.contactName || d?.contactPhone);

  const save = async () => {
    setSaving(true);
    const { error } = await supabase
      .from("profiles")
      .update({
        emergency_contact_name: form.contactName.trim() || null,
        emergency_contact_phone: form.contactPhone.trim() || null,
        emergency_contact_relationship: form.relationship.trim() || null,
      })
      .eq("id", user.id);
    setSaving(false);
    if (error) {
      toast.error("Couldn't save your emergency contact. Please try again.");
      return;
    }
    toast.success("Emergency contact saved");
    setEditing(false);
    qc.invalidateQueries({ queryKey: ["guardian-profile", user.id] });
  };

  return (
    <section className="mt-5 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-3">
        {d?.avatar ? (
          <img src={d.avatar} alt="" className="h-12 w-12 rounded-full object-cover" />
        ) : (
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
            <ShieldCheck className="h-6 w-6" aria-hidden />
          </div>
        )}
        <div className="min-w-0">
          <div className="truncate font-semibold">{d?.name || user.email}</div>
          <span className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
            <ShieldCheck className="h-3 w-3" aria-hidden /> Parent / Guardian
          </span>
        </div>
      </div>

      <div className="mt-4 border-t border-border pt-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Phone className="h-4 w-4" aria-hidden /> Emergency contact
          </div>
          {!editing && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              {hasContact ? "Edit" : "Add"}
            </Button>
          )}
        </div>
        {editing ? (
          <div className="mt-2 grid gap-2">
            <Input
              placeholder="Name"
              value={form.contactName}
              onChange={(e) => setForm({ ...form, contactName: e.target.value })}
            />
            <Input
              placeholder="Phone"
              type="tel"
              value={form.contactPhone}
              onChange={(e) => setForm({ ...form, contactPhone: e.target.value })}
            />
            <Input
              placeholder="Relationship (e.g. spouse, grandparent)"
              value={form.relationship}
              onChange={(e) => setForm({ ...form, relationship: e.target.value })}
            />
            <div className="flex gap-2">
              <Button size="sm" onClick={save} disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : hasContact ? (
          <p className="mt-1 text-sm text-muted-foreground">
            {d?.contactName}
            {d?.relationship ? ` (${d.relationship})` : ""}
            {d?.contactPhone ? ` · ${d.contactPhone}` : ""}
          </p>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            Add a backup contact. It isn't shared with coaches or teams.
          </p>
        )}
      </div>
    </section>
  );
}
