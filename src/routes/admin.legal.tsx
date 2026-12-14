import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { pageHead } from "@/lib/seo";
import { supabase } from "@/integrations/supabase/client";
import { adminCheck } from "@/lib/admin.functions";
import { AccessCheckFailed } from "@/components/staff/AccessCheckFailed";
import {
  answerForAccount,
  FIRST_CHECK_RETRIES,
  firstCheckRetryDelay,
  retryFirstCheckOnly,
} from "@/lib/access-check-answer";
import { LegalPublishingPanel } from "@/components/admin/LegalPublishingPanel";

export const Route = createFileRoute("/admin/legal")({
  head: () =>
    pageHead({
      path: "/admin/legal",
      title: "Legal & Compliance — BallaCity Admin",
      description: "Manage versions of BallaCity's legal and policy documents.",
      noindex: true,
    }),
  ssr: false,
  component: AdminLegalPage,
});

function AdminLegalPage() {
  const navigate = useNavigate();
  const check = useServerFn(adminCheck);
  const [authReady, setAuthReady] = useState(false);
  // Whose access is checked. The check is keyed by it, so one account's cached answer (shown while a re-check runs)
  // is never used for another account signed in later in this tab.
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const hasSession = sessionUserId !== null;

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSessionUserId(data.session?.user.id ?? null);
      setAuthReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => {
      setSessionUserId(session?.user.id ?? null);
      setAuthReady(true);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  const queryClient = useQueryClient();
  const {
    data: adminData,
    isPending: checking,
    isError,
    isFetching: checkRunning,
    refetch,
  } = useQuery({
    queryKey: ["admin-check", sessionUserId],
    queryFn: () => answerForAccount(sessionUserId, check({})),
    enabled: authReady && hasSession,
    // Two retries for the first check; a failed re-check is not retried (see retryFirstCheckOnly).
    retry: retryFirstCheckOnly(queryClient, ["admin-check", sessionUserId], FIRST_CHECK_RETRIES),
    retryDelay: firstCheckRetryDelay,
  });

  useEffect(() => {
    if (authReady && !hasSession) {
      navigate({ to: "/auth" });
      return;
    }
    if (!checking && adminData && !adminData.isAdmin) {
      toast.error("Admin access required");
      navigate({ to: "/" });
    }
  }, [adminData, checking, authReady, hasSession, navigate]);

  // No answer yet, including while offline (the check is paused then, and isLoading would be false).
  if (!authReady || checking)
    return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  // The check failed: not a "no", so no toast and no trip home. A failed re-check (on refocus, say) replaces the page
  // as well, rather than keep an answer that could not be confirmed.
  if (isError)
    return (
      <AccessCheckFailed
        onRetry={() => void refetch({ cancelRefetch: false })}
        busy={checkRunning}
      />
    );
  if (!adminData?.isAdmin) return null;

  return <LegalPublishingPanel />;
}
