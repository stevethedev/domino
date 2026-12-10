import { describe, expect, it } from "vitest";
import type { SiteConfig } from "../../config/types";
import { noSitesShown, overCapHeadline } from "../canvasMessage";

const site = (id: string, enabled: boolean): SiteConfig => ({
  id,
  label: id,
  baseUrl: `https://${id}.atlassian.net`,
  auth: { type: "oauth3lo" },
  color: "#000000",
  enabled,
});

describe("noSitesShown", () => {
  it("tells no sites, all turned off and none selected apart", () => {
    expect(noSitesShown([])).toBe("none");
    expect(noSitesShown([site("a", false), site("b", false)])).toBe("all off");
    expect(noSitesShown([site("a", true), site("b", false)])).toBe("none selected");
  });
});

describe("overCapHeadline", () => {
  it("gives a query's exact count when every site was searched to the end", () => {
    expect(overCapHeadline({ counted: "matches", count: 1240, more: false })).toBe("Too many tickets: 1,240 match.");
  });

  it("says more than the count when a site had more than the overview limit", () => {
    expect(overCapHeadline({ counted: "matches", count: 4000, more: true })).toBe("Too many tickets: more than 4,000 match.");
  });

  it("says at least the count, not more, when a site's search failed: it may have matched none", () => {
    expect(overCapHeadline({ counted: "matches", count: 17, more: true, uncounted: true })).toBe("Too many tickets: at least 17 match.");
  });

  it("counts linked tickets when they're what went over", () => {
    expect(overCapHeadline({ counted: "nodes", count: 312, more: true })).toBe("Too many tickets: 312+ with the tickets they link to.");
  });
});
