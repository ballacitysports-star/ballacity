import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  SERVER_ERROR_KINDS,
  errorInsteadOf,
  groupErrorRows,
  type ErrorRow,
} from "@/lib/error-report";

/** Rows are kept 30 days, so no window is longer than that. */
const MAX_HOURS = 30 * 24;
/** The latest reports grouped (ErrorsTab says "showing the latest 2,000" when there are more). */
const ROW_CAP = 2000;
/** One response stops at PostgREST's max-rows (1000 by default), so the rows are read page by page. */
const PAGE_ROWS = 1000;
const LIST_FAILED = "Couldn't load the error reports.";

/**
 * The window is in whole hours, from the last hour (the first hour after a publish) to 30 days.
 * `days` is what tabs opened before this change still send; `hours` wins when both are present.
 * `serverOnly` keeps the server's own reports: pages that failed to render and server functions
 * that failed (kinds ssr and server_fn).
 */
const ListErrorsInput = z.object({
  hours: z.number().int().min(1).max(MAX_HOURS).optional(),
  days: z.number().int().min(1).max(30).optional(),
  serverOnly: z.boolean().default(false),
});

type ErrorQuery = PromiseLike<{
  data: (ErrorRow & { id: number })[] | null;
  count: number | null;
  error: { message: string } | null;
  status?: number;
}> & {
  gte: (col: string, v: string) => ErrorQuery;
  in: (col: string, v: readonly string[]) => ErrorQuery;
  order: (col: string, o: { ascending: boolean }) => ErrorQuery;
  range: (from: number, to: number) => ErrorQuery;
};

/** P0-8: superadmins see recent errors, grouped. Read with the service role after the superadmin check. */
export const superadminListErrors = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { hours?: number; days?: number; serverOnly?: boolean } | undefined) => {
    const input = ListErrorsInput.parse(d ?? {});
    return { hours: input.hours ?? (input.days ?? 7) * 24, serverOnly: input.serverOnly };
  })
  .handler(async ({ context, data }) => {
    const { assertSuperadmin, getAdmin } = await import("@/lib/superadmin.server");
    await assertSuperadmin(context);
    // app_error_events is newer than the generated types; read it through a narrow typed view.
    const admin = (await getAdmin()) as unknown as {
      from: (t: "app_error_events") => {
        select: (c: string, o: { count: "exact" }) => ErrorQuery;
      };
    };
    const since = new Date(Date.now() - data.hours * 3_600_000).toISOString();
    const read = (from: number, to: number) => {
      let query = admin
        .from("app_error_events")
        .select("id, fingerprint, message, route, source, kind, created_at, signed_in", {
          count: "exact",
        })
        .gte("created_at", since);
      if (data.serverOnly) query = query.in("kind", SERVER_ERROR_KINDS);
      return query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
    };

    // The latest ROW_CAP rows, page by page, and the exact count of all of them: the tab shows the real total, and
    // says when it groups only the latest. A row a later page reads again (a report filed meanwhile moves the pages
    // along) counts once.
    const list: ErrorRow[] = [];
    const seen = new Set<number>();
    let total: number | null = null;
    let offset = 0;
    while (list.length < ROW_CAP && (total === null || offset < total)) {
      const { data: rows, count, error, status } = await read(offset, offset + PAGE_ROWS - 1);
      if (error) throw errorInsteadOf(error, LIST_FAILED);
      // A read that worked always has its count; none is a failure, never 0.
      if (typeof count !== "number") {
        throw errorInsteadOf({ table: "app_error_events", status }, LIST_FAILED);
      }
      total ??= count;
      const got = rows ?? [];
      if (got.length === 0) break;
      offset += got.length;
      for (const { id, ...row } of got) {
        if (seen.has(id) || list.length >= ROW_CAP) continue;
        seen.add(id);
        list.push(row);
      }
    }
    const reports = total ?? 0;
    // `shown` is how many were grouped: ROW_CAP when there are more, fewer when rows went away between the pages.
    return {
      total: reports,
      shown: list.length,
      capped: reports > list.length,
      groups: groupErrorRows(list),
    };
  });
