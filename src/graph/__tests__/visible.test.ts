import { describe, expect, it } from "vitest";
import type { RawIssue } from "../../data/jiraTypes";
import { buildGraph } from "../buildGraph";
import type { Release } from "../types";
import {
  NO_ISSUE_FILTERS,
  NO_PRIORITY,
  NO_RELEASE,
  NO_REPORTER,
  passesIssueFilters,
  projectOf,
  UNASSIGNED,
  visibleSubgraph,
  type ViewFilters,
} from "../visible";
import { BLOCKS, data, issue, link, site } from "./helpers";

const LINKS = { blocks: true, relates: true, duplicates: true, crossSite: true, hideImplied: false };
const assigned = (i: RawIssue, name: string | null, priority: string | null = null): RawIssue => ({
  ...i,
  fields: { ...i.fields, assignee: name ? { accountId: name, displayName: name } : null, priority: priority ? { name: priority } : null },
});

// A-1 (done, Ana, High) blocks A-2 (open, Bo, Low) blocks A-3 (open, unassigned, no priority);
// A-3 blocks X-9, which isn't loaded (a ghost).
const a1 = assigned(issue("A-1", "done"), "Ana", "High");
const a2 = assigned(issue("A-2", "indeterminate"), "Bo", "Low");
const a3 = assigned(issue("A-3"), null);
const x9 = issue("X-9");
link("1", BLOCKS, a1, a2);
link("2", BLOCKS, a2, a3);
link("3", BLOCKS, a3, x9, { out: true, in: false });
const graph = buildGraph({ sites: [site("a")], data: [data("a", [a1, a2, a3])] });
const keys = (f: Partial<ViewFilters["issues"]>): string[] =>
  visibleSubgraph(graph, { ...LINKS, issues: { ...NO_ISSUE_FILTERS, ...f } })
    .nodes.map((n) => n.key)
    .sort();

