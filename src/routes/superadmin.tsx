import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { pageHead } from "@/lib/seo";
import { supabase } from "@/integrations/supabase/client";
import { superadminCheck } from "@/lib/superadmin.functions";
import { AccessCheckFailed } from "@/components/staff/AccessCheckFailed";
import {
  answerForAccount,
  FIRST_CHECK_RETRIES,
  firstCheckRetryDelay,
  retryFirstCheckOnly,
} from "@/lib/access-check-answer";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { OverviewTab } from "@/components/superadmin/OverviewTab";
import { UsersTab } from "@/components/superadmin/UsersTab";
import { ModerationTab } from "@/components/superadmin/ModerationTab";
import { ImagesTab } from "@/components/superadmin/ImagesTab";

import { PaymentsTab } from "@/components/superadmin/PaymentsTab";
import { MonetizationTab } from "@/components/superadmin/MonetizationTab";
import { OpsTab } from "@/components/superadmin/OpsTab";
import { ErrorsTab } from "@/components/superadmin/ErrorsTab";
import { AuditTab } from "@/components/superadmin/AuditTab";
import { YouthTab } from "@/components/superadmin/YouthTab";
import { AttentionStrip } from "@/components/superadmin/AttentionStrip";
import { AiControlsPanel } from "@/components/superadmin/AiControlsPanel";
import { LiveListingsTab } from "@/components/superadmin/LiveListingsTab";
import { DiscoveryTab } from "@/components/superadmin/DiscoveryTab";
import { ReelsWorkerTab } from "@/components/superadmin/ReelsWorkerTab";
import { ContentStudioTab } from "@/components/superadmin/ContentStudioTab";
import { ListingsClaimsPanel } from "@/components/admin/ListingsClaimsPanel";
import { LegalPublishingPanel } from "@/components/admin/LegalPublishingPanel";

export const Route = createFileRoute("/superadmin")({
  head: () =>
    pageHead({
      path: "/superadmin",
      title: "Superadmin — BallaCity",
      description: "Internal BallaCity control center.",
      noindex: true,
    }),
  ssr: false,
  component: SuperadminPage,
});

function SuperadminPage() {
  const navigate = useNavigate();
  const check = useServerFn(superadminCheck);
  const [authReady, setAuthReady] = useState(false);
  // Whose access is checked. The check is keyed by it, so one account's cached answer (shown while a re-check runs)
  // is never used for another account signed in later in this tab.
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const hasSession = sessionUserId !== null;
  // A deep link (e.g. the return from Facebook's connect dialog) can open a tab.
  const [tab, setTab] = useState(() =>
    typeof window === "undefined"
      ? "overview"
      : new URLSearchParams(window.location.search).get("tab") || "overview",
  );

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
  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ["superadmin-check", sessionUserId],
    queryFn: () => answerForAccount(sessionUserId, check({})),
    enabled: authReady && hasSession,
    // Two retries for the first check; a failed re-check is not retried (see retryFirstCheckOnly).
    retry: retryFirstCheckOnly(
      queryClient,
      ["superadmin-check", sessionUserId],
      FIRST_CHECK_RETRIES,
    ),
    retryDelay: firstCheckRetryDelay,
  });

  useEffect(() => {
    if (authReady && !hasSession) {
      navigate({ to: "/auth" });
      return;
    }
    if (!isPending && data && !data.isSuperadmin) {
      toast.error("Superadmin access required");
      navigate({ to: "/" });
    }
  }, [data, isPending, navigate, authReady, hasSession]);

  // No answer yet, including while offline (the check is paused then, and isLoading would be false).
  if (!authReady || isPending)
    return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  // The check failed: not a "no", so no toast and no trip home. A failed re-check (on refocus, say) replaces the
  // console as well, rather than keep an answer that could not be confirmed.
  if (isError)
    return (
      <AccessCheckFailed onRetry={() => void refetch({ cancelRefetch: false })} busy={isFetching} />
    );
  if (!data?.isSuperadmin) return null;

  return (
    <div className="page-shell min-h-dvh space-y-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="page-title flex items-center gap-2">
            Control center
            <Badge variant="destructive">superadmin</Badge>
          </h1>
          <p className="page-subtitle">
            Full control over accounts, content, payments and configuration. Every action is
            reversible and logged.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link to="/admin">Admin panel</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/">Back to app</Link>
          </Button>
        </div>
      </div>

      <AttentionStrip onNavigate={setTab} />

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="users">Users &amp; profiles</TabsTrigger>
          <TabsTrigger value="listings-live">Live listings</TabsTrigger>
          <TabsTrigger value="discovery">Discovery</TabsTrigger>
          <TabsTrigger value="moderation">Content</TabsTrigger>
          <TabsTrigger value="content-studio">Content studio</TabsTrigger>
          <TabsTrigger value="images">Images</TabsTrigger>
          <TabsTrigger value="payments">Payments</TabsTrigger>
          <TabsTrigger value="monetization">Monetization</TabsTrigger>
          <TabsTrigger value="ai">AI controls</TabsTrigger>
          <TabsTrigger value="ops">Ops &amp; config</TabsTrigger>
          <TabsTrigger value="errors">Errors</TabsTrigger>
          <TabsTrigger value="youth">Youth &amp; age</TabsTrigger>
          <TabsTrigger value="listings">Listings &amp; claims</TabsTrigger>
          <TabsTrigger value="legal">Legal</TabsTrigger>
          <TabsTrigger value="reels">Reels worker</TabsTrigger>
          <TabsTrigger value="audit">Audit log</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="pt-3">
          <OverviewTab />
        </TabsContent>
        <TabsContent value="users" className="pt-3">
          <UsersTab currentUserId={data.userId} />
        </TabsContent>
        <TabsContent value="listings-live" className="pt-3">
          <LiveListingsTab />
        </TabsContent>
        <TabsContent value="discovery" className="pt-3">
          <DiscoveryTab />
        </TabsContent>
        <TabsContent value="moderation" className="pt-3">
          <ModerationTab />
        </TabsContent>
        <TabsContent value="content-studio" className="pt-3">
          <ContentStudioTab />
        </TabsContent>
        <TabsContent value="images" className="pt-3">
          <ImagesTab />
        </TabsContent>

        <TabsContent value="payments" className="pt-3">
          <PaymentsTab />
        </TabsContent>
        <TabsContent value="monetization" className="pt-3">
          <MonetizationTab />
        </TabsContent>
        <TabsContent value="ai" className="pt-3">
          <AiControlsPanel />
        </TabsContent>
        <TabsContent value="ops" className="pt-3">
          <OpsTab />
        </TabsContent>
        <TabsContent value="errors" className="pt-3">
          <ErrorsTab />
        </TabsContent>
        <TabsContent value="youth" className="pt-3">
          <YouthTab />
        </TabsContent>
        <TabsContent value="listings" className="pt-3">
          <ListingsClaimsPanel />
        </TabsContent>
        <TabsContent value="legal" className="pt-3">
          <LegalPublishingPanel embedded />
        </TabsContent>
        <TabsContent value="reels" className="pt-3">
          <ReelsWorkerTab />
        </TabsContent>
        <TabsContent value="audit" className="pt-3">
          <AuditTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
