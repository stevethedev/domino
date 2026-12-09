import { describe, expect, it } from "vitest";
import type { GraphNode, Priority, StatusCategory } from "../../graph/types";
import { byPriority, byStatus, countNote, shownCount } from "../FilterPanel";

const node = (key: string, priority?: Priority): GraphNode => ({
  uid: `a:${key}`,
  siteId: "a",
  siteLabel: "a",
  key,
  summary: key,
  issueType: "Story",
  statusName: "To Do",
  statusCategory: "todo",
  url: "",
  ghost: false,
  priority,
});

describe("byPriority", () => {
  it("lists priorities in the site's order, then unranked ones by count, then no priority", () => {
    const issues = [
      node("A-1"),
      node("A-2", { name: "Custom" }),
      node("A-3", { name: "Low", rank: 3 }),
      node("A-4", { name: "Odd" }),
      node("A-5", { name: "Odd" }),
      node("A-6", { name: "Highest", rank: 0 }),
    ];
    expect(byPriority(issues)).toEqual([
      ["Highest", 1],
      ["Low", 1],
      ["Odd", 2],
      ["Custom", 1],
      ["", 1],
    ]);
  });

  it("ranks a name shared by sites with different orders by its most severe place", () => {
    const issues = [
      node("A-1", { name: "Major", rank: 4 }),
      node("B-1", { name: "Major", rank: 1 }),
      node("A-2", { name: "High", rank: 2 }),
    ];
    expect(byPriority(issues).map(([name]) => name)).toEqual(["Major", "High"]);
  });
});

describe("byStatus", () => {
  const status = (key: string, statusName: string, statusCategory: StatusCategory): GraphNode => ({
    ...node(key),
    statusName,
    statusCategory,
  });

  it("lists statuses by category (to do, in progress, done), most common first within each", () => {
    const issues = [
      status("A-1", "Done", "done"),
      status("A-2", "In Review", "inprogress"),
      status("A-3", "Approved", "inprogress"),
      status("A-4", "Approved", "inprogress"),
      status("A-5", "Backlog", "todo"),
      status("A-6", "Mystery", "unknown"),
    ];
    expect(byStatus(issues)).toEqual([
      ["Backlog", 1],
      ["Approved", 2],
      ["In Review", 1],
      ["Done", 1],
      ["Mystery", 1],
    ]);
  });
});

describe("values the sites list", () => {
  it("adds statuses the tickets counted don't have, uncounted, in their category's place", () => {
    const issues = [{ ...node("A-1"), statusName: "Done", statusCategory: "done" as const }];
    const more = [
      { name: "Backlog", category: "todo" as const },
      { name: "Done", category: "done" as const },
      { name: "Review", category: "inprogress" as const },
    ];
    expect(byStatus(issues, more)).toEqual([
      ["Backlog", null],
      ["Review", null],
      ["Done", 1],
    ]);
  });

  it("adds priorities in the sites' order, uncounted", () => {
    const issues = [node("A-1", { name: "Low", rank: 3 }), node("A-2")];
    expect(
      byPriority(issues, [
        { name: "Highest", rank: 0 },
        { name: "Low", rank: 3 },
      ]),
    ).toEqual([
      ["Highest", null],
      ["Low", 1],
      ["", 1],
    ]);
  });
});

describe("countNote", () => {
  it("says the counts are still coming while they are", () => {
    expect(countNote(undefined, ["a"], false)).toBe("Counting on the sites…");
  });

  it("says the whole query was counted only when every value has the sites' count", () => {
    expect(countNote({ a: 3, b: 0 }, ["a", "b"], false)).toBe("Counted on the sites, for the whole query");
    expect(countNote({ a: 3, b: 0 }, ["a", "b"], true)).toBe("Estimated on the sites, for the whole query");
  });

  it("says which counts fell back to the tickets searched", () => {
    // b failed, and c is past the values counted.
    expect(countNote({ a: 3, b: null }, ["a", "b", "c"], false)).toBe(
      "Counted on the sites, for the whole query, where they could; the rest from the tickets searched",
    );
    // GitHub's assignees: a site can't count any of them.
    expect(countNote({ a: null, b: null }, ["a", "b"], false)).toBe("Counted from the tickets searched: the sites couldn't count these");
  });
});

describe("shownCount", () => {
  it("shows the sites' count where they gave one, else the tickets searched's", () => {
    expect(shownCount({ a: 4, b: null }, "a", 1)).toBe(4);
    expect(shownCount({ a: 4, b: null }, "b", 1)).toBe(1);
    expect(shownCount(undefined, "a", 1)).toBe(1);
  });

  it("takes only a value's own count, so __proto__ past the counted values keeps its searched count", () => {
    expect(shownCount({ a: 4 }, "__proto__", 2)).toBe(2);
    expect(shownCount({ a: 4 }, "constructor", null)).toBeNull();
  });
});