describe("visibleSubgraph with issue filters", () => {
  it("shows everything with no filters", () => {
    expect(keys({})).toEqual(["A-1", "A-2", "A-3", "X-9"]);
  });

  it("hides a status category, and the links to it", () => {
    const v = visibleSubgraph(graph, { ...LINKS, issues: { ...NO_ISSUE_FILTERS, hiddenCategories: ["done"] } });
    expect(v.nodes.map((n) => n.key).sort()).toEqual(["A-2", "A-3", "X-9"]);
    expect(v.edges.every((e) => !e.source.endsWith("A-1") && !e.target.endsWith("A-1"))).toBe(true);
  });

  it("hides by assignee, with unassigned as its own entry", () => {
    expect(keys({ hiddenAssignees: ["Bo"] })).toEqual(["A-1", "A-3", "X-9"]);
    // Hiding the only issue linked to the ghost drops the ghost too: nothing is left floating.
    expect(keys({ hiddenAssignees: [UNASSIGNED] })).toEqual(["A-1", "A-2"]);
  });

  it("hides by issue type", () => {
    expect(keys({ hiddenTypes: ["Story"] })).toEqual([]);
  });

  it("hides by status, within a category and across sites by name, placeholders included", () => {
    expect(keys({ hiddenStatuses: ["In Progress"] })).toEqual(["A-1", "A-3", "X-9"]);
    // X-9 isn't loaded, but its link says it's To Do, so it goes with A-3.
    expect(keys({ hiddenStatuses: ["To Do"] })).toEqual(["A-1", "A-2"]);
    expect(passesIssueFilters(graph.nodes[0], { ...NO_ISSUE_FILTERS, hiddenStatuses: ["In Review"] })).toBe(true);
  });

  it("hides by priority, with no priority as its own entry", () => {
    expect(keys({ hiddenPriorities: ["Low"] })).toEqual(["A-1", "A-3", "X-9"]);
    expect(keys({ hiddenPriorities: [NO_PRIORITY] })).toEqual(["A-1", "A-2"]);
  });

  it("applies assignee and priority filters only to loaded issues (ghosts have no known assignee)", () => {
    const ghost = graph.nodes.find((n) => n.ghost);
    expect(ghost && passesIssueFilters(ghost, { ...NO_ISSUE_FILTERS, hiddenAssignees: [UNASSIGNED] })).toBe(true);
    expect(ghost && passesIssueFilters(ghost, { ...NO_ISSUE_FILTERS, hiddenPriorities: [NO_PRIORITY] })).toBe(true);
  });

  it("hides by reporter, with no reporter as its own entry", () => {
    const loaded = graph.nodes.filter((n) => !n.ghost);
    const [ana, none] = [{ ...loaded[0], reporterName: "Ana" }, loaded[1]];
    expect(passesIssueFilters(ana, { ...NO_ISSUE_FILTERS, hiddenReporters: ["Ana"] })).toBe(false);
    expect(passesIssueFilters(none, { ...NO_ISSUE_FILTERS, hiddenReporters: ["Ana"] })).toBe(true);
    expect(passesIssueFilters(none, { ...NO_ISSUE_FILTERS, hiddenReporters: [NO_REPORTER] })).toBe(false);
  });

  it("hides by release only when every release an issue is in is hidden, with no release as its own entry", () => {
    const base = graph.nodes.filter((n) => !n.ghost)[0];
    const release = (name: string): Release => ({ uid: `a:version:${name}`, siteId: "a", name, released: false });
    const both = { ...base, releases: [release("1.0"), release("1.1")] };
    expect(passesIssueFilters(both, { ...NO_ISSUE_FILTERS, hiddenReleases: ["1.0"] })).toBe(true);
    expect(passesIssueFilters(both, { ...NO_ISSUE_FILTERS, hiddenReleases: ["1.0", "1.1"] })).toBe(false);
    expect(passesIssueFilters(both, { ...NO_ISSUE_FILTERS, hiddenReleases: [NO_RELEASE] })).toBe(true);
    expect(passesIssueFilters(base, { ...NO_ISSUE_FILTERS, hiddenReleases: [NO_RELEASE] })).toBe(false);
  });

  it("hides by project, ghosts included (their key says which)", () => {
    expect(keys({ hiddenProjects: ["X"] })).toEqual(["A-1", "A-2", "A-3"]);
    expect(keys({ hiddenProjects: ["A"] })).toEqual([]);
  });

  it("reads a Jira key's project and a GitHub key's repository", () => {
    expect(projectOf("CORE-12")).toBe("CORE");
    expect(projectOf("MY_PROJ-3")).toBe("MY_PROJ");
    expect(projectOf("acme/web-app#12")).toBe("acme/web-app");
  });

  it("applies reporter and release filters only to loaded issues", () => {
    const ghost = graph.nodes.find((n) => n.ghost);
    expect(ghost && passesIssueFilters(ghost, { ...NO_ISSUE_FILTERS, hiddenReporters: [NO_REPORTER] })).toBe(true);
    expect(ghost && passesIssueFilters(ghost, { ...NO_ISSUE_FILTERS, hiddenReleases: [NO_RELEASE] })).toBe(true);
  });

  it("filters a folded parent by its own fields, but never an epic-map summary card", () => {
    const parent = graph.nodes[0];
    const rollup = { epicUid: parent.uid, members: [], memberNodes: [], done: 0, blocked: 0, aging: 0 };
    const hideType = { ...NO_ISSUE_FILTERS, hiddenTypes: [parent.issueType] };
    expect(passesIssueFilters({ ...parent, rollup: { ...rollup, parent: true } }, hideType)).toBe(false);
    expect(passesIssueFilters({ ...parent, rollup }, hideType)).toBe(true);
  });

  it("keeps a folded parent that fails the filters when an issue folded into it passes them", () => {
    const parent = graph.nodes[0];
    const child = { ...parent, uid: "a:C-1", issueType: "Sub-task" };
    const rollup = {
      epicUid: parent.uid,
      parent: true as const,
      members: [child.uid],
      memberNodes: [child],
      done: 0,
      blocked: 0,
      aging: 0,
    };
    const hideType = { ...NO_ISSUE_FILTERS, hiddenTypes: [parent.issueType] };
    expect(passesIssueFilters({ ...parent, rollup }, hideType)).toBe(true);
    expect(passesIssueFilters({ ...parent, rollup }, { ...hideType, hiddenTypes: [parent.issueType, "Sub-task"] })).toBe(false);
  });
});

