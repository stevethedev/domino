import { describe, expect, it } from "vitest";
import { defined } from "../../lib/guards";
import type { RawIssue } from "../../data/jiraTypes";
import { buildGraph } from "../buildGraph";
import { collapseAll, collapseEpics, collapseParents, summaryUid } from "../collapse";
import { computeInsights, type Insights } from "../insights";
import type { Graph } from "../types";
import { BLOCKS, data, issue, link, site } from "./helpers";

const A = site("a");

function inEpic(key: string, epic: RawIssue | null, cat: "new" | "indeterminate" | "done" = "new"): RawIssue {
  const i = issue(key, cat);
  if (epic)
    i.fields.parent = {
      id: epic.id,
      key: epic.key,
      fields: { summary: epic.fields.summary, status: epic.fields.status, issuetype: { name: "Epic", hierarchyLevel: 1 } },
    };
  return i;
}

/** Epic E1 {a1 (done), a2} blocks epic E2 {b1}; a1 -> a2 inside E1; loose L-1 blocks b1. */
function sample(): { g: Graph; insights: Insights } {
  const [e1, e2] = [issue("E-1"), issue("E-2")];
  e1.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
  e2.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
  const [a1, a2, b1, loose] = [inEpic("A-1", e1, "done"), inEpic("A-2", e1), inEpic("B-1", e2), inEpic("L-1", null)];
  link("1", BLOCKS, a1, a2); // inside E1
  link("2", BLOCKS, a1, b1); // E1 -> E2, closed (A-1 done)
  link("3", BLOCKS, a2, b1); // E1 -> E2, open
  link("4", BLOCKS, loose, b1); // loose -> E2
  const g = buildGraph({ sites: [A], data: [data("a", [e1, e2, a1, a2, b1, loose])] });
  return { g, insights: computeInsights(g) };
}

/** Every epic in the graph, i.e. all of them folded. */
const everyEpic = (g: Graph): Set<string> => new Set(g.nodes.flatMap((n) => (!n.ghost && n.epic ? [n.epic.uid] : [])));

describe("collapseEpics", () => {
  it("replaces each epic and its issues with one summary node, keeping loose issues", () => {
    const { g, insights } = sample();
    const c = collapseEpics(g, insights, everyEpic(g));
    expect(c.graph.nodes.map((n) => n.uid).sort()).toEqual(["a:L-1", summaryUid("a:E-1"), summaryUid("a:E-2")].sort());
    const e1 = defined(
      c.graph.nodes.find((n) => n.uid === summaryUid("a:E-1")),
      "node",
    );
    expect(e1.rollup).toMatchObject({ members: ["a:A-1", "a:A-2"], done: 1, blocked: 0 });
    expect(e1.statusCategory).toBe("inprogress");
    expect(c.shownAs.get("a:A-2")).toBe(summaryUid("a:E-1"));
  });

  it("combines links between epics with total and open counts, and drops links inside an epic", () => {
    const { g, insights } = sample();
    const c = collapseEpics(g, insights, everyEpic(g));
    const e1e2 = defined(
      c.graph.edges.find((e) => e.source === summaryUid("a:E-1") && e.target === summaryUid("a:E-2")),
      "edge",
    );
    expect(e1e2.aggregate).toEqual({ links: 2, open: 1 });
    expect(
      defined(
        c.graph.edges.find((e) => e.source === "a:L-1"),
        "edge",
      ).aggregate,
    ).toEqual({ links: 1, open: 1 });
    expect(c.graph.edges).toHaveLength(2);
  });

  it("folds only the listed epics, leaving the others issue by issue", () => {
    const { g, insights } = sample();
    const c = collapseEpics(g, insights, new Set(["a:E-2"]));
    expect(c.graph.nodes.map((n) => n.uid)).toEqual(expect.arrayContaining(["a:A-1", "a:A-2", "a:E-1", summaryUid("a:E-2")]));
    expect(c.graph.edges.some((e) => e.id === "a:link:1")).toBe(true); // original edge, untouched
  });

  it("keeps a folded epic in its own lane: the summary carries the epic", () => {
    const { g, insights } = sample();
    const summary = collapseEpics(g, insights, new Set(["a:E-2"])).graph.nodes.find((n) => n.uid === summaryUid("a:E-2"));
    expect(summary?.epic?.uid).toBe("a:E-2");
  });

  it("changes nothing when no epic is folded", () => {
    const { g, insights } = sample();
    const c = collapseEpics(g, insights, new Set());
    expect(c.graph.nodes.map((n) => n.uid).sort()).toEqual(g.nodes.map((n) => n.uid).sort());
    expect(c.graph.edges).toHaveLength(g.edges.length);
  });

  it("detects cycles between epics", () => {
    const [e1, e2] = [issue("E-1"), issue("E-2")];
    e1.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
    e2.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
    const [x, y] = [inEpic("X-1", e1), inEpic("Y-1", e2)];
    link("1", BLOCKS, x, y);
    link("2", BLOCKS, y, x);
    const g = buildGraph({ sites: [A], data: [data("a", [e1, e2, x, y])] });
    expect(collapseEpics(g, computeInsights(g), everyEpic(g)).graph.cycles).toHaveLength(1);
  });
});

