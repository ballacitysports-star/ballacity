import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  BarChart,
  Bar,
} from "recharts";
import { supabase } from "@/integrations/supabase/client";
import { adminCheck } from "@/lib/admin.functions";
import { AccessCheckFailed } from "@/components/staff/AccessCheckFailed";
import {
  answerForAccount,
  FIRST_CHECK_RETRIES,
  firstCheckRetryDelay,
  retryFirstCheckOnly,
} from "@/lib/access-check-answer";
import { parseBrowser, type DenialReason } from "@/lib/location-denial-telemetry";
import {
  LOCATION_ANALYTICS_DEFAULT_DAYS,
  LOCATION_ANALYTICS_TIMEFRAMES,
  locationAnalyticsDays,
} from "@/lib/location-analytics";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { ErrorState } from "@/components/ui/error-state";
import { toast } from "sonner";

export const Route = createFileRoute("/admin/location-analytics")({
  head: () =>
    pageHead({
      path: "/admin/location-analytics",
      title: "Location analytics — BallaCity admin",
      description: "Internal analytics for location permission denials.",
      noindex: true,
    }),
  ssr: false,
  component: LocationAnalyticsPage,
});

type Row = {
  id: string;
  created_at: string;
  reason: string;
  user_id: string | null;
  user_agent: string | null;
  permission_state: string | null;
  sport: string | null;
};

const REASONS: DenialReason[] = [
  "permission_blocked",
  "permission_dismissed",
  "permission_denied",
  "position_unavailable",
  "timeout",
  "unsupported",
  "unknown",
];

const REASON_COLORS: Record<string, string> = {
  permission_blocked: "hsl(0 72% 51%)",
  permission_dismissed: "hsl(25 95% 53%)",
  permission_denied: "hsl(45 93% 47%)",
  position_unavailable: "hsl(200 80% 50%)",
  timeout: "hsl(280 60% 55%)",
  unsupported: "hsl(160 60% 40%)",
  unknown: "hsl(0 0% 50%)",
};