describe("implied links (transitive reduction of drawn blocking links)", () => {
  // A→B→C plus the implied shortcut A→C; C→D plus the implied A→D (through B and C).
  const [a, b, c, d] = ["A-1", "A-2", "A-3", "A-4"].map((k) => issue(k));
  link("1", BLOCKS, a, b);
  link("2", BLOCKS, b, c);
  link("3", BLOCKS, a, c);
  link("4", BLOCKS, c, d);
  link("5", BLOCKS, a, d);
  const g = buildGraph({ sites: [site("a")], data: [data("a", [a, b, c, d])] });
  const pairs = (f: Partial<ViewFilters>): string[] =>
    visibleSubgraph(g, { ...LINKS, issues: NO_ISSUE_FILTERS, ...f })
      .edges.map((e) => `${e.source.slice(2)}>${e.target.slice(2)}`)
      .sort();

  it("keeps every link when not simplifying", () => {
    expect(pairs({})).toEqual(["A-1>A-2", "A-1>A-3", "A-1>A-4", "A-2>A-3", "A-3>A-4"]);
  });

  it("drops links a longer drawn chain implies, and counts them", () => {
    expect(pairs({ hideImplied: true })).toEqual(["A-1>A-2", "A-2>A-3", "A-3>A-4"]);
    expect(visibleSubgraph(g, { ...LINKS, issues: NO_ISSUE_FILTERS, hideImplied: true }).implied).toBe(2);
  });

  it("keeps the shortcut when the issue in between is hidden", () => {
    // Hiding A-2 breaks A→A-2→A-3, so A→A-3 is no longer implied (and A→A-4 is now implied via A-3).
    const v = visibleSubgraph(
      buildGraph({
        sites: [site("a")],
        data: [
          data(
            "a",
            [a, b, c, d].map((i) => (i.key === "A-2" ? { ...i, fields: { ...i.fields, assignee: { displayName: "Hidden" } } } : i)),
          ),
        ],
      }),
      { ...LINKS, issues: { ...NO_ISSUE_FILTERS, hiddenAssignees: ["Hidden"] }, hideImplied: true },
    );
    expect(v.edges.map((e) => `${e.source.slice(2)}>${e.target.slice(2)}`).sort()).toEqual(["A-1>A-3", "A-3>A-4"]);
  });

  it("never drops links in a blocking cycle", () => {
    // X→Y→Z→X is a cycle; X→Z is also implied by X→Y→Z, but it's part of the cycle, so it stays.
    const [x, y, z] = ["X-1", "X-2", "X-3"].map((k) => issue(k));
    link("6", BLOCKS, x, y);
    link("7", BLOCKS, y, z);
    link("8", BLOCKS, z, x);
    link("9", BLOCKS, x, z);
    const cyc = buildGraph({ sites: [site("a")], data: [data("a", [x, y, z])] });
    const v = visibleSubgraph(cyc, { ...LINKS, issues: NO_ISSUE_FILTERS, hideImplied: true });
    expect(v.implied).toBe(0);
    expect(v.edges).toHaveLength(cyc.edges.length);
  });
});

describe("visibleSubgraph memoization", () => {
  it("returns the same result for the same graph and equal filters, and recomputes when they differ", () => {
    const f = { ...LINKS, issues: NO_ISSUE_FILTERS, hideImplied: true };
    const first = visibleSubgraph(graph, f);
    expect(visibleSubgraph(graph, { ...f })).toBe(first);
    expect(visibleSubgraph(graph, { ...f, hideImplied: false })).not.toBe(first);
  });
});
