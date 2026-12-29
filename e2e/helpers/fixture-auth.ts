/**
 * Shared helpers for the fixture-account E2E specs.
 *
 * The three seeded accounts in `src/lib/test-fixtures.ts` (host, player,
 * player2) exist in the project's live backend, and on the E2E sandbox and the
 * throwaway test database only so does the superadmin fixture (`superadmin`, see
 * `e2e/helpers/superadmin-fixture.ts`). These helpers sign them in
 * through the real `/auth` form — no session injection — so the specs exercise
 * the same code path a member does.
 *
 * `stubChildStatus` narrowly stubs the `getMyChildStatus` server fn so the
 * age-gated surfaces can be walked for every cohort with a real session
 * underneath. Same technique as `child-lifecycle-cohorts.spec.ts`: TanStack
 * encodes server-fn results with seroval and flags them `x-tss-serialized`.
 */
import { expect, type Page, type Request } from "@playwright/test";
import { toJSONAsync } from "seroval";
import { describeGrantOutcome, pageTexts, seconds, type GrantOutcome } from "./wait-diagnostics";
import {
  SUPERADMIN_TEST_ACCOUNT,
  TEST_ACCOUNTS,
  type TestAccountKey,
} from "../../src/lib/test-fixtures";
import { DEFAULT_AGE_POLICY, DEFAULT_CHILD_CONTROLS } from "../../src/lib/child-policy";

/** A shared fixture, or the superadmin fixture, which fewer backends have. */
export type FixtureAccountKey = TestAccountKey | typeof SUPERADMIN_TEST_ACCOUNT.key;

export function account(key: FixtureAccountKey) {
  const a = [...TEST_ACCOUNTS, SUPERADMIN_TEST_ACCOUNT].find((x) => x.key === key);
  if (!a) throw new Error(`Unknown fixture account: ${key}`);
  return a;
}

/** How long signInAs waits to leave /auth after the click. */
const SIGN_IN_URL_TIMEOUT_MS = 30_000;

/**
 * Sign in via the real email/password form and wait until we leave /auth.
 *
 * When the page is still on /auth after the wait, the error says what the form was waiting on: the browser's password
 * grant (its status and time, or that it had no response), the submit button's label ("Please wait…" while the grant
 * is pending, "Sign in" once it has ended), and any alert or toast on the page. Status and timing only: the grant's
 * body holds tokens. A sandbox slow enough to hold the grant past the wait has been seen (managed-child.spec.ts), and
 * the call log alone could not tell a grant that hung from one that was refused.
 */
