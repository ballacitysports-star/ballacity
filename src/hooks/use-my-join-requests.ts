import { useEffect, useRef, useState } from "react";
import { listHostJoinRequests, listMyJoinRequests, type JoinRequest } from "@/lib/payments";
import {
  claimNewestRead,
  failedReadOutstanding,
  newReadOrder,
  noteFailedRead,
} from "@/lib/read-order";

/**
 * The join requests Me shows: the member's own, and the requests to the games they host.
 *
 * Reads are numbered as they are sent. The read on mount, the one on SUBSCRIBED and those after each change can be
 * out at once and answer in any order: an answer from a read sent earlier must not replace a later one's
 * (src/lib/read-order.ts). The member's own requests and the requests to their games each keep their own order, and
 * each is taken as it answers: one read failing or stalling says nothing about the other's rows, and a read that
 * failed never stops an earlier one still out from bringing its.
 *
 * `refresh()` reads both again and shows that it does; `refresh({ silent: true })` reads behind the scenes (a live
 * change, a catch-up). `claimWrite(list)` goes before a change the member makes to a list on the page.
 */
export function useMyJoinRequests(userId: string | undefined) {
  const [myRequests, setMyRequests] = useState<JoinRequest[]>([]);
  const [hostRequests, setHostRequests] = useState<JoinRequest[]>([]);
  // For the Requests tab, which shows both lists and filters them: still to come until it has each of them (see
  // `tabHas`). What it says of one list by itself rests on that list's own two flags, below.
  const [requestsLoading, setRequestsLoading] = useState(true);
  // The member's own requests are still to come. The Upcoming list rests on these only, and has them once the
  // newest read that was asked for, or any read sent after it (one behind the scenes included), has answered: it
  // must not wait for the requests to their games.
  const [myRequestsLoading, setMyRequestsLoading] = useState(true);
  // The member's own requests could not be read: the Upcoming list must not then say nothing is coming up.
  const [myRequestsFailed, setMyRequestsFailed] = useState(false);
  // The same two for the requests to their games: the Requests tab says of each list by itself that it is still to
  // come or could not be read.
  const [hostRequestsLoading, setHostRequestsLoading] = useState(true);
  const [hostRequestsFailed, setHostRequestsFailed] = useState(false);
  const requestReads = useRef({
    sent: 0,
    forUser: "",
    mine: newReadOrder(),
    hosted: newReadOrder(),
    // The read the waits started with: the newest one that was not sent behind the scenes. Its answer for the
    // member's own requests ends the wait for those, and so does the answer of any read sent after it. An older
    // read answering late does not, and does not say how the reading went either: its rows may predate what the
    // newer read was sent for, and its failure is not the failure of the try that is still out.
    awaited: 0,
    // Which of the two lists the Requests tab has, counted from the read the waits started with.
    tabHas: { mine: false, hosted: false },
    // The newest read sent before the member's own latest change to each list (see `claimWrite`): the rows of
    // reads up to that one are not taken.
    staleUpTo: { mine: 0, hosted: 0 },
  });

  const refresh = async (opts: { silent?: boolean } = {}) => {
    const reads = requestReads.current;
    const forUser = userId ?? "";
    if (reads.forUser !== forUser) {
      // Signed out, or another member than the lists were read for: those rows are not this member's, and a read
      // still out for them is dropped when it answers.
      reads.forUser = forUser;
      setMyRequests((prev) => (prev.length ? [] : prev));
      setHostRequests((prev) => (prev.length ? [] : prev));
      setMyRequestsFailed(false);
      setHostRequestsFailed(false);
    }
    if (!forUser) return;
    const readNo = ++reads.sent;
    if (!opts.silent) {
      setRequestsLoading(true);
      setMyRequestsLoading(true);
      setHostRequestsLoading(true);
      reads.awaited = readNo;
      reads.tabHas = { mine: false, hosted: false };
      // Reading again: placeholders until it answers, not the line about the read that failed before.
      setMyRequestsFailed(false);
      setHostRequestsFailed(false);
    }
    // The Requests tab has a list once the read the waits started with has answered for it, or a read sent after
    // that one has brought its rows. A later read that failed leaves the tab waiting for the one still out. Both
    // lists in, the tab waits no longer.
    const answeredForTab = (list: "mine" | "hosted", rows: JoinRequest[] | null) => {
      if (!rows && readNo !== reads.awaited) return;
      reads.tabHas[list] = true;
      if (reads.tabHas.mine && reads.tabHas.hosted) setRequestsLoading(false);
    };
    // Neither read answers "no requests" for a session it could not read: each fails then.
    const readMine = async () => {
      const rows = await listMyJoinRequests().catch(() => null);
      // An answer for a member the page has left is dropped before anything of it is used.
      if (reads.forUser !== forUser) return;
      if (!rows) noteFailedRead(reads.mine, readNo);
      else if (readNo > reads.staleUpTo.mine && claimNewestRead(reads.mine, readNo))
        setMyRequests(rows);
      // Not for a read older than the one being waited for: that one is still out, and says how it went itself.
      if (readNo < reads.awaited) return;
      answeredForTab("mine", rows);
      // Said until the rows of a read sent after the newest failed one are taken, whichever of them answers first.
      setMyRequestsFailed(failedReadOutstanding(reads.mine));
      // Answered, with rows or with a failure the list says: the Upcoming list waits for them no longer.
      setMyRequestsLoading(false);
    };
    const readHosted = async () => {
      const rows = await listHostJoinRequests().catch(() => null);
      if (reads.forUser !== forUser) return;
      if (!rows) noteFailedRead(reads.hosted, readNo);
      else if (readNo > reads.staleUpTo.hosted && claimNewestRead(reads.hosted, readNo))
        setHostRequests(rows);
      // As for the member's own: an older read's rows are taken, and the tab goes on waiting for the newer one.
      if (readNo < reads.awaited) return;
      answeredForTab("hosted", rows);
      setHostRequestsFailed(failedReadOutstanding(reads.hosted));
      setHostRequestsLoading(false);
    };
    await Promise.all([readMine(), readHosted()]);
  };

  // A change the member makes to one of the lists on the page (a request cancelled, a player approved) is newer
  // than every read already out. Called before the rows are set, it marks those reads: they hold the list as it
  // was before the change, so their rows are not taken when they answer, and reads sent after it still land.
  // A marked read still ends the waits it was sent for. The mark is kept apart from the list's read order (unlike
  // `claimLocalWrite` in src/lib/read-order.ts), which goes on saying which read the rows shown came from: the
  // member's change brought no rows, so a read that failed before it stays said until a read sent after the
  // change brings them.
  const claimWrite = (list: "mine" | "hosted") => {
    const reads = requestReads.current;
    reads.staleUpTo[list] = reads.sent;
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  return {
    myRequests,
    setMyRequests,
    hostRequests,
    setHostRequests,
    requestsLoading,
    myRequestsLoading,
    myRequestsFailed,
    hostRequestsLoading,
    hostRequestsFailed,
    refresh,
    claimWrite,
  };
}
