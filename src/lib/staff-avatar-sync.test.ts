/**
 * After a save the server may store a staff photo differently from what the edit screen sent: updateTeam strips
 * every data: avatar again and replaces one it cannot clean with the member's initials. These helpers bring the
 * screen's staff list in line with the stored one, without losing edits made while the save was in flight.
 */
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { cleanStaffAvatars } from "./inline-image-metadata";
import {
  adoptSavedStaffAvatars,
  staffPhotoReplacedMessage,
  staffPhotosReplacedByInitials,
  storedStaffAvatars,
  withStoredStaffAvatars,
} from "./staff-avatar-sync";

const heic = `data:image/heic;base64,${btoa("ftypheic GPS")}`;
const svg = "data:image/svg+xml;utf8,<svg/>";
const ana = { name: "Ana Diaz", role: "Coach", avatar: heic };
const bo = { name: "Bo Kim", role: "Manager", avatar: "BK" };

describe("staffPhotosReplacedByInitials", () => {
  it("counts the photos the server replaced with initials", () => {
    const sent = [ana, bo, { name: "Di Ek", role: "Coach", avatar: svg }];
    expect(staffPhotosReplacedByInitials(sent, cleanStaffAvatars(sent))).toBe(2);
  });

  it("does not count photos the server kept, or members who already had initials", () => {
    const photo = { name: "Cy", role: "Coach", avatar: "data:image/jpeg;base64,AAAA" };
    const stripped = { ...photo, avatar: "data:image/jpeg;base64,BBBB" };
    expect(staffPhotosReplacedByInitials([photo, bo], [stripped, bo])).toBe(0);
  });

  it("is zero once the screen has taken the stored list, so the owner is told only once", () => {
    const sent = [ana, bo];
    const saved = cleanStaffAvatars(sent);
    const next = adoptSavedStaffAvatars(sent, sent, saved);
    expect(staffPhotosReplacedByInitials(next, cleanStaffAvatars(next))).toBe(0);
  });

  it("is zero when the lists do not line up", () => {
    expect(staffPhotosReplacedByInitials([ana, bo], [{ ...ana, avatar: "AD" }])).toBe(0);
  });
});

describe("adoptSavedStaffAvatars", () => {
  it("takes the stored avatars when nothing changed during the save", () => {
    const sent = [ana, bo];
    const saved = [{ ...ana, avatar: "AD" }, bo];
    expect(adoptSavedStaffAvatars(sent, sent, saved)).toEqual(saved);
  });

  it("keeps staff added, moved or removed while the save was in flight", () => {
    const sent = [ana, bo];
    const saved = [{ ...ana, avatar: "AD" }, bo];
    const added = { name: "Eli Fox", role: "Captain", avatar: "EF" };
    // Moved Bo up, added Eli.
    expect(adoptSavedStaffAvatars([bo, ana, added], sent, saved)).toEqual([
      bo,
      { ...ana, avatar: "AD" },
      added,
    ]);
    // Removed Ana: nothing to replace.
    expect(adoptSavedStaffAvatars([bo], sent, saved)).toEqual([bo]);
  });

  it("keeps a photo picked again while the save was in flight", () => {
    const repicked = { ...ana, avatar: "data:image/jpeg;base64,NEW" };
    const saved = [{ ...ana, avatar: "AD" }];
    expect(adoptSavedStaffAvatars([repicked], [ana], saved)).toEqual([repicked]);
  });

  it("returns the same list when the server stored what was sent, so no extra save starts", () => {
    const current = [ana, bo];
    expect(adoptSavedStaffAvatars(current, current, [{ ...ana }, { ...bo }])).toBe(current);
  });

  it("leaves the list alone when the stored list does not line up with the one sent", () => {
    const current = [ana, bo];
    expect(adoptSavedStaffAvatars(current, current, [{ ...ana, avatar: "AD" }])).toBe(current);
    expect(adoptSavedStaffAvatars(current, current, [bo, { ...ana, avatar: "AD" }])).toBe(current);
  });

  it("settles after one more save: cleaning the stored list again changes nothing", async () => {
    // Taking the stored list changes what autosave sees, so one more save runs; it must not start a loop. Phone
    // photos carry an Orientation tag, which the cleaner writes back, and location tags, which it drops.
    const tagged = (img: ReturnType<typeof sharp>) =>
      img
        .withMetadata({ orientation: 6 })
        .withExif({ IFD0: { Artist: "GPS 33.749,-84.388" } })
        .toBuffer();
    const base = (background: string) =>
      sharp({ create: { width: 8, height: 8, channels: 3, background } });
    const files = {
      jpeg: await tagged(base("#123456").jpeg()),
      png: await tagged(base("#654321").png()),
      webp: await tagged(base("#abcdef").webp()),
    };
    const sent = [
      ...Object.entries(files).map(([type, bytes]) => ({
        name: `Ana ${type}`,
        role: "Coach",
        avatar: `data:image/${type};base64,${bytes.toString("base64")}`,
      })),
      ana,
    ];
    const first = adoptSavedStaffAvatars(sent, sent, cleanStaffAvatars(sent));
    // The first save changed every photo (tags dropped) and replaced the HEIC with initials.
    first.forEach((m, i) => expect(m.avatar).not.toBe(sent[i]!.avatar));
    for (const m of first.slice(0, 3)) {
      const meta = await sharp(Buffer.from(m.avatar.split(",")[1]!, "base64")).metadata();
      expect(meta.orientation).toBe(6);
    }
    const second = adoptSavedStaffAvatars(first, first, cleanStaffAvatars(first));
    expect(second).toBe(first);
  });
});

describe("stored avatars for a save that starts before the screen has taken them in", () => {
  it("are what the server stored in place of what was sent, by the member as sent", () => {
    const sent = [ana, bo];
    const stored = storedStaffAvatars(sent, cleanStaffAvatars(sent));
    expect([...stored.values()]).toEqual(["AD"]);
    // The list still on screen sends the initials, not the photo again, so nothing more is replaced or reported.
    const next = withStoredStaffAvatars(sent, stored);
    expect(next).toEqual([{ ...ana, avatar: "AD" }, bo]);
    expect(staffPhotosReplacedByInitials(next, cleanStaffAvatars(next))).toBe(0);
    // Nothing stored differently, or lists that do not line up: nothing to take in.
    expect(storedStaffAvatars([bo], [bo]).size).toBe(0);
    expect(storedStaffAvatars(sent, [{ ...ana, avatar: "AD" }]).size).toBe(0);
    expect(withStoredStaffAvatars(sent, new Map())).toBe(sent);
  });
});

describe("staffPhotoReplacedMessage", () => {
  it("says what happened and what to do, for one photo or several", () => {
    expect(staffPhotoReplacedMessage(1)).toBe(
      "A staff photo's location details could not be removed, so it was replaced with initials. Add it again as a JPG, PNG or WEBP.",
    );
    expect(staffPhotoReplacedMessage(3)).toBe(
      "The location details of 3 staff photos could not be removed, so they were replaced with initials. Add them again as JPG, PNG or WEBP.",
    );
  });
});