describe("collapseEpics edge cases", () => {
  it("handles an epic that is only loaded as a ghost (linked but not in scope)", () => {
    const epic = issue("E-1");
    epic.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
    const child = inEpic("A-1", epic);
    const other = issue("X-1");
    link("1", BLOCKS, other, epic, { out: true, in: false }); // E-1 appears only as a ghost of X-1's link
    const g = buildGraph({ sites: [A], data: [data("a", [child, other])] });
    expect(g.nodes.find((n) => n.uid === "a:E-1")?.ghost).toBe(true);
    const c = collapseEpics(g, computeInsights(g), everyEpic(g));
    const summary = defined(
      c.graph.nodes.find((n) => n.uid === summaryUid("a:E-1")),
      "node",
    );
    expect(summary).toMatchObject({ key: "E-1", ghost: false });
    expect(c.graph.nodes.some((n) => n.uid === "a:E-1")).toBe(false); // the ghost folds into its summary
    expect(
      defined(
        c.graph.edges.find((e) => e.source === "a:X-1"),
        "edge",
      ).target,
    ).toBe(summaryUid("a:E-1"));
  });

  it("an epic with no loaded children keeps the epic's own status", () => {
    const epic = issue("E-1", "done");
    epic.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
    const g = buildGraph({ sites: [A], data: [data("a", [epic])] });
    const summary = collapseEpics(g, computeInsights(g), everyEpic(g)).graph.nodes[0];
    expect(summary).toMatchObject({ statusCategory: "done", statusName: "Done" });
  });
});

describe("collapseParents", () => {
  const under = (child: RawIssue, parent: RawIssue): RawIssue => {
    child.fields.parent = { id: parent.id, key: parent.key, fields: { summary: parent.fields.summary, status: parent.fields.status } };
    return child;
  };
  /** Story S {s1 (done) {g}, s2}; s2 blocks X; g blocks X; s1 blocks s2 (inside S). */
  function stories(): { g: Graph; insights: Insights } {
    const story = issue("S-1");
    const s1 = under(issue("S-2", "done"), story);
    const s2 = under(issue("S-3"), story);
    const grand = under(issue("S-4"), s1);
    const x = issue("X-1");
    link("1", BLOCKS, s2, x);
    link("2", BLOCKS, grand, x);
    link("3", BLOCKS, s1, s2);
    const g = buildGraph({ sites: [A], data: [data("a", [story, s1, s2, grand, x])] });
    return { g, insights: computeInsights(g) };
  }

  it("keeps the parent as its own card with a rollup of everything under it, at any depth", () => {
    const { g, insights } = stories();
    const c = collapseParents(g, insights, new Set(["a:S-1"]));
    expect(c.graph.nodes.map((n) => n.uid).sort()).toEqual(["a:S-1", "a:X-1"]);
    const parent = defined(
      c.graph.nodes.find((n) => n.uid === "a:S-1"),
      "parent",
    );
    expect(parent.rollup).toMatchObject({ epicUid: "a:S-1", parent: true, members: ["a:S-2", "a:S-3", "a:S-4"], done: 1 });
    expect(parent.summary).toBe("Summary of S-1");
    expect(c.shownAs.get("a:S-4")).toBe("a:S-1");
  });

  it("combines links out of the folded parent and drops those inside it", () => {
    const { g, insights } = stories();
    const c = collapseParents(g, insights, new Set(["a:S-1"]));
    expect(c.graph.edges).toHaveLength(1);
    expect(c.graph.edges[0]).toMatchObject({ source: "a:S-1", target: "a:X-1", aggregate: { links: 2, open: 2 } });
  });

  it("draws one edge for a parent's own link and its sub-issues' links to the same issue, counting them all", () => {
    const { g, insights } = stories();
    const story = defined(
      g.nodes.find((n) => n.uid === "a:S-1"),
      "story",
    );
    // S-1 blocks X-1 itself too.
    const own = { ...defined(g.edges[0], "edge"), id: "own", source: story.uid, target: "a:X-1", linkId: "own" };
    const withOwn: Graph = { ...g, edges: [...g.edges, own] };
    const c = collapseParents(withOwn, insights, new Set(["a:S-1"]));
    expect(c.graph.edges).toHaveLength(1);
    expect(c.graph.edges[0].aggregate).toEqual({ links: 3, open: 3 });
    expect(c.edgeShownAs.get("own")).toBe(c.graph.edges[0].id);
    for (const e of withOwn.edges.filter((x) => x.target === "a:X-1")) expect(c.edgeShownAs.get(e.id)).toBe(c.graph.edges[0].id);
    // The link inside the folded parent isn't drawn.
    const inside = defined(
      withOwn.edges.find((e) => e.source === "a:S-2" && e.target === "a:S-3"),
      "inside",
    );
    expect(c.edgeShownAs.has(inside.id)).toBe(false);
  });

  it("folds an inner parent on its own, and into the outer one when both are folded", () => {
    const { g, insights } = stories();
    const inner = collapseParents(g, insights, new Set(["a:S-2"]));
    expect(inner.graph.nodes.map((n) => n.uid).sort()).toEqual(["a:S-1", "a:S-2", "a:S-3", "a:X-1"]);
    const both = collapseParents(g, insights, new Set(["a:S-1", "a:S-2"]));
    expect(both.shownAs.get("a:S-4")).toBe("a:S-1");
    expect(both.graph.nodes.some((n) => n.uid === "a:S-2")).toBe(false);
  });
});

