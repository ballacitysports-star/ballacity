import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { useStaffAccess } from "@/hooks/use-staff-access";
import { ErrorState } from "@/components/ui/error-state";
import { showsStaffChrome } from "@/lib/staff";
import {
  DEFAULT_MAINTENANCE,
  MAINTENANCE_SETTING_KEY,
  parseMaintenance,
  shouldBlockForMaintenance,
} from "@/lib/maintenance";

export function useMaintenanceConfig() {
  const q = useQuery({
    queryKey: ["maintenance-config"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", MAINTENANCE_SETTING_KEY)
        .maybeSingle();
      if (error || !data) return DEFAULT_MAINTENANCE;
      return parseMaintenance((data as { value: unknown }).value);
    },
    staleTime: 60_000,
  });
  return q.data ?? DEFAULT_MAINTENANCE;
}

export function MaintenanceGate({ children }: { children: ReactNode }) {
  const config = useMaintenanceConfig();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { access, loading, failed, retry, retrying } = useStaffAccess();
  // Maintenance off, or a page that stays open: as before, with no wait on the staff read.
  if (!shouldBlockForMaintenance(config, pathname, false)) return <>{children}</>;
  // A staff answer held for this account (the read is keyed by the account) lets it through, even when a later
  // refresh failed.
  if (showsStaffChrome(access)) return <>{children}</>;
  // No answer yet, offline included: neither the app nor the maintenance screen.
  if (loading) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background px-6">
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      </div>
    );
  }
  return (
    <div className="grid min-h-dvh place-items-center bg-background px-6">
      <div className="max-w-md text-center">
        <p className="text-4xl">🛠️</p>
        <h1 className="mt-4 text-2xl font-bold text-foreground">We'll be right back</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          {config.message ||
            "BallaCity is getting some upgrades. Games, messages and profiles will be back shortly."}
        </p>
        <div className="mt-6 flex justify-center gap-4 text-sm">
          <Link to="/" className="font-medium text-primary underline">
            Home
          </Link>
          <Link to="/auth" className="font-medium text-primary underline">
            Staff sign in
          </Link>
        </div>
        {failed ? (
          <ErrorState
            className="mt-6 rounded-lg px-4 py-5"
            title="Couldn't check your staff access"
            description="It's usually temporary — try again in a moment."
            onRetry={retry}
            retryLabel={retrying ? "Retrying…" : "Try again"}
            retryBusy={retrying}
          />
        ) : null}
      </div>
    </div>
  );
}
