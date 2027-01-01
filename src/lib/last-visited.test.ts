// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  LAST_VISITED_KEY,
  clearLastVisited,
  readLastVisited,
  rememberLastVisited,
} from "@/lib/last-visited";

/**
 * The home page ("/") sends a signed-in member on to the last page they visited. The staff consoles send a member who
 * is not staff home. Had a console been remembered, home would send the member straight back to it, and the console
 * would send them home again: the page bounced between "/" and "/superadmin" every 10 to 30 ms until it stopped
 * responding. So no staff console is ever remembered, and one stored by an older version is ignored when read.
 */

afterEach(() => {
  clearLastVisited();
});

/**
 * The routes that refuse an account by sending it home, read from their source: a staff route that does this and is
 * left out of the skip lists loops in the same way.
 */
function routesThatSendHome(): string[] {
  return routesWhoseSource(
    (src) => /navigate\(\{ to: "\/" \}\)/.test(src) && /access required/.test(src),
  );
}

/** The routes that forward an account into its staff console: restored, they would forward it into the loop. */
function routesThatForwardToAConsole(): string[] {
  return routesWhoseSource((src) => /staffHomeFor\(/.test(src) && /navigate\(/.test(src));
}

function routesWhoseSource(matches: (src: string) => boolean): string[] {
  const dir = "src/routes";
  const paths: string[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".tsx") || file.includes(".test.")) continue;
    const src = readFileSync(`${dir}/${file}`, "utf8");
    if (!matches(src)) continue;
    const path = /createFileRoute\("([^"]+)"\)/.exec(src)?.[1];
    if (path) paths.push(path);
  }
  return paths.sort();
}

describe("last visited: ordinary pages", () => {
  it.each(["/feed", "/games/g1", "/trainers/t1?tab=book", "/player-card/u1?clip=c1#reels"])(
    "remembers %j",
    (path) => {
      rememberLastVisited(path);
      expect(readLastVisited()).toBe(path);
    },
  );

  it("remembers a page whose name only begins like a console's", () => {
    rememberLastVisited("/administrators");
    expect(readLastVisited()).toBe("/administrators");
  });
});

describe("last visited: what a page keeps itself is not restored with its address", () => {
  it.each([
    ["/feed?sport=Tennis", "/feed"],
    ["/feed?q=park&sport=Tennis%2CSoccer&view=map", "/feed?q=park&view=map"],
    ["/feed?sort=nearest&day=today&dist=25&view=map", "/feed?view=map"],
    ["/feed?urgent=false&foryou=true&type=tryouts", "/feed?type=tryouts"],
    ["/players?q=&sport=Tennis&skill=&dist=25&view=map", "/players"],
    ["/players?sport=Tennis&post=p1", "/players?post=p1"],
    ["/teams?kind=team&sport=Tennis&avail=any", "/teams"],
    ["/trainers?sport=Tennis&venue=Harbor", "/trainers"],
    // Pages of one team or trainer keep nothing.
    ["/trainers/t1?tab=book", "/trainers/t1?tab=book"],
  ])("%s", (address, restored) => {
    rememberLastVisited(address);
    expect(readLastVisited()).toBe(restored);
    // Also one an older version stored.
    window.localStorage.setItem(LAST_VISITED_KEY, address);
    expect(readLastVisited()).toBe(restored);
  });
});

describe("last visited: the staff consoles are never remembered", () => {
  const STAFF = [
    "/superadmin",
    "/superadmin?tab=users",
    "/superadmin#overview",
    "/superadmin/",
    "/superadmin/anything",
    "/Superadmin",
    "/SUPERADMIN",
    "/admin",
    "/admin/",
    "/Admin",
    "/admin/audit",
    "/admin/child-safety",
    "/admin/compliance",
    "/admin/legal",
    "/admin/listings",
    "/admin/location-analytics",
    "/admin/moderation",
    "/admin/moderation?status=new",
    "/Admin/Moderation",
    // The router decodes the path before matching it, so these open the consoles too.
    "/%73uperadmin",
    "/%61dmin/audit",
    "/%53uperadmin",
    // /staff forwards staff straight into their console.
    "/staff",
    "/staff?choose=1",
    "/staff/",
    "/Staff",
  ];

  it.each(STAFF)("keeps the page before %j", (path) => {
    rememberLastVisited("/feed");
    rememberLastVisited(path);
    expect(readLastVisited()).toBe("/feed");
  });

  it.each(STAFF)("ignores %j when an older version stored it", (path) => {
    window.localStorage.setItem(LAST_VISITED_KEY, path);
    expect(readLastVisited()).toBeNull();
  });

  it("covers every route that sends an account home with an access-required toast", () => {
    const routes = routesThatSendHome();
    // superadmin.tsx and the 7 admin pages that check access themselves; a scan that finds none proves nothing.
    expect(routes).toEqual([
      "/admin/",
      "/admin/audit",
      "/admin/compliance",
      "/admin/legal",
      "/admin/listings",
      "/admin/location-analytics",
      "/admin/moderation",
      "/superadmin",
    ]);
    for (const route of routes) {
      // The router shows "/admin/" as "/admin"; both forms are checked.
      for (const path of new Set([route, route.replace(/\/$/, "")])) {
        rememberLastVisited("/feed");
        rememberLastVisited(path);
        expect(readLastVisited(), path).toBe("/feed");
      }
    }
  });

  it("covers every route that forwards an account into its staff console", () => {
    const routes = routesThatForwardToAConsole();
    expect(routes).toEqual(["/staff"]);
    for (const path of routes) {
      rememberLastVisited("/feed");
      rememberLastVisited(path);
      expect(readLastVisited(), path).toBe("/feed");
    }
  });
});