describe("collapseAll", () => {
  it("is null with nothing folded", () => {
    const { g, insights } = sample();
    expect(collapseAll(g, insights, new Set(), new Set())).toBeNull();
  });

  it("folds epics, then parents on what's left, mapping each issue to where it ends up", () => {
    const { g, insights } = sample();
    // E-2 folds as an epic; E-1 folds as a parent (its issues are its children).
    const c = defined(collapseAll(g, insights, new Set(["a:E-2"]), new Set(["a:E-1"])), "collapsed");
    expect(c.graph.nodes.map((n) => n.uid).sort()).toEqual(["a:E-1", "a:L-1", summaryUid("a:E-2")].sort());
    expect(c.shownAs.get("a:A-2")).toBe("a:E-1");
    expect(c.shownAs.get("a:B-1")).toBe(summaryUid("a:E-2"));
    // E-1 -> E-2 carries both A links (1 open), counted through both folds.
    const edge = defined(
      c.graph.edges.find((e) => e.source === "a:E-1" && e.target === summaryUid("a:E-2")),
      "edge",
    );
    expect(edge.aggregate).toEqual({ links: 2, open: 1 });
    const original = defined(
      g.edges.find((e) => e.source === "a:A-2" && e.target === "a:B-1"),
      "original",
    );
    expect(c.edgeShownAs.get(original.id)).toBe(edge.id);
  });

  it("folds a folded epic's summary into its own folded parent, counting the epic's issues", () => {
    const init = issue("I-1");
    init.fields.issuetype = { name: "Initiative", hierarchyLevel: 2 };
    const epic = inEpic("E-1", init);
    epic.fields.issuetype = { name: "Epic", hierarchyLevel: 1 };
    const story = inEpic("S-1", epic, "done");
    const g = buildGraph({ sites: [A], data: [data("a", [init, epic, story])] });
    const c = defined(collapseAll(g, computeInsights(g), new Set(["a:E-1"]), new Set(["a:I-1"])), "collapsed");
    expect(c.graph.nodes.map((n) => n.uid)).toEqual(["a:I-1"]);
    expect(c.shownAs.get("a:S-1")).toBe("a:I-1");
    expect(c.shownAs.get("a:E-1")).toBe("a:I-1");
    const rollup = defined(c.graph.nodes[0].rollup, "rollup");
    expect([...rollup.members].sort()).toEqual(["a:E-1", "a:S-1"]);
    expect(rollup.done).toBe(1);
    expect(rollup.memberNodes.map((n) => n.uid).sort()).toEqual(["a:E-1", "a:S-1"]);
  });
});
