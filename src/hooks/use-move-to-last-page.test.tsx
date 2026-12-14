// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { useMoveToLastPage } from "./use-move-to-last-page";

/**
 * A pager moves back to its last page only on an answer that says the page shown is past it. Placeholder rows and a
 * failed read (no total) never move it, a page with no rows at all stays, a cached answer waits for the page's fresh
 * read, and the move happens once.
 */
afterEach(cleanup);

describe("useMoveToLastPage", () => {
  it("moves to the last page an answer has when the page shown is past it", () => {
    const setPage = vi.fn();
    const { result } = renderHook(() => useMoveToLastPage(3, 30, 25, setPage, false));
    expect(result.current).toBe(true);
    expect(setPage).toHaveBeenCalledTimes(1);
    expect(setPage).toHaveBeenCalledWith(1);
  });

  it("does not move with no answer (placeholder rows or a failed read)", () => {
    const setPage = vi.fn();
    const { result } = renderHook(() => useMoveToLastPage(40, undefined, 25, setPage, false));
    expect(result.current).toBe(false);
    expect(setPage).not.toHaveBeenCalled();
  });

  it("does not move when there are no rows at all, or when the page is within the answer", () => {
    const setPage = vi.fn();
    const { result, rerender } = renderHook(
      ({ page, total }: { page: number; total: number }) =>
        useMoveToLastPage(page, total, 25, setPage, false),
      { initialProps: { page: 2, total: 0 } },
    );
    expect(result.current).toBe(false);
    rerender({ page: 1, total: 26 });
    expect(result.current).toBe(false);
    rerender({ page: 0, total: 25 });
    expect(result.current).toBe(false);
    expect(setPage).not.toHaveBeenCalled();
  });

  it("waits for the page's fresh answer while its read runs, then moves only if that answer says so", () => {
    const setPage = vi.fn();
    const { result, rerender } = renderHook(
      ({ total, fetching }: { total: number; fetching: boolean }) =>
        useMoveToLastPage(2, total, 25, setPage, fetching),
      { initialProps: { total: 50, fetching: true } },
    );
    // The cached answer has two pages: the page says nothing yet, and stays.
    expect(result.current).toBe(true);
    expect(setPage).not.toHaveBeenCalled();
    // The fresh answer has the page.
    rerender({ total: 51, fetching: false });
    expect(result.current).toBe(false);
    expect(setPage).not.toHaveBeenCalled();
    // A later fresh answer that does not have it moves.
    rerender({ total: 50, fetching: true });
    expect(setPage).not.toHaveBeenCalled();
    rerender({ total: 50, fetching: false });
    expect(setPage).toHaveBeenCalledTimes(1);
    expect(setPage).toHaveBeenCalledWith(1);
  });

  it("settles on the last page and stops there", () => {
    const set = vi.fn();
    const { result } = renderHook(() => {
      const [page, setPage] = useState(4);
      const pastEnd = useMoveToLastPage(
        page,
        51,
        25,
        (p) => {
          set(p);
          setPage(p);
        },
        false,
      );
      return { page, pastEnd };
    });
    expect(result.current).toEqual({ page: 2, pastEnd: false });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(2);
  });
});
