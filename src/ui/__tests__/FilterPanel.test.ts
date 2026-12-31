import { describe, expect, it } from "vitest";
import type { ValueCount } from "../../data/valueCounts";
import type { GraphNode, Priority, Release, StatusCategory } from "../../graph/types";
import {
  byPriority,
  byProject,
  byRelease,
  byReporter,
  byStatus,
  countNote,
  countTitle,
  isNoneOnTheSites,
  valueCount,
} from "../FilterPanel";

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

describe("byReporter, byRelease and byProject", () => {
  const release = (name: string): Release => ({ uid: `a:version:${name}`, siteId: "a", name, released: false });
  const withReleases = (key: string, ...names: string[]): GraphNode => ({ ...node(key), releases: names.map(release) });

  it("lists reporters by count, with no reporter last however common it is", () => {
    const issues = [node("A-1"), node("A-2"), node("A-3"), { ...node("A-4"), reporterName: "Ana" }];
    expect(byReporter(issues)).toEqual([
      ["Ana", 1],
      ["", 3],
    ]);
  });

  it("counts an issue once under each of its releases, with no release last", () => {
    const issues = [withReleases("A-1", "1.0", "1.1"), withReleases("A-2", "1.1"), node("A-3"), node("A-4"), node("A-5")];
    expect(byRelease(issues)).toEqual([
      ["1.1", 2],
      ["1.0", 1],
      ["", 3],
    ]);
  });

  it("counts an issue once under a release name two of its versions share", () => {
    expect(byRelease([withReleases("A-1", "1.0", "1.0")])).toEqual([["1.0", 1]]);
  });

  it("lists Jira projects and GitHub repositories together, by count", () => {
    expect(byProject([node("CORE-1"), node("acme/web#2"), node("acme/web#3")])).toEqual([
      ["acme/web", 2],
      ["CORE", 1],
    ]);
  });
});

describe("counting with nothing counted on the sites (the uncountable menus' counter)", () => {
  it("marks each searched count as a lower bound and says the sites couldn't count them", () => {
    const listed: [string, number][] = [["Ana", 3]];
    expect(valueCount({}, "Ana", 3)).toEqual({ n: 3, atLeast: true });
    expect(countNote({}, listed, false)).toBe("The sites couldn't count these on the whole query: each is at least that many");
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

describe("valueCount", () => {
  it("shows the sites' count for the whole query where every site gave one", () => {
    expect(valueCount({ Done: { n: 12, exact: true } }, "Done", 3)).toEqual({ n: 12, atLeast: false });
    expect(valueCount({ Done: { n: 0, exact: true } }, "Done", null)).toEqual({ n: 0, atLeast: false });
  });

  it("marks a lower bound where some site couldn't count the value", () => {
    expect(valueCount({ Done: { n: 7, exact: false } }, "Done", 3)).toEqual({ n: 7, atLeast: true });
    expect(valueCount({ Done: { n: 0, exact: false } }, "Done", 3)).toEqual({ n: 3, atLeast: true });
  });

  it("marks the tickets searched's count as a lower bound for a value the sites didn't count", () => {
    expect(valueCount({ Other: { n: 4, exact: true } }, "Done", 3)).toEqual({ n: 3, atLeast: true });
    expect(valueCount({}, "constructor", 2)).toEqual({ n: 2, atLeast: true });
    expect(valueCount({}, "__proto__", 2)).toEqual({ n: 2, atLeast: true });
  });

  it("shows the tickets searched's count plainly until the sites have counted", () => {
    expect(valueCount(undefined, "Done", 3)).toEqual({ n: 3, atLeast: false });
  });

  it("is none where no ticket counted has the value", () => {
    expect(valueCount(undefined, "Done", null)).toBeNull();
    expect(valueCount({ Done: { n: 0, exact: false } }, "Done", null)).toBeNull();
  });
});

describe("isNoneOnTheSites", () => {
  it("is true only where every site counted none", () => {
    const counts = { Ann: { n: 0, exact: true }, Bo: { n: 0, exact: false }, Cy: { n: 2, exact: true } };
    expect(["Ann", "Bo", "Cy", "Dee", "constructor"].filter((v) => isNoneOnTheSites(counts, v))).toEqual(["Ann"]);
  });
});

describe("countNote", () => {
  const exact = (n: number): ValueCount => ({ n, exact: true });
  const partial = (n: number): ValueCount => ({ n, exact: false });

  it("says the counts are still coming while they are", () => {
    expect(countNote(undefined, [["a", 1]], false)).toBe("Counting on the sites…");
  });

  it("says the whole query was counted when every value has every site's count", () => {
    expect(
      countNote(
        { a: exact(3), b: exact(0) },
        [
          ["a", 1],
          ["b", null],
        ],
        false,
      ),
    ).toBe("Counted on the sites, for the whole query");
    expect(countNote({ a: exact(3) }, [["a", 1]], true)).toBe("Estimated on the sites, for the whole query");
  });

  it("says the counts marked + are lower bounds when some are", () => {
    // b: a site couldn't count it; c: past the values counted.
    expect(
      countNote(
        { a: exact(3), b: partial(2) },
        [
          ["a", 1],
          ["b", 1],
          ["c", 1],
        ],
        false,
      ),
    ).toBe("Counted on the sites, for the whole query; those marked + are at least that many");
  });

  it("says a + count on estimates is only about at least that many", () => {
    expect(
      countNote(
        { a: exact(3), b: partial(2) },
        [
          ["a", 1],
          ["b", 1],
        ],
        true,
      ),
    ).toBe("Estimated on the sites, for the whole query; those marked + are about at least that many");
    expect(countNote({ a: partial(2) }, [["a", 1]], true)).toBe(
      "The sites couldn't count these on the whole query: each is about at least that many",
    );
  });

  it("doesn't say the whole query was counted while a value marked – wasn't", () => {
    // Other: a site couldn't count it, and no ticket searched has it.
    expect(countNote({ Other: partial(0) }, [["Other", null]], false)).toBe(
      "The sites couldn't count these on the whole query; those marked – weren't counted",
    );
    // b: the same; c: past the values counted, so its tickets searched stand in.
    expect(
      countNote(
        { a: exact(3), b: partial(0) },
        [
          ["a", 1],
          ["b", null],
          ["c", 1],
        ],
        false,
      ),
    ).toBe("Counted on the sites, for the whole query; those marked + are at least that many, and those marked – weren't counted");
  });

  it("doesn't say the whole query was counted when no value was", () => {
    // GitHub's assignees: a site can't count any of them.
    expect(
      countNote(
        { a: partial(0), b: partial(0) },
        [
          ["a", 2],
          ["b", 1],
        ],
        false,
      ),
    ).toBe("The sites couldn't count these on the whole query: each is at least that many");
  });
});

describe("countTitle", () => {
  it("explains a + count, and that on estimates it is only about that many", () => {
    expect(countTitle({ n: 3, atLeast: true }, false)).toMatch(/^At least this many/);
    expect(countTitle({ n: 3, atLeast: true }, true)).toMatch(/^About at least this many: .*estimate/);
    expect(countTitle({ n: 3, atLeast: false }, true)).toBeUndefined();
    expect(countTitle(null, false)).toBe("Not counted: no ticket searched has it, and the sites haven't given a count");
  });
});
