import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { superadminAttention } from "@/lib/superadmin-attention.functions";

type Item =
  | { key: string; label: string; tab: string }
  | { key: string; label: string; to: "/admin/moderation" };

const ITEMS = [
  // The moderation queue opens on its "New" filter, which is what this chip counts.
  // The Content tab's Reports list has no status filter, so the chip does not go there.
  { key: "newReports", label: "New reports", to: "/admin/moderation" },
  { key: "birthdayCorrections", label: "Birthday corrections", tab: "youth" },
  { key: "guardianRequests", label: "Guardian requests", tab: "youth" },
  { key: "ageReviews", label: "Age reviews", tab: "youth" },
  { key: "pendingClaims", label: "Pending claims", tab: "listings" },
  { key: "legalDrafts", label: "Legal drafts", tab: "legal" },
  { key: "stuckReels", label: "Reels needing help", tab: "reels" },
] as const satisfies readonly Item[];

/** Counts for every unified queue; each chip jumps to the tab or page that handles it. */
export function AttentionStrip({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const load = useServerFn(superadminAttention);
  const { data, isError, errorUpdateCount, refetch } = useQuery({
    queryKey: ["superadmin-attention"],
    queryFn: () => load(),
    refetchInterval: 60_000,
  });
  // Nothing while the first read loads. A failed read says so: an empty strip would hide the queues that need someone.
  // The alert stays while a later read runs (the 60 s refresh, a refocus, Try again): with no data that read puts the
  // query back to pending, and without errorUpdateCount the strip would go empty for those seconds every minute.
  // Counts already on screen stay when a later refresh fails.
  if (!data)
    return isError || errorUpdateCount > 0 ? (
      <ErrorState
        className="rounded-lg px-4 py-5"
        title="Couldn't load the queue counts."
        description="It's usually temporary — try again in a moment."
        onRetry={() => void refetch()}
      />
    ) : null;

  return (
    <div className="flex flex-wrap gap-2">
      {ITEMS.map((i) => {
        const n = data[i.key];
        const variant = n > 0 ? "default" : "outline";
        const text = `${i.label}: ${n}`;
        if ("to" in i)
          return (
            <Button key={i.key} size="sm" variant={variant} asChild>
              <Link to={i.to}>{text}</Link>
            </Button>
          );
        return (
          <Button key={i.key} size="sm" variant={variant} onClick={() => onNavigate(i.tab)}>
            {text}
          </Button>
        );
      })}
    </div>
  );
}
