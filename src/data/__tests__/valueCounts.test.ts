import { describe, expect, it, vi } from "vitest";
import { issueNode } from "../../graph/buildGraph";
import type { GraphNode } from "../../graph/types";
import { NO_PRIORITY, UNASSIGNED } from "../../graph/visible";
import { getOrThrow } from "../../lib/guards";
import { FixtureSource } from "../FixtureSource";
import { FixtureGitHubApi } from "../github/FixtureGitHubApi";
import { GitHubSource } from "../github/GitHubSource";
import type { JiraSource } from "../JiraSource";
import { mockConfig, mockGitHub, mockLinkTypes, mockSites } from "../mockData";
import { assigneeAccountsOf } from "../narrowQuery";
import { countValues, MAX_COUNTED_VALUES, valueClause, type CountField } from "../valueCounts";

const sites = mockConfig.sites;

describe("valueClause", () => {
  it("writes Jira clauses by category id, name, empty field and account id", () => {
    expect(valueClause("category", "done", false)).toEqual({ add: "statusCategory = 3" });
    expect(valueClause("category", "unknown", false)).toBeNull();
    expect(valueClause("status", 'Say "hi"', false)).toEqual({ add: 'status = "Say \\"hi\\""' });
    expect(valueClause("priority", NO_PRIORITY, false)).toEqual({ add: "priority is EMPTY" });
    expect(valueClause("assignee", UNASSIGNED, false)).toEqual({ add: "assignee is EMPTY" });
    expect(valueClause("assignee", "Ada", false, { Ada: ["a1", "a2"] })).toEqual({ add: 'assignee in ("a1", "a2")' });
    expect(valueClause("assignee", "Ada", false)).toBeNull();
  });

  it("writes only what GitHub search can say exactly", () => {
    expect(valueClause("category", "inprogress", true)).toEqual({ add: "is:pr is:open" });
    expect(valueClause("category", "unknown", true)).toBe("none");
    expect(valueClause("status", "Merged", true)).toEqual({ add: "is:pr is:merged" });
    expect(valueClause("status", "Approved", true)).toBeNull();
    expect(valueClause("type", "Pull request", true)).toEqual({ add: "is:pr" });
    expect(valueClause("type", "Issue", true)).toBeNull();
    expect(valueClause("priority", NO_PRIORITY, true)).toEqual({ add: "" });
    expect(valueClause("priority", "High", true)).toBe("none");
    expect(valueClause("assignee", "Ada", true)).toBeNull();
  });
});

/** Against the fixtures: each count the sites give is exactly how many tickets Domino puts under the value. */
describe("countValues matches what the filters count", () => {
  const valueOf: Record<CountField, (n: GraphNode) => string> = {
    category: (n) => n.statusCategory,
    status: (n) => n.statusName,
    type: (n) => n.issueType,
    assignee: (n) => n.assigneeName ?? UNASSIGNED,
    priority: (n) => n.priority?.name ?? NO_PRIORITY,
  };

  async function check(source: JiraSource, siteId: string): Promise<number> {
    const site = getOrThrow(new Map(sites.map((s) => [s.id, s])), siteId);
    const query = site.baseJql ?? "";
    const nodes = (await source.fetchByJql(siteId, query)).issues.map((i) => issueNode(i, site));
    const accounts = assigneeAccountsOf(nodes, [...new Set(nodes.flatMap((n) => n.assigneeName ?? []))], sites);
    let exact = 0;
    for (const field of Object.keys(valueOf) as CountField[]) {
      const values = [...new Set(nodes.map(valueOf[field]))];
      const counts = await countValues(source, [{ siteId, query }], sites, field, values, accounts);
      for (const v of values) {
        const n = counts[v];
        if (n === null) continue;
        expect(n, `${field} ${v}`).toBe(nodes.filter((x) => valueOf[field](x) === v).length);
        exact++;
      }
    }
    return exact;
  }

  it("on Jira", async () => {
    expect(await check(new FixtureSource(mockSites, mockLinkTypes), "acme")).toBeGreaterThan(10);
  });

  it("on GitHub", async () => {
    expect(await check(new GitHubSource(new FixtureGitHubApi(mockGitHub)), "gh")).toBeGreaterThan(2);
  });
});

describe("countValues", () => {
  it("sums the sites, says null where one can't count or fails, and counts a bounded number of values", async () => {
    const source = new FixtureSource(mockSites, mockLinkTypes, new Set(["partner"]));
    const count = vi.spyOn(source, "countByJql");
    const searches = [
      { siteId: "acme", query: "project = CORE" },
      { siteId: "acme", query: "project = WEB" },
    ];
    const one = async (query: string): Promise<number> =>
      (await source.fetchByJql("acme", `(${query}) AND statusCategory = 3`)).issues.length;
    const both = await countValues(source, searches, sites, "category", ["done", "unknown"]);
    expect(both).toEqual({ done: (await one("project = CORE")) + (await one("project = WEB")), unknown: null }); // Jira can't count "unknown"
    const failing = await countValues(source, [{ siteId: "partner", query: "project = PAY" }], sites, "status", ["Done"]);
    expect(failing).toEqual({ Done: null });
    count.mockClear();
    const many = Array.from({ length: MAX_COUNTED_VALUES + 10 }, (_, i) => `S${i}`);
    expect(Object.keys(await countValues(source, [searches[0]], sites, "status", many))).toHaveLength(MAX_COUNTED_VALUES);
    expect(count).toHaveBeenCalledTimes(MAX_COUNTED_VALUES);
  });
});
