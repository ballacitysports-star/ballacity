import { withRequireAuth } from "@/components/RequireAuth";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { pageHead } from "@/lib/seo";
import { ensureOrgForEditing } from "@/lib/org-store";
import type { Org } from "@/lib/sample-data";
import { EditOrgScreen } from "@/components/EditOrgScreen";
import { userErrorMessage } from "@/lib/user-error";

export const Route = createFileRoute("/teams/$teamId/edit")({
  head: () =>
    pageHead({
      title: "Edit team — BallaCity",
      description: "Update your team's details, roster, venues, and availability.",
      noindex: true,
    }),
  ssr: false,
  component: withRequireAuth(EditOrg),
  pendingComponent: () => (
    <div className="page-shell-narrow pt-24 text-center text-muted-foreground">Loading editor…</div>
  ),
  errorComponent: ({ error }) => (
    <div className="page-shell-narrow pt-24 text-center">
      <p className="text-muted-foreground">
        {userErrorMessage(error, "Couldn't open the editor. Please try again.")}
      </p>
      <Link
        to="/teams"
        className="mt-4 inline-block rounded-full bg-lime px-4 py-2 text-sm font-bold text-primary-foreground"
      >
        Back to Teams
      </Link>
    </div>
  ),
  notFoundComponent: () => (
    <div className="page-shell-narrow pt-24 text-center">
      <p className="text-muted-foreground">Gym not found.</p>
      <Link
        to="/teams"
        className="mt-4 inline-block rounded-full bg-lime px-4 py-2 text-sm font-bold text-primary-foreground"
      >
        Back to Teams
      </Link>
    </div>
  ),
  loader: async ({ params }) => {
    const org = await ensureOrgForEditing(params.teamId);
    if (!org) throw notFound();
    return org;
  },
  // Keep no copy for the next visit. The form starts from this data, so an old copy would bring back details that were
  // replaced since, and the next save would store them again.
  gcTime: 0,
  // Don't load it again while the form is open. Without a signal that fails, and the error would replace the form with
  // everything typed in it.
  shouldReload: false,
  // Fetch the messages together with the form, so they are here when the page can't be read for lack of a signal. When
  // the router can't fetch one, it loads the whole app again, and the browser shows its own error instead.
  codeSplitGroupings: [["component", "errorComponent", "notFoundComponent"]],
});

function EditOrg() {
  const org = Route.useLoaderData() as Org;
  return <EditOrgScreen org={org} />;
}