export async function signInAs(page: Page, key: FixtureAccountKey) {
  const a = account(key);
  await page.goto("/auth", { waitUntil: "domcontentloaded" });
  await page.getByPlaceholder("Email").fill(a.email);
  await page.getByPlaceholder("Password").fill(a.password);
  const grant = watchPasswordGrant(page, SIGN_IN_URL_TIMEOUT_MS + 5_000);
  // The watcher is stopped however this ends, a click that throws included. A click error is passed on as it is: the
  // diagnosis below is only for a click that went through and left the page on /auth.
  try {
    await page.getByRole("button", { name: /^Sign in$/ }).click();
    const clicked = Date.now();
    try {
      await expect(page, `${a.email} should be signed in`).not.toHaveURL(/\/auth(?:[?#].*)?$/, {
        timeout: SIGN_IN_URL_TIMEOUT_MS,
      });
    } catch (error) {
      const elapsed = Date.now() - clicked;
      const form = page.locator("form", { has: page.getByPlaceholder("Password") });
      const read = (texts: Promise<string[]>) => texts.catch(() => ["(could not be read)"]);
      const label = pageTexts(await read(form.locator('button[type="submit"]').allInnerTexts()), 1);
      const notes = pageTexts(
        await read(page.locator('[role="alert"], [data-sonner-toast]').allInnerTexts()),
      );
      throw new Error(
        [
          `${a.email} is still on /auth ${seconds(elapsed)} after the sign-in click.`,
          describeGrantOutcome(grant.outcome(), elapsed),
          `submit button: ${label.length ? `"${label[0]}"` : "not found"}`,
          `alerts and toasts: ${notes.length ? notes.map((n) => `"${n}"`).join(", ") : "none"}`,
          "",
          error instanceof Error ? error.message : String(error),
        ].join("\n"),
        { cause: error },
      );
    }
  } finally {
    grant.stop();
  }
  return a;
}

/**
 * Follow the browser's password grant from before the click: the first answer to its POST to /auth/v1/token (by
 * waitForResponse, bounded by `boundMs`), or the request failing outright. Records status and timing only, and blocks
 * nothing: the caller reads `outcome()` only when its own wait has failed.
 */
function watchPasswordGrant(page: Page, boundMs: number) {
  const started = Date.now();
  let outcome: GrantOutcome = null;
  const isGrant = (r: Request) => {
    if (r.method() !== "POST") return false;
    const url = new URL(r.url());
    return (
      url.pathname.endsWith("/auth/v1/token") && url.searchParams.get("grant_type") === "password"
    );
  };
  page
    .waitForResponse((res) => isGrant(res.request()), { timeout: boundMs })
    .then((res) => {
      outcome ??= { kind: "response", status: res.status(), ms: Date.now() - started };
    })
    .catch(() => {
      /* no response within the bound, or the page closed: outcome stays as it is */
    });
  const onFailed = (r: Request) => {
    if (isGrant(r))
      outcome ??= {
        kind: "failed",
        ms: Date.now() - started,
        reason: r.failure()?.errorText ?? "",
      };
  };
  page.on("requestfailed", onFailed);
  return {
    outcome: () => outcome,
    stop: () => {
      page.off("requestfailed", onFailed);
    },
  };
}

export type ConsentStatus = "required" | "pending" | "approved" | "revoked" | "expired";

export type Consent = {
  status: ConsentStatus;
  method: string;
  parentEmail: string | null;
  requestedAt: string | null;
  approvedAt: string | null;
  revokedAt: string | null;
  reverifyAt: string | null;
};

export type ChildStatus = {
  cohort: string;
  ageReviewRequired: boolean;
  jurisdiction: string;
  consent: Consent | null;
  controls: typeof DEFAULT_CHILD_CONTROLS | null;
  policy: typeof DEFAULT_AGE_POLICY;
  hasBirthday: boolean;
};

function consentOf(status: ConsentStatus): Consent {
  const now = new Date().toISOString();
  return {
    status,
    method: status === "approved" ? "email_confirmation" : "unverified",
    parentEmail: status === "required" ? null : "guardian@example.com",
    requestedAt: status === "required" ? null : now,
    approvedAt: status === "approved" ? now : null,
    revokedAt: status === "revoked" ? now : null,
    reverifyAt: null,
  };
}

export function childStatus(
  cohort: string,
  consentStatus: ConsentStatus | null,
  extra: Partial<ChildStatus> = {},
): ChildStatus {
  return {
    cohort,
    ageReviewRequired: false,
    jurisdiction: "US_FEDERAL",
    consent: consentStatus ? consentOf(consentStatus) : null,
    controls: consentStatus === "approved" ? DEFAULT_CHILD_CONTROLS : null,
    policy: DEFAULT_AGE_POLICY,
    hasBirthday: true,
    ...extra,
  };
}

/** Which server fn is this `_serverFn` request for? */
function serverFnId(url: string): string {
  const seg = decodeURIComponent(new URL(url).pathname.split("/_serverFn/")[1] ?? "").split("?")[0];
  try {
    return Buffer.from(seg ?? "", "base64").toString("utf8");
  } catch {
    return seg ?? "";
  }
}

/** Stub only `getMyChildStatus`; every other server fn falls through. */
export async function stubChildStatus(page: Page, value: ChildStatus) {
  await page.route("**/_serverFn/**", async (route) => {
    const id = serverFnId(route.request().url());
    if (!/child-safety/i.test(id) || !/MyChildStatus/i.test(id)) {
      await route.fallback();
      return;
    }
    const payload = await toJSONAsync({ result: value, error: undefined, context: {} });
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "x-tss-serialized": "true" },
      body: JSON.stringify(payload.t),
    });
  });
}

/** True when the project has a usable backend connection for E2E runs. */
export const HAS_BACKEND = Boolean(process.env.VITE_SUPABASE_URL ?? process.env.SUPABASE_URL);
