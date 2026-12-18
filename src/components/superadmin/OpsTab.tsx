import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  superadminListSettings,
  superadminSetSetting,
  superadminBroadcast,
  superadminListQueues,
} from "@/lib/superadmin.functions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState } from "@/components/ui/error-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ConfirmAction } from "./ConfirmAction";
import { LandingListingsPanel } from "./LandingListingsPanel";
import { HomeAvailabilityPanel } from "./HomeAvailabilityPanel";
import { MaintenancePanel } from "./MaintenancePanel";
import { sendTestPushToSelf } from "@/lib/push.functions";
import { PushOptInButton } from "./PushOptInButton";
import { errorCode, errorText, userErrorMessage } from "@/lib/user-error";
import { notEnforcedNote } from "@/lib/not-enforced-settings";
import { broadcastFailedPartwayText } from "@/lib/announcement-broadcast";
import { IMAGE_DIRECT_UPLOADS_KEY } from "@/lib/image-staging";

/** Staff screen: the readable sentence, with the error code (when there is one) for support. */
function staffErrorMessage(e: unknown, fallback: string): string {
  const code = errorCode(e);
  return `${userErrorMessage(e, fallback)}${code ? ` (${code})` : ""}`;
}

/**
 * Settings that have a dedicated editor elsewhere.
 *
 * They are hidden from the raw JSON editor below because two editors over one
 * row means the stale one wins: this list renders as a pointer instead. Every
 * other key keeps the raw editor, which is the escape hatch when a structured
 * UI cannot express something.
 */
const STRUCTURED_KEY_TABS: Record<string, string> = {
  monetization: "Monetization",
  landing_listings: "Ops & config",
  ai_features: "AI controls",
  ai_limits: "AI controls",
  ai_provider: "AI controls",
  // The under-18 funnel switch: changed only from the Funnel card, which records who and why (WP 5.2).
  funnel_minor_counts: "Overview",
};
const STRUCTURED_KEYS = new Set(Object.keys(STRUCTURED_KEY_TABS));

// Keys whose editor is a card on this tab, so no pointer is needed.
const EDITED_ON_THIS_TAB = new Set(["landing_listings"]);

// Release steps, not settings: no editor here, and the server refuses them (G3b/F06 direct-upload switch).
const RELEASE_STEP_KEYS = new Set([IMAGE_DIRECT_UPLOADS_KEY]);

const STRUCTURED_KEYS_PRESENT = (rows: { key: string }[]) =>
  rows.map((r) => r.key).filter((k) => STRUCTURED_KEYS.has(k) && !EDITED_ON_THIS_TAB.has(k));

