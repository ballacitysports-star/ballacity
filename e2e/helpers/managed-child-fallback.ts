/**
 * The managed-child spec's last resort when its Parent Center cleanup fails: delete the test children from the test
 * process, with the guardian's own token, through the same server function the Parent Center's delete button calls
 * (deleteManagedChild in src/lib/managed-children.functions.ts). The server function makes every check it makes for
 * the button: only the managing guardian, only a managed child.
 *
 * Why: a child the spec leaves on the shared project is still there for the next spec that reads the guardian's
 * family (managed-handover.spec.ts). The spec still fails after this; the Parent Center delete is what it tests.
 *
 * Only children whose name contains the spec's test name are touched, and none at all when more match than a
 * guardian can have. Every request is bounded. What comes back is counts and HTTP statuses only.
 *
 * A server function that refuses still answers 200: TanStack Start sends the thrown error inside the result envelope
 * (`{ result, error, context }`). So a delete counts only when the envelope decodes and carries no error, and the
 * list is read again afterwards, which is the number that matters.
 */
// The seroval plugins the app's own server-function client decodes answers with (TanStack Start's serverFnFetcher
// takes them from @tanstack/router-core/ssr/client, which this entry re-exports). The server encodes a thrown error
// with one of them, so without them a refusal could not be told from an answer that is not an envelope.
import { defaultSerovalPlugins } from "@tanstack/react-router/ssr/client";
import { fromCrossJSON, toJSONAsync } from "seroval";
import { SERVER_FN_BASE, devServerFnTarget, serverFnIdsIn } from "./server-fn-warmup";

export type FallbackFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The module the delete button's server function lives in, as the dev server serves it to the browser. */
export const MANAGED_CHILDREN_MODULE = "src/lib/managed-children.functions.ts";
const DELETE_EXPORT = "deleteManagedChild_createServerFn_handler";

/** Bounds: listing the children, reading the module, and one delete (the account purge runs inside it). */
export const FALLBACK_LIST_TIMEOUT_MS = 20_000;
export const FALLBACK_MODULE_TIMEOUT_MS = 15_000;
export const FALLBACK_DELETE_TIMEOUT_MS = 60_000;

/** The most time the fallback can take before any delete: the module, and the list read before and after. */
export const FALLBACK_BASE_BUDGET_MS = FALLBACK_MODULE_TIMEOUT_MS + 2 * FALLBACK_LIST_TIMEOUT_MS;

export type FallbackResult = {
  /** Test children the guardian had before, or null when the list could not be read. */
  found: number | null;
  deleted: number;
  /** Test children the guardian has after, or null when the list could not be read. */
  left: number | null;
  problems: string[];
};

