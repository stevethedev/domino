import { describe, expect, it } from "vitest";
import type { SiteConfig } from "../../config/types";
import { issueNode } from "../../graph/buildGraph";
import { issue } from "../../graph/__tests__/helpers";
import { NO_ISSUE_FILTERS } from "../../graph/visible";
import { isCutShort, narrowingOf, noSitesShown, overCapHeadline } from "../canvasMessage";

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

  it("gives the sites' estimate when they made one", () => {
    expect(overCapHeadline({ counted: "matches", count: 4000, more: true, about: 14_210 })).toBe("Too many tickets: about 14,210 match.");
  });

  it("says at least the count, not more, when a site's search failed: it may have matched none", () => {
    expect(overCapHeadline({ counted: "matches", count: 17, more: true, uncounted: true })).toBe("Too many tickets: at least 17 match.");
    expect(overCapHeadline({ counted: "matches", count: 17, more: true, uncounted: true, about: 900 })).toBe(
      "Too many tickets: at least 17 match.",
    );
  });

  it("counts linked tickets when they're what went over", () => {
    expect(overCapHeadline({ counted: "nodes", count: 312, more: true })).toBe("Too many tickets: 312+ with the tickets they link to.");
  });
});

describe("isCutShort", () => {
  it("is a search that counted only its first tickets: past the overview limit, or short of its exact total", () => {
    const matches = { counted: "matches" as const, count: 1500, more: false };
    expect(isCutShort(matches)).toBe(false);
    expect(isCutShort({ ...matches, more: true })).toBe(true);
    expect(isCutShort({ ...matches, short: true })).toBe(true); // GitHub's 1,000 of 1,500
    expect(isCutShort({ counted: "nodes", count: 30, more: true })).toBe(false);
    // Short of its total even when it was the links that went over.
    expect(isCutShort({ counted: "nodes", count: 30, more: true, short: true })).toBe(true);
  });
});

describe("narrowingOf", () => {
  const nodes = [
    issueNode(issue("A-1", "done"), site("a", true)),
    issueNode(issue("A-2"), site("a", true)),
    issueNode(issue("A-3"), site("a", true)),
  ];
  const hideDone = { ...NO_ISSUE_FILTERS, hiddenCategories: ["done" as const] };
  const matches = { counted: "matches" as const, count: 3, more: false };

  it("counts what the Display filters show, against the limit", () => {
    expect(narrowingOf(matches, nodes, hideDone, 2)).toEqual({ kind: "fits", count: 2 });
    expect(narrowingOf(matches, nodes, hideDone, 1)).toEqual({ kind: "over", count: 2 });
  });

  it("says nothing without filters, or without the query's tickets", () => {
    expect(narrowingOf(matches, nodes, NO_ISSUE_FILTERS, 2)).toEqual({ kind: "none" });
    expect(narrowingOf(matches, undefined, hideDone, 2)).toEqual({ kind: "none" });
  });

  it("says when the tickets fit but the ones they link to went over", () => {
    expect(narrowingOf({ counted: "nodes", count: 9, more: true }, nodes, hideDone, 2)).toEqual({ kind: "links" });
    expect(narrowingOf({ counted: "nodes", count: 9, more: true }, undefined, hideDone, 2)).toEqual({ kind: "none" });
  });

  it("can't count what a search the filters narrowed left out, once they show more than it did", () => {
    const searched = { ...matches, searchedWith: { ...NO_ISSUE_FILTERS, hiddenCategories: ["inprogress" as const] } };
    // In Progress was hidden from the search but shows now: the overview doesn't have those tickets.
    expect(narrowingOf(searched, nodes, hideDone, 2)).toEqual({ kind: "incomplete" });
    // Hiding at least what the search did, the overview has every ticket that could show.
    expect(narrowingOf(searched, nodes, { ...NO_ISSUE_FILTERS, hiddenCategories: ["done", "inprogress"] }, 2)).toEqual({
      kind: "fits",
      count: 2,
    });
  });

  it("can't count a search that stopped short of its exact total, as GitHub's does at 1,000", () => {
    expect(narrowingOf({ ...matches, short: true }, nodes, hideDone, 2)).toEqual({ kind: "incomplete" });
    // Even when the ones they link to went over: hiding more or loading again can't complete the search.
    expect(narrowingOf({ counted: "nodes", count: 9, more: true, short: true }, nodes, hideDone, 2)).toEqual({ kind: "incomplete" });
  });

  it("can't count a search a site cut short", () => {
    expect(narrowingOf({ ...matches, more: true }, nodes, hideDone, 2)).toEqual({ kind: "incomplete" });
    // Without filters, the canvas offers them: they narrow the search itself, so it may then end.
    expect(narrowingOf({ ...matches, more: true }, nodes, NO_ISSUE_FILTERS, 2)).toEqual({ kind: "none" });
  });
});