export function OpsTab() {
  const qc = useQueryClient();
  const loadSettings = useServerFn(superadminListSettings);
  const setSetting = useServerFn(superadminSetSetting);
  const broadcast = useServerFn(superadminBroadcast);
  const loadQueues = useServerFn(superadminListQueues);

  const settings = useQuery({
    queryKey: ["superadmin-settings"],
    queryFn: () => loadSettings({}),
  });
  const queues = useQuery({ queryKey: ["superadmin-queues"], queryFn: () => loadQueues({}) });

  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newPublic, setNewPublic] = useState(false);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [link, setLink] = useState("");
  const [audience, setAudience] = useState<"all" | "player" | "team" | "trainer" | "gym">("all");
  const [confirmBroadcast, setConfirmBroadcast] = useState(false);
  // The server's words after a send that failed partway, kept in the dialog; each one asks for SEND to be typed again.
  const [sentPartway, setSentPartway] = useState<string | null>(null);
  const [sentPartwayCount, setSentPartwayCount] = useState(0);

  const save = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      toast.success("Saved");
      qc.invalidateQueries({ queryKey: ["superadmin-settings"] });
      qc.invalidateQueries({ queryKey: ["superadmin-audit"] });
    },
    onError: (e: unknown) => toast.error(staffErrorMessage(e, "Couldn't save that change.")),
  });

  const send = useMutation({
    mutationFn: (reason: string) =>
      broadcast({
        data: {
          title: title.trim(),
          body: body.trim() || undefined,
          link: link.trim() || undefined,
          audience,
          reason,
        },
      }),
    onSuccess: (r: any) => {
      toast.success(`Announcement sent to ${r.sent} accounts`);
      setConfirmBroadcast(false);
      setSentPartway(null);
      setTitle("");
      setBody("");
      setLink("");
      qc.invalidateQueries({ queryKey: ["superadmin-audit"] });
    },
    onError: (e: unknown) => {
      // Sent partway: the server's words say how many got it (a resend reaches them again), and it audited that.
      const partway = broadcastFailedPartwayText(errorText(e));
      if (partway) {
        qc.invalidateQueries({ queryKey: ["superadmin-audit"] });
        // One more click would resend to everyone, those already sent to included: SEND must be typed again.
        setSentPartway(partway);
        setSentPartwayCount((n) => n + 1);
      }
      toast.error(partway ?? staffErrorMessage(e, "Couldn't send the announcement."));
    },
  });

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <MaintenancePanel />
      <LandingListingsPanel />
      <HomeAvailabilityPanel />

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Feature flags & settings</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* The rows, the pointers and "Add setting" need the list. Add is an upsert on the key, so typed blind it
              could overwrite a setting the list would have shown. */}
          {!settings.data ? (
            settings.isError ? (
              <ErrorState
                className="rounded-lg px-4 py-5"
                title="Couldn't load the settings."
                description="It's usually temporary — try again in a moment."
                onRetry={() => void settings.refetch()}
              />
            ) : (
              <div className="text-sm text-muted-foreground">Loading…</div>
            )
          ) : (
            <>
              {(settings.data.settings ?? [])
                .filter(
                  (s: { key: string }) =>
                    !STRUCTURED_KEYS.has(s.key) && !RELEASE_STEP_KEYS.has(s.key),
                )
                .map((s: any) => (
                  <SettingRow
                    // Keyed on the value as well as the key so the row re-seeds
                    // its draft after a refetch. Without this, editing the same
                    // row in a structured panel leaves a stale JSON draft here
                    // that silently overwrites those changes on Save.
                    key={`${s.key}:${JSON.stringify(s.value)}`}
                    setting={s}
                    pending={save.isPending}
                    onSave={(value, isPublic) =>
                      save.mutate(() => setSetting({ data: { key: s.key, value, isPublic } }))
                    }
                  />
                ))}

              {(settings.data.settings ?? []).some((s: { key: string }) =>
                RELEASE_STEP_KEYS.has(s.key),
              ) ? (
                <div className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                  <span className="font-mono">{IMAGE_DIRECT_UPLOADS_KEY}</span> (direct image
                  uploads) is a release step, not a setting: closing it is a cutover with its own
                  approval once the app that stages uploads is published, and re-opening it needs a
                  reviewed migration. See the G3b design doc (docs/privacy/g3b-image-staging.md).
                </div>
              ) : null}

              {STRUCTURED_KEYS_PRESENT(settings.data.settings ?? []).map((key) => (
                <div
                  key={key}
                  className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground"
                >
                  <span className="font-mono">{key}</span> is edited on the{" "}
                  <span className="font-medium">{STRUCTURED_KEY_TABS[key]}</span> tab, which
                  understands its shape. Editing it as raw JSON here would be easy to get wrong.
                </div>
              ))}

              <div className="rounded-lg border p-3 space-y-2">
                <div className="text-xs font-medium">Add setting</div>
                <Input
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  placeholder="key_name"
                />
                <Input
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  placeholder='value (JSON, e.g. true or "text")'
                />
                <Input
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="description"
                />
                <label className="flex items-center gap-2 text-xs">
                  <Switch checked={newPublic} onCheckedChange={setNewPublic} />
                  Readable by the app (public)
                </label>
                <Button
                  size="sm"
                  disabled={!newKey.trim() || save.isPending}
                  onClick={() =>
                    save.mutate(() =>
                      setSetting({
                        data: {
                          key: newKey.trim(),
                          value: parseValue(newValue),
                          description: newDesc.trim() || undefined,
                          isPublic: newPublic,
                        },
                      }).then(() => {
                        setNewKey("");
                        setNewValue("");
                        setNewDesc("");
                        setNewPublic(false);
                      }),
                    )
                  }
                >
                  Add
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Broadcast announcement</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" />
          <Textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Message (optional)"
            rows={3}
          />
          <Input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="Link (optional, e.g. /games)"
          />
          <Select value={audience} onValueChange={(v) => setAudience(v as typeof audience)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Everyone</SelectItem>
              <SelectItem value="player">Players</SelectItem>
              <SelectItem value="team">Teams</SelectItem>
              <SelectItem value="trainer">Trainers</SelectItem>
              <SelectItem value="gym">Gyms</SelectItem>
            </SelectContent>
          </Select>
          <Button disabled={title.trim().length < 3} onClick={() => setConfirmBroadcast(true)}>
            Send announcement
          </Button>
        </CardContent>
      </Card>

      <PushTester />

      <Card className="lg:col-span-2">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Live queues</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-xs">
          {!queues.data ? (
            queues.isError ? (
              <ErrorState
                className="rounded-lg px-4 py-5 sm:col-span-2 lg:col-span-3"
                title="Couldn't load the live queues."
                description="It's usually temporary — try again in a moment."
                onRetry={() => void queues.refetch()}
              />
            ) : (
              <div className="text-muted-foreground sm:col-span-2 lg:col-span-3">Loading…</div>
            )
          ) : (
            <>
              <Queue
                title="Join requests"
                rows={queues.data.joins ?? []}
                render={(r: any) => `${r.game_id} · ${r.status}`}
              />
              <Queue
                title="Position waitlist"
                rows={queues.data.waitlist ?? []}
                render={(r: any) => `${r.game_id} · ${r.position} · ${r.status}`}
              />
              <Queue
                title="Org member requests"
                rows={queues.data.orgRequests ?? []}
                render={(r: any) => `${r.status}`}
              />
            </>
          )}
        </CardContent>
      </Card>

      <ConfirmAction
        open={confirmBroadcast}
        onOpenChange={(open) => {
          setConfirmBroadcast(open);
          if (!open) setSentPartway(null);
        }}
        title="Send announcement"
        description={`This creates a notification for every ${audience === "all" ? "active account" : `${audience} account`}.`}
        confirmWord="SEND"
        pending={send.isPending}
        onConfirm={(reason) => send.mutate(reason)}
        notice={sentPartway}
        confirmWordResetKey={sentPartwayCount}
      />
    </div>
  );
}

function parseValue(raw: string): unknown {
  const t = raw.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export function SettingRow({
  setting,
  pending,
  onSave,
}: {
  setting: any;
  pending?: boolean;
  onSave: (value: unknown, isPublic: boolean) => void;
}) {
  const isBool = typeof setting.value === "boolean";
  const [text, setText] = useState(isBool ? "" : JSON.stringify(setting.value));
  const [isPublic, setIsPublic] = useState(!!setting.is_public);
  const notEnforced = notEnforcedNote(setting.key);

  return (
    <div className="rounded-lg border p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-mono font-medium truncate">{setting.key}</div>
          {setting.description ? (
            <div className="text-[11px] text-muted-foreground">{setting.description}</div>
          ) : null}
          {notEnforced ? (
            <div className="text-[11px] font-medium text-destructive">{notEnforced}</div>
          ) : null}
        </div>
        <div className="flex shrink-0 gap-1">
          {notEnforced ? <Badge variant="outline">not enforced</Badge> : null}
          {setting.is_public ? <Badge variant="secondary">public</Badge> : null}
        </div>
      </div>
      {isBool ? (
        <label className="flex items-center gap-2 text-xs">
          <Switch
            checked={setting.value === true}
            disabled={pending}
            onCheckedChange={(v) => onSave(v, isPublic)}
          />
          {setting.value === true ? "Enabled" : "Disabled"}
        </label>
      ) : (
        <div className="flex gap-2">
          <Input value={text} onChange={(e) => setText(e.target.value)} />
          <Button size="sm" disabled={pending} onClick={() => onSave(parseValue(text), isPublic)}>
            Save
          </Button>
        </div>
      )}
      <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <Switch
          checked={isPublic}
          disabled={pending}
          onCheckedChange={(v) => {
            setIsPublic(v);
            onSave(setting.value, v);
          }}
        />
        Readable by the app
      </label>
    </div>
  );
}

function Queue({
  title,
  rows,
  render,
}: {
  title: string;
  rows: any[];
  render: (row: any) => string;
}) {
  return (
    <div className="space-y-1">
      <div className="micro-label text-muted-foreground">{title}</div>
      {rows.length === 0 ? (
        <div className="text-muted-foreground">Empty</div>
      ) : (
        rows.slice(0, 12).map((r: any) => (
          <div key={r.id} className="truncate">
            {render(r)}
          </div>
        ))
      )}
    </div>
  );
}

function PushTester() {
  const sendTest = useServerFn(sendTestPushToSelf);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [result, setResult] = useState<any>(null);

  const run = useMutation({
    mutationFn: () =>
      sendTest({ data: { title: title.trim() || null, body: body.trim() || null } }),
    onSuccess: (r: any) => {
      setResult(r);
      if (r.reason === "not_configured") toast.error("Push provider key isn't configured");
      else if (r.ok) toast.success(`Push delivered to ${r.recipients} device(s)`);
      // linked null: the lookup failed, which says nothing either way.
      else if (r.linked === false) toast.error("Your account isn't linked to push yet");
      // The provider's own answer stays in the diagnostic panel below, not in the toast.
      else
        toast.error(r.error ? "Push send failed. See the details below." : "No subscribed devices");
    },
    onError: (e: unknown) => toast.error(staffErrorMessage(e, "Couldn't send the test push.")),
  });

  const Row = ({ label, ok, value }: { label: string; ok: boolean; value: string }) => (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <Badge variant={ok ? "default" : "destructive"}>{value}</Badge>
    </div>
  );

  return (
    <Card className="lg:col-span-2">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Push delivery test (your account)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Sends a sample push to your own devices and verifies your account is linked to the push
          provider with an active subscription.
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <Input
            placeholder="Title (optional)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <Input
            placeholder="Message (optional)"
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
        <Button size="sm" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Sending…" : "Send test push"}
        </Button>

        {result && (
          <div className="space-y-1.5 rounded-lg border border-border p-3">
            <Row
              label="Account linked to push provider"
              ok={!!result.linked}
              value={
                result.linked === null ? "Couldn't check" : result.linked ? "Linked" : "Not linked"
              }
            />
            <Row
              label="Subscribed devices"
              ok={(result.enabledSubscriptions ?? 0) > 0}
              value={
                result.linked === null ? "Couldn't check" : String(result.enabledSubscriptions ?? 0)
              }
            />
            <Row
              label="Devices reached"
              ok={(result.recipients ?? 0) > 0}
              value={String(result.recipients ?? 0)}
            />
            <Row
              label="Delivery log"
              ok={result.delivery?.status === "sent"}
              value={result.delivery?.status ?? "not recorded"}
            />
            {result.error && <p className="text-xs text-destructive">Error: {result.error}</p>}
            {result.reason === "not_configured" && (
              <p className="text-xs text-destructive">Push provider key is not configured.</p>
            )}
            {result.linked === false && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  Turn on push for this device here, or in Notifications under “Turn on push
                  notifications”, then retest.
                </p>
                <PushOptInButton />
              </div>
            )}
            {result.subscriptions?.length > 0 && (
              <ul className="pt-1 text-[11px] text-muted-foreground">
                {result.subscriptions.map((s: any) => (
                  <li key={s.id}>
                    {s.type ?? "push"} · {s.device ?? "unknown device"} ·{" "}
                    {s.enabled ? "enabled" : "disabled"}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
