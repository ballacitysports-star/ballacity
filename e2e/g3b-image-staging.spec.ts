import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HAS_DB, SUPABASE_URL, openAs, signInFixture } from "./helpers/fixture-session";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * G3b against real Storage (migration 20261211100000): the browser stages the original in the private `image-staging`
 * bucket, and `promoteImageUpload` publishes a clean copy under a path the server chooses. Unit tests fake storage, so
 * only this spec shows, on the hosted project, that:
 *  - a member can write `image-staging/{own id}/{uuid}.jpg` but cannot read it back;
 *  - the published copy is a new path in the member's folder, served as a JPEG, without the metadata the original had;
 *  - a second promotion of the same staged path is refused ("could not be read") and publishes nothing new. The spec
 *    has no service key, so it cannot see staging: it does not show whether the original was deleted or kept with its
 *    row (the unit tests cover those cases), only that the second call is refused.
 *
 * Residue: members cannot delete from staging (by design), and the spec has no service key. If a run fails between
 * the staging upload and a successful promotion, the original stays in e2e-player's staging folder, unreadable to
 * members. A promoted copy in avatars is removed at the end (best effort). Each successful run also leaves its
 * `image_moderation` row (avatars, the published path, `pending`) on the shared E2E project: members cannot delete
 * moderation rows, so the superadmin Images counts there grow by one pending row per run, which the list never shows
 * once the copy is removed.
 *
 * The fixture is the orientation-6 JPEG with a JPEG comment segment holding a marker added in front of its frame. A
 * comment is personal metadata the stripper drops, so the published copy must differ from the original.
 */

const MARKER = "g3b-e2e-marker-do-not-keep";

/** o6.jpg with a COM segment holding MARKER inserted right after SOI. */
function fixtureWithComment(): Uint8Array {
  const jpeg = new Uint8Array(readFileSync(join(__dirname, "fixtures", "exif", "o6.jpg")));
  const text = new TextEncoder().encode(MARKER);
  const len = text.length + 2;
  const com = Uint8Array.from([0xff, 0xfe, (len >> 8) & 0xff, len & 0xff, ...text]);
  const out = new Uint8Array(jpeg.length + com.length);
  out.set(jpeg.subarray(0, 2), 0);
  out.set(com, 2);
  out.set(jpeg.subarray(2), 2 + com.length);
  return out;
}

type Promoted =
  | { ok: true; value: { quarantined: boolean; path: string | null; bucket: string } }
  | { ok: false; error: string };

/**
 * Calls promoteImageUpload straight from the module. Outside the app's start instance the call does not go through the
 * global middleware that attaches the session's bearer token, so the spec passes the fixture's token itself.
 */
function promoteFrom(page: Page, token: string) {
  return (stagingPath: string): Promise<Promoted> =>
    page.evaluate(
      async ({ s, t }) => {
        // @ts-expect-error - dev-server module path
        const mod = await import("/src/lib/image-uploads.functions.ts");
        try {
          return {
            ok: true as const,
            value: await mod.promoteImageUpload({
              data: { bucket: "avatars", stagingPath: s },
              headers: { Authorization: `Bearer ${t}` },
            }),
          };
        } catch (e) {
          return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
        }
      },
      { s: stagingPath, t: token },
    );
}

test.describe("G3b private image staging on real Storage", () => {
  test.skip(!HAS_DB, "needs the E2E Supabase project");

  test("a staged original is private, and the server publishes a clean copy once", async ({
    browser,
  }) => {
    const player = await signInFixture("player");
    const stagingPath = `${player.id}/${randomUUID()}.jpg`;
    const original = fixtureWithComment();
    expect(new TextDecoder("latin1").decode(original)).toContain(MARKER);

    const { error: upErr } = await player.db.storage
      .from("image-staging")
      .upload(stagingPath, original, { contentType: "image/jpeg", upsert: false });
    expect(upErr, upErr?.message).toBeNull();

    // Nobody but the server reads a staged file, the member who staged it included.
    const { data: readBack, error: readErr } = await player.db.storage
      .from("image-staging")
      .download(stagingPath);
    expect(readBack).toBeNull();
    expect(readErr).not.toBeNull();

    const { context, page } = await openAs(browser, player);
    let publishedPath: string | null = null;
    try {
      const promote = promoteFrom(page, player.session.access_token);
      const result = await promote(stagingPath);
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        value: { quarantined: false, bucket: "avatars" },
      });
      publishedPath = result.ok ? result.value.path : null;
      expect(publishedPath).not.toBeNull();
      expect(publishedPath!.startsWith(`${player.id}/`)).toBe(true);
      expect(publishedPath).not.toBe(stagingPath);
      expect(publishedPath!.split("/").pop()).not.toBe(stagingPath.split("/").pop());

      // The public copy is served as a JPEG, smaller than the original, without its comment.
      const res = await fetch(
        `${SUPABASE_URL}/storage/v1/object/public/avatars/${publishedPath}?t=${Date.now()}`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toMatch(/^image\/jpeg/);
      const stored = new Uint8Array(await res.arrayBuffer());
      expect(stored[0]).toBe(0xff);
      expect(stored[1]).toBe(0xd8);
      expect(stored.length).toBeLessThan(original.length);
      expect(new TextDecoder("latin1").decode(stored)).not.toContain(MARKER);

      // A second promotion of the same staged path is refused. Without a service key the spec cannot tell whether the
      // original was deleted or kept with its row; either way nothing is published a second time.
      const again = await promote(stagingPath);
      expect(again, JSON.stringify(again)).toMatchObject({
        ok: false,
        error: expect.stringContaining("could not be read"),
      });
    } finally {
      await context.close();
      // Best effort: the member's own-folder delete policy on avatars covers the published copy.
      if (publishedPath) await player.db.storage.from("avatars").remove([publishedPath]);
    }
  });

  test("a member cannot stage into another member's folder", async () => {
    const player = await signInFixture("player");
    const host = await signInFixture("host");
    const { error } = await player.db.storage
      .from("image-staging")
      .upload(`${host.id}/${randomUUID()}.jpg`, fixtureWithComment(), {
        contentType: "image/jpeg",
        upsert: false,
      });
    expect(error?.message ?? "").toMatch(/row-level security/i);
  });
});