async function bounded(
  fetchFn: FallbackFetch,
  url: string,
  init: RequestInit,
  ms: number,
): Promise<{ status: number | null; ok: boolean; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    return { status: res.status, ok: res.ok, text: await res.text() };
  } catch {
    return { status: null, ok: false, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a server function's answer says, decoded as the app's client decodes it: "done" when it is a result envelope
 * that carries no error, "refused" when the envelope carries an error or the answer is an error on its own,
 * "unreadable" when it is neither. Only "done" counts as a delete. Never the error's text.
 */
export function serverFnOutcome(text: string): "done" | "refused" | "unreadable" {
  let decoded: unknown;
  try {
    decoded = fromCrossJSON<unknown>(JSON.parse(text), {
      refs: new Map(),
      plugins: defaultSerovalPlugins,
    });
  } catch {
    return "unreadable";
  }
  if (decoded instanceof Error) return "refused";
  if (!decoded || typeof decoded !== "object" || !("result" in decoded)) return "unreadable";
  return (decoded as { error?: unknown }).error === undefined ? "done" : "refused";
}

const statusOf = (status: number | null, ms: number) =>
  status === null ? `no response within ${Math.round(ms / 1000)} s` : `${status}`;

/** Delete this guardian's managed children whose name contains `name`; see the file comment. Never throws. */
export async function deleteManagedChildrenNamed(options: {
  baseUrl: string;
  supabaseUrl: string;
  publishableKey: string;
  accessToken: string;
  name: string;
  max: number;
  fetch?: FallbackFetch;
  /** Called once the number of children to delete is known, before the first delete, to extend a time budget. */
  onPlan?: (children: number) => void;
}): Promise<FallbackResult> {
  const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const base = options.baseUrl.replace(/\/+$/, "");
  const problems: string[] = [];

  const list = async (): Promise<string[] | null> => {
    const res = await bounded(
      fetchFn,
      `${options.supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/guardian_children_overview`,
      {
        method: "POST",
        headers: {
          apikey: options.publishableKey,
          Authorization: `Bearer ${options.accessToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      FALLBACK_LIST_TIMEOUT_MS,
    );
    if (!res.ok) {
      problems.push(
        `listing the children answered ${statusOf(res.status, FALLBACK_LIST_TIMEOUT_MS)}`,
      );
      return null;
    }
    try {
      const rows = JSON.parse(res.text) as { child_user_id?: unknown; display_name?: unknown }[];
      return rows
        .filter((r) => typeof r.display_name === "string" && r.display_name.includes(options.name))
        .map((r) => String(r.child_user_id));
    } catch {
      problems.push("listing the children answered with no list");
      return null;
    }
  };

  const before = await list();
  if (before === null) return { found: null, deleted: 0, left: null, problems };
  if (before.length > options.max) {
    problems.push(`${before.length} children match, more than a guardian can have: deleted none`);
    return { found: before.length, deleted: 0, left: before.length, problems };
  }
  if (before.length === 0) return { found: 0, deleted: 0, left: 0, problems };

  // The server function's id, from the module as the dev server serves it to the browser (how the warm-up in
  // global setup finds ids, e2e/helpers/server-fn-warmup.ts).
  const source = await bounded(
    fetchFn,
    `${base}/${MANAGED_CHILDREN_MODULE}`,
    { method: "GET" },
    FALLBACK_MODULE_TIMEOUT_MS,
  );
  const id = source.ok
    ? serverFnIdsIn(source.text).find((i) => devServerFnTarget(i)?.export === DELETE_EXPORT)
    : undefined;
  if (!id) {
    problems.push(
      source.ok
        ? "the dev server's module names no deleteManagedChild id"
        : `reading the module answered ${statusOf(source.status, FALLBACK_MODULE_TIMEOUT_MS)}`,
    );
    return { found: before.length, deleted: 0, left: before.length, problems };
  }

  options.onPlan?.(before.length);
  let deleted = 0;
  for (const childUserId of before) {
    // The body the app's RPC client sends: the input under `data`, serialized with seroval.
    const body = JSON.stringify(await toJSONAsync({ data: { childUserId } }));
    const res = await bounded(
      fetchFn,
      `${base}${SERVER_FN_BASE}/${id}`,
      {
        method: "POST",
        headers: {
          "x-tsr-serverFn": "true",
          accept: "application/json",
          "content-type": "application/json",
          Authorization: `Bearer ${options.accessToken}`,
        },
        body,
      },
      FALLBACK_DELETE_TIMEOUT_MS,
    );
    const outcome = res.ok ? serverFnOutcome(res.text) : null;
    if (outcome === "done") deleted += 1;
    else if (outcome === "refused") problems.push("a delete was refused by the server function");
    else if (outcome === "unreadable")
      problems.push(`a delete answered ${res.status} with an answer that could not be read`);
    else problems.push(`a delete answered ${statusOf(res.status, FALLBACK_DELETE_TIMEOUT_MS)}`);
  }

  const after = await list();
  return { found: before.length, deleted, left: after === null ? null : after.length, problems };
}

/** One sentence on what the fallback did, for the cleanup's error message. */
export function describeFallback(r: FallbackResult): string {
  const counts =
    r.found === null
      ? "could not list the guardian's children"
      : `found ${r.found}, deleted ${r.deleted}, ${r.left === null ? "could not re-read what is left" : `${r.left} left`}`;
  return `Server-side cleanup: ${counts}${r.problems.length ? ` (${r.problems.join("; ")})` : ""}.`;
}
