/**
 * A fixture account's password grant, made in the test process with a time limit of its own.
 *
 * The browser's sign-in (src/routes/auth.tsx) waits on its grant with no time limit, so while the shared sandbox is
 * slow a spec can sit on /auth until its URL wait runs out. A spec that is about something else (the Add-child form
 * tests in managed-child.spec.ts) can take the session from here and put it in the browser with storeSession
 * (fixture-session.ts). Real-form sign-in stays covered by fixture-auth-flows.spec.ts and by every spec that still
 * calls signInAs.
 *
 * At most one retry, after a pause, and only when the first try got no answer, a server error (5xx) or a rate limit
 * (429). An OK (2xx) answer whose body could not be read in time, or held no usable session, counts as no answer. A
 * refusal (400: wrong password, unknown account) is never retried. Errors name the status and timing only, never the
 * body: the body of a grant holds tokens.
 */
import type { Session } from "@supabase/supabase-js";

/** How long one try may take, answer body included. Two tries and the pause fit a 60 s hook. */
export const GRANT_TIMEOUT_MS = 20_000;

/** The pause before the one retry. */
export const GRANT_RETRY_DELAY_MS = 1_000;

/** The longest passwordGrant can take with the default bounds: two tries and the pause between them. */
export const GRANT_BUDGET_MS = 2 * GRANT_TIMEOUT_MS + GRANT_RETRY_DELAY_MS;

export type GrantFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * What one try got: the HTTP status, or null when no answer came (no response in time, or the request failed), how
 * long it took, and whether an answer that said OK held no usable session.
 */
export type GrantTry = { status: number | null; ms: number; unusable?: boolean };

const seconds = (ms: number) => `${(Math.round(ms / 100) / 10).toFixed(1)} s`;

/**
 * Whether a try may be repeated: no answer, a server error or a rate limit. Never a refusal. A 2xx whose body could
 * not be read, or held no usable session (`unusable`), counts as no answer: nothing usable came back.
 */
export function grantMayRetry(t: GrantTry): boolean {
  return t.status === null || t.unusable === true || t.status === 429 || t.status >= 500;
}

export function describeGrantTry(t: GrantTry): string {
  if (t.status === null) return `no response after ${seconds(t.ms)}`;
  if (t.unusable) return `${t.status} after ${Math.round(t.ms)} ms with no usable session`;
  return `${t.status} after ${Math.round(t.ms)} ms`;
}

export class GrantFailed extends Error {
  constructor(
    email: string,
    readonly tries: GrantTry[],
  ) {
    super(
      `${email} could not be signed in from the test process: ${tries.map(describeGrantTry).join(", then ")}.`,
    );
    this.name = "GrantFailed";
  }
}

/**
 * The session in a grant's answer, as supabase-js keeps it in the browser. supabase-js treats a stored session with
 * no expires_at as invalid and drops it, so it is filled in from expires_in when the answer has none.
 */
function sessionFrom(body: unknown): Session | null {
  if (!body || typeof body !== "object") return null;
  const s = body as Record<string, unknown>;
  const user = s.user as Record<string, unknown> | undefined;
  if (
    typeof s.access_token !== "string" ||
    typeof s.refresh_token !== "string" ||
    typeof s.expires_in !== "number" ||
    !user ||
    typeof user.id !== "string"
  )
    return null;
  const expiresAt =
    typeof s.expires_at === "number" ? s.expires_at : Math.floor(Date.now() / 1000) + s.expires_in;
  return { ...(s as unknown as Session), expires_at: expiresAt };
}

/** Sign `email` in with a password grant: each try bounded, one retry on no answer, 5xx or 429. */
export async function passwordGrant(options: {
  supabaseUrl: string;
  publishableKey: string;
  email: string;
  password: string;
  fetch?: GrantFetch;
  timeoutMs?: number;
  retryDelayMs?: number;
  now?: () => number;
}): Promise<Session> {
  const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? GRANT_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? GRANT_RETRY_DELAY_MS;
  const now = options.now ?? (() => performance.now());
  const url = `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1/token?grant_type=password`;
  const tries: GrantTry[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    const started = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number | null = null;
    let session: Session | null = null;
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { apikey: options.publishableKey, "Content-Type": "application/json" },
        body: JSON.stringify({ email: options.email, password: options.password }),
        signal: controller.signal,
      });
      status = res.status;
      if (res.ok) session = sessionFrom(await res.json());
    } catch {
      // No answer in time, the request failed, or an OK answer's body could not be read. What went wrong is
      // described by the status alone (null when nothing came back): the error text could quote the body.
    } finally {
      clearTimeout(timer);
    }
    if (session) return session;
    const t: GrantTry = { status, ms: now() - started };
    // An OK answer with no session (its body did not arrive in time, or held none) counts as no answer.
    if (status !== null && status >= 200 && status < 300) t.unusable = true;
    tries.push(t);
    if (!grantMayRetry(t)) break;
  }
  throw new GrantFailed(options.email, tries);
}