function LocationAnalyticsPage() {
  const navigate = useNavigate();
  const check = useServerFn(adminCheck);
  const [authReady, setAuthReady] = useState(false);
  // Whose access is checked. The check is keyed by it, so one account's cached answer (shown while a re-check runs)
  // is never used for another account signed in later in this tab.
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const hasSession = sessionUserId !== null;

  const [days, setDays] = useState<string>(String(LOCATION_ANALYTICS_DEFAULT_DAYS));
  const [sport, setSport] = useState<string>("all");
  const [browser, setBrowser] = useState<string>("all");
  const [sessionType, setSessionType] = useState<string>("all");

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
    isError: checkFailed,
    isFetching: checkRunning,
    refetch: recheck,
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
  }, [authReady, hasSession, checking, adminData, navigate]);

  const sinceISO = useMemo(() => {
    // Read no further back than the chart goes, which is no further than the purge keeps rows.
    return new Date(Date.now() - locationAnalyticsDays(days) * 86400000).toISOString();
  }, [days]);

  const {
    data: events,
    isError: eventsFailed,
    refetch,
  } = useQuery({
    queryKey: ["denial-events", sinceISO],
    enabled: !!adminData?.isAdmin,
    queryFn: async (): Promise<Row[]> => {
      const { data, error } = await supabase
        .from("location_denial_events")
        .select("id,created_at,reason,user_id,user_agent,permission_state,sport")
        .gte("created_at", sinceISO)
        .order("created_at", { ascending: false })
        .limit(5000);
      if (error) throw error;
      return (data ?? []) as Row[];
    },
  });

  const enriched = useMemo(() => {
    return (events ?? []).map((e) => ({
      ...e,
      browser: parseBrowser(e.user_agent),
      sessionType: e.user_id ? "signed_in" : "anonymous",
      sportLabel: e.sport ?? "—",
    }));
  }, [events]);

  const sportOptions = useMemo(() => {
    const set = new Set<string>();
    enriched.forEach((e) => set.add(e.sportLabel));
    return Array.from(set).sort();
  }, [enriched]);

  const browserOptions = useMemo(() => {
    const set = new Set<string>();
    enriched.forEach((e) => set.add(e.browser));
    return Array.from(set).sort();
  }, [enriched]);

  const filtered = useMemo(() => {
    return enriched.filter((e) => {
      if (sport !== "all" && e.sportLabel !== sport) return false;
      if (browser !== "all" && e.browser !== browser) return false;
      if (sessionType !== "all" && e.sessionType !== sessionType) return false;
      return true;
    });
  }, [enriched, sport, browser, sessionType]);

  const trendData = useMemo(() => {
    const byDay: Record<string, Record<string, number>> = {};
    filtered.forEach((e) => {
      const day = e.created_at.slice(0, 10);
      if (!byDay[day]) byDay[day] = {};
      byDay[day][e.reason] = (byDay[day][e.reason] ?? 0) + 1;
    });
    const numDays = locationAnalyticsDays(days);
    const series: Array<Record<string, number | string>> = [];
    for (let i = numDays - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const row: Record<string, number | string> = { date: d.slice(5) };
      for (const r of REASONS) row[r] = byDay[d]?.[r] ?? 0;
      series.push(row);
    }
    return series;
  }, [filtered, days]);

  const totalsByReason = useMemo(() => {
    const counts: Record<string, number> = {};
    filtered.forEach((e) => {
      counts[e.reason] = (counts[e.reason] ?? 0) + 1;
    });
    return REASONS.map((r) => ({ reason: r, count: counts[r] ?? 0 })).filter((x) => x.count > 0);
  }, [filtered]);

  const totalsByBrowser = useMemo(() => {
    const counts: Record<string, number> = {};
    filtered.forEach((e) => {
      counts[e.browser] = (counts[e.browser] ?? 0) + 1;
    });
    return Object.entries(counts)
      .map(([browser, count]) => ({ browser, count }))
      .sort((a, b) => b.count - a.count);
  }, [filtered]);

  // No answer yet, including while offline (the check is paused then, and isLoading would be false).
  if (!authReady || checking) {
    return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  }
  // The check failed: not a "no", so no toast and no trip home, and not "Loading…" forever. A failed re-check (on
  // refocus, say) replaces the page as well, rather than keep an answer that could not be confirmed.
  if (checkFailed)
    return (
      <AccessCheckFailed
        onRetry={() => void recheck({ cancelRefetch: false })}
        busy={checkRunning}
      />
    );
  // A "no", on its way home.
  if (!adminData?.isAdmin) {
    return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  }

  return (
    <div className="page-shell space-y-4 py-4 md:py-6">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h1 className="page-title">Location denial analytics</h1>
          <p className="page-subtitle">
            Trends in geolocation permission failures across users, browsers and sports.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to="/admin">← Admin</Link>
          </Button>
          <Button size="sm" variant="outline" onClick={() => refetch()}>
            Refresh
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Filters</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <label className="text-xs text-muted-foreground">Timeframe</label>
            <Select value={days} onValueChange={setDays}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LOCATION_ANALYTICS_TIMEFRAMES.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    Last {n} days
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="text-xs text-muted-foreground">Sport</label>
            <Select value={sport} onValueChange={setSport}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All sports</SelectItem>
                {sportOptions.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="text-xs text-muted-foreground">Browser</label>
            <Select value={browser} onValueChange={setBrowser}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All browsers</SelectItem>
                {browserOptions.map((b) => (
                  <SelectItem key={b} value={b}>
                    {b}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="text-xs text-muted-foreground">Session type</label>
            <Select value={sessionType} onValueChange={setSessionType}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All sessions</SelectItem>
                <SelectItem value="signed_in">Signed-in</SelectItem>
                <SelectItem value="anonymous">Anonymous</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* No counts or charts without an answer (offline included). A failed later refresh keeps the events. */}
      {!events ? (
        eventsFailed ? (
          <ErrorState
            className="rounded-lg px-4 py-5"
            title="Couldn't load the denial events."
            description="It's usually temporary — try again in a moment."
            onRetry={() => void refetch()}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Loading…</p>
        )
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatCard label="Total denials" value={filtered.length} />
            <StatCard
              label="Unique users"
              value={new Set(filtered.filter((e) => e.user_id).map((e) => e.user_id)).size}
            />
            <StatCard label="Anonymous events" value={filtered.filter((e) => !e.user_id).length} />
            <StatCard label="Top reason" value={totalsByReason[0]?.reason ?? "—"} small />
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Denials over time by reason</CardTitle>
            </CardHeader>
            <CardContent>
              {trendData.length === 0 ? (
                <div className="h-72 grid place-items-center text-sm text-muted-foreground">
                  No events in range.
                </div>
              ) : (
                <div className="h-72">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={trendData} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                      <XAxis dataKey="date" fontSize={11} />
                      <YAxis fontSize={11} allowDecimals={false} />
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      {REASONS.map((r) => (
                        <Line
                          key={r}
                          type="monotone"
                          dataKey={r}
                          stroke={REASON_COLORS[r]}
                          strokeWidth={2}
                          dot={false}
                        />
                      ))}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          <div className="grid md:grid-cols-2 gap-4">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Totals by reason</CardTitle>
              </CardHeader>
              <CardContent>
                {totalsByReason.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No events.</p>
                ) : (
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={totalsByReason}
                        margin={{ top: 8, right: 8, bottom: 0, left: -16 }}
                      >
                        <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                        <XAxis
                          dataKey="reason"
                          fontSize={10}
                          interval={0}
                          angle={-20}
                          textAnchor="end"
                          height={60}
                        />
                        <YAxis fontSize={11} allowDecimals={false} />
                        <Tooltip />
                        <Bar dataKey="count" fill="hsl(var(--primary))" />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Totals by browser</CardTitle>
              </CardHeader>
              <CardContent>
                {totalsByBrowser.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No events.</p>
                ) : (
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={totalsByBrowser}
                        margin={{ top: 8, right: 8, bottom: 0, left: -16 }}
                      >
                        <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                        <XAxis dataKey="browser" fontSize={11} />
                        <YAxis fontSize={11} allowDecimals={false} />
                        <Tooltip />
                        <Bar dataKey="count" fill="hsl(var(--primary))" />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Recent events</CardTitle>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-3">When</th>
                    <th className="py-2 pr-3">Reason</th>
                    <th className="py-2 pr-3">Sport</th>
                    <th className="py-2 pr-3">Browser</th>
                    <th className="py-2 pr-3">Session</th>
                    <th className="py-2 pr-3">Permission</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.slice(0, 50).map((e) => (
                    <tr key={e.id} className="border-t border-border/50">
                      <td className="py-1.5 pr-3 whitespace-nowrap">
                        {new Date(e.created_at).toLocaleString()}
                      </td>
                      <td className="py-1.5 pr-3">
                        <Badge variant="secondary" className="text-[10px]">
                          {e.reason}
                        </Badge>
                      </td>
                      <td className="py-1.5 pr-3">{e.sportLabel}</td>
                      <td className="py-1.5 pr-3">{e.browser}</td>
                      <td className="py-1.5 pr-3">{e.sessionType}</td>
                      <td className="py-1.5 pr-3">{e.permission_state ?? "—"}</td>
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-4 text-center text-muted-foreground">
                        No events.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function StatCard({
  label,
  value,
  small,
}: {
  label: string;
  value: string | number;
  small?: boolean;
}) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className={small ? "text-base font-semibold mt-1" : "text-2xl font-semibold mt-1"}>
          {value}
        </div>
      </CardContent>
    </Card>
  );
}
