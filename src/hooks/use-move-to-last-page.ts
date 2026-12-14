import { useEffect } from "react";

/**
 * Moves a pager to its last page when an answer says the page shown is past it (rows were hidden, approved or removed,
 * so the total shrank), rather than leave an empty page that reads as "nothing matches". Only an answer moves it: the
 * caller passes no `total` while the rows are placeholder from the previous filter or page, or when the read failed
 * with nothing to show. With no rows at all the page stays. While the page's read is running (`fetching`, a cached
 * answer on screen) it waits for the fresh answer, which may still have the page. It only ever moves back, to a page
 * the answer has, so it cannot loop. Returns whether the page is past the end, so the caller says nothing about that
 * page until the move lands or the fresh answer comes.
 */
export function useMoveToLastPage(
  page: number,
  total: number | undefined,
  pageSize: number,
  setPage: (page: number) => void,
  fetching: boolean,
): boolean {
  const last = total === undefined ? 0 : Math.max(0, Math.ceil(total / pageSize) - 1);
  const pastEnd = total !== undefined && total > 0 && page > last;
  const move = pastEnd && !fetching;
  useEffect(() => {
    if (move) setPage(last);
  }, [move, last, setPage]);
  return pastEnd;
}
