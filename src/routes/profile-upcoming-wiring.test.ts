import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * How Me (src/routes/_tabs.profile.tsx) feeds its "Upcoming" list, where Home's "My games" lands. The list and its
 * builder have their own tests; these pin the page's side, which is too large to render here: that a read which
 * failed reaches the list as a failure, that "Try again" reads everything again, and that the landing holds the
 * list in place and then takes the hash away without moving the page.
 */
const profile = readFileSync("src/routes/_tabs.profile.tsx", "utf8");

describe("Me's Upcoming list wiring", () => {
  it("reads the member's own requests apart from the requests to their games", () => {
    // The reads, their order, what counts as still out and what happens when another member signs in are the
    // hook's, and are tested there (src/hooks/use-my-join-requests.test.tsx).
    expect(profile).toMatch(
      /const \{\s*myRequests,\s*setMyRequests,\s*hostRequests,\s*setHostRequests,\s*requestsLoading,\s*myRequestsLoading,\s*myRequestsFailed,\s*hostRequestsLoading,\s*hostRequestsFailed,\s*refresh: refreshRequests,\s*claimWrite: claimRequestsWrite,\s*\} = useMyJoinRequests\(profileUser\?\.id\);/,
    );
    // The page reads them nowhere else.
    expect(profile).not.toContain("listMyJoinRequests(");
    expect(profile).not.toContain("listHostJoinRequests(");
  });

  it("never hides request rows the page holds behind a read that is still out", () => {
    // The Requests tab: placeholders only while what the filter in use rests on is still to come and it has nothing
    // to show. "Try again" on the Upcoming list reads the requests again; a read of it that stalls must not take away
    // rows the tab was showing, nor the filters.
    expect(profile).toMatch(
      /const requestsWaiting =\s*shownRequestsLoad === "loading" && pendingWithGame\.length \+ reviewedWithGame\.length === 0;/,
    );
    expect(profile).toContain(
      "const requestFiltersShown = !requestsLoading || allRequests.length > 0;",
    );
    expect(profile).toMatch(
      /\{requestsWaiting \? \(\s*<div className="space-y-3">\s*<RequestGameCardSkeleton \/>/,
    );
    expect(profile).toContain("{requestFiltersShown && (");
    // Nothing on the page is gated by the bare flag any more.
    expect(profile).not.toMatch(/\{!?requestsLoading\b/);
    expect(profile).not.toContain("!requestsLoading &&");
  });

  it("guards a row's action on the Requests tab against a read that is still out", () => {
    // The rows stay in reach while a read is out, so that read's older answer could undo an approval, a decline,
    // a cancel or a withdrawal on screen. The tap claims its place ahead of the reads that are out and the requests
    // are read again once the action has settled (src/lib/request-row-action.test.ts; the hook's tests show both
    // with real reads). Then the member is told how it went.
    expect(profile).toMatch(
      /const setRows = list === "mine" \? setMyRequests : setHostRequests;\s*const claim = \(\) => claimRequestsWrite\(list\);\s*const reread = \(\) => void refreshRequests\(\{ silent: true \}\);\s*try \{\s*await actOnRow\(\{ row, to, setRows, claim, act, reread \}\);\s*toast\(done\);\s*\} catch \(e\) \{\s*toast\.error\(userErrorMessage\(e, failed\)\);\s*\}/,
    );
    // Each button runs its own action on its own list and says its own words, and none restores a whole list it
    // read before the tap.
    const calls = [
      ...profile.matchAll(
        /(onCancel|onApprove|onDecline|onWithdraw)=\{[^}]*?requestAction\(\s*"(mine|hosted)",\s*r,\s*([^\n]+),\s*\(\) => ([^\n]+),\s*"([^"\n]+)",\s*"([^"\n]+)",\s*\)/g,
      ),
    ];
    expect(calls.map((c) => c.slice(1, 7))).toEqual([
      [
        "onCancel",
        "mine",
        "null",
        "cancelMyJoinRequest(r.game_id)",
        "Request canceled.",
        "Couldn't cancel your request. Please try again.",
      ],
      [
        "onApprove",
        "hosted",
        '{ ...r, status: "approved" }',
        'reviewJoinRequest(r.id, "approved")',
        "Player approved.",
        "Couldn't approve this player. Please try again.",
      ],
      [
        "onDecline",
        "hosted",
        '{ ...r, status: "rejected" }',
        'reviewJoinRequest(r.id, "rejected")',
        "Player declined.",
        "Couldn't decline this player. Please try again.",
      ],
      [
        "onWithdraw",
        "mine",
        "null",
        "withdrawFromGame(r.game_id, g.title)",
        "You withdrew from the game.",
        "Couldn't withdraw from this game. Please try again.",
      ],
    ]);
    expect(profile.match(/requestAction\(/g)).toHaveLength(4);
    expect(profile).not.toMatch(/set(My|Host)Requests\(prev\)/);
  });

  it("tells the list when its requests, its waitlist or its hidden games could not be read", () => {
    // Offline, the first read of the hidden games is never sent: it waits for a connection (isPaused) with no
    // answer yet (isPending). That is a read that has not answered, not "no hidden games".
    expect(profile).toMatch(
      /failed=\{\s*myRequestsFailed \|\|\s*myWaitlist\.failed \|\|\s*\(hiddenMine\.isError && !hiddenMine\.isFetching\) \|\|\s*\(hiddenMine\.isPending && hiddenMine\.isPaused\)\s*\}/,
    );
    // The member's own requests, not the Requests tab's flag: that one also waits for the requests to their games,
    // which the list does not show.
    expect(profile).toMatch(
      /loading=\{\s*myRequestsLoading \|\|\s*myWaitlist\.loading \|\|\s*hiddenMine\.isLoading \|\|\s*\(hiddenMine\.isError && hiddenMine\.isFetching\)\s*\}/,
    );
  });

  it("reads all three again on Try again", () => {
    // The hidden games go through resendMyHiddenGames: the query's own refetch sends nothing while a first read is
    // still out (my-hidden-games-query.test.ts).
    expect(profile).toMatch(
      /onRetry=\{\(\) => \{\s*void refreshRequests\(\);\s*myWaitlist\.reload\(\);\s*(?:\/\/[^\n]*\s*)?void resendMyHiddenGames\(queryClient, profileUser\?\.id\);\s*\}\}/,
    );
    expect(profile).not.toContain("hiddenMine.refetch()");
    // The same read, under the same key, as Home's lists.
    expect(profile).toMatch(
      /const hiddenMine = useQuery\(\{\s*\.\.\.myHiddenGamesQuery\(profileUser\?\.id\),\s*enabled: !!profileUser,\s*\}\);/,
    );
  });

  it("builds the list from every game the page knows, the hidden ones included", () => {
    expect(profile).toMatch(
      /buildMyUpcoming\(\{\s*pool: \[\.\.\.hosted, \.\.\.\(hiddenMine\.data \?\? \[\]\), \.\.\.GAMES\],\s*joinedIds: joinedGameIds,\s*userId: profileUser\?\.id,\s*requests: listedMine,\s*waitlist: myWaitlist\.entries,\s*\}\)/,
    );
  });

  it("gives My waitlist only the rows the list does not show", () => {
    expect(profile).toContain("entries={waitlistOutsideUpcoming(myWaitlist.entries, upcoming)}");
  });

  it("holds the list in place on arrival, then removes the hash without moving the page", () => {
    expect(profile).toMatch(
      /<HashScrollTarget\s*id=\{MY_GAMES_HASH\}[\s\S]*?settleMs=\{1500\}\s*onArrived=\{\(\) => void profileNav\(\{ search: true, replace: true, resetScroll: false \}\)\}/,
    );
  });

  it("shows the notice about the player profile only where another profile is active", () => {
    expect(profile).toContain("<MyGamesProfileNotice activeName={active.name} />");
  });
});
