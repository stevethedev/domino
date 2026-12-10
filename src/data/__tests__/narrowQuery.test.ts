import { describe, expect, it } from "vitest";
import { issueNode } from "../../graph/buildGraph";
import { NO_ISSUE_FILTERS, NO_PRIORITY, UNASSIGNED, passesIssueFilters, type IssueFilters } from "../../graph/visible";
import type { GraphNode } from "../../graph/types";
import { defined, getOrThrow } from "../../lib/guards";
import { FixtureSource } from "../FixtureSource";
import { FixtureGitHubApi } from "../github/FixtureGitHubApi";
import { GitHubSource } from "../github/GitHubSource";
import { combineGitHubQuery } from "../github/query";
import type { JiraSource } from "../JiraSource";
import { combineJql } from "../jqlPresets";
import { mockConfig, mockGitHub, mockLinkTypes, mockSites } from "../mockData";
import { assigneeAccountsOf, narrowGitHub, narrowJql, type JiraNames } from "../narrowQuery";

const hide = (patch: Partial<IssueFilters>): IssueFilters => ({ ...NO_ISSUE_FILTERS, ...patch });
// A site that spells every name the tests hide as they do.
const anySpelling = { has: (): boolean => true, [Symbol.iterator]: (): Iterator<string> => [].values() };
const ANY_NAMES = { statuses: anySpelling, priorities: anySpelling } satisfies JiraNames;

describe("narrowJql", () => {
  it("writes nothing for filters that hide nothing", () => {
    expect(narrowJql(NO_ISSUE_FILTERS, ANY_NAMES)).toBe("");
  });

  it("leaves out hidden categories by id and statuses by name, leaving types to Domino", () => {
    expect(
      narrowJql(hide({ hiddenCategories: ["done", "unknown"], hiddenStatuses: ["In Review"], hiddenTypes: ["Epic", "Bug"] }), ANY_NAMES),
    ).toBe('statusCategory not in (3) AND status not in ("In Review")');
  });

  it("names only the statuses and priorities the site spells the same way, as JQL ignores case and the filters don't", () => {
    const names = { statuses: new Set(["In Review"]), priorities: new Set(["Low"]) };
    expect(
      narrowJql(hide({ hiddenStatuses: ["In review", "In Review", "Merged"], hiddenPriorities: ["low", "Low", NO_PRIORITY] }), names),
    ).toBe('status not in ("In Review") AND priority not in ("Low")');
  });

  it("leaves a status to Domino when the site has another spelling of it the filters show, as JQL would drop both", () => {
    const names = { statuses: new Set(["In Review", "In review"]), priorities: new Set(["Low", "low"]) };
    expect(narrowJql(hide({ hiddenStatuses: ["In Review"], hiddenPriorities: ["Low", NO_PRIORITY] }), names)).toBe("");
    expect(narrowJql(hide({ hiddenStatuses: ["In Review", "In review"], hiddenPriorities: ["Low", "low", NO_PRIORITY] }), names)).toBe(
      'status not in ("In Review", "In review") AND priority not in ("Low", "low")',
    );
  });

  it("escapes quotes and backslashes in names", () => {
    expect(narrowJql(hide({ hiddenStatuses: ['Say "hi"', "a\\b"] }), ANY_NAMES)).toBe('status not in ("Say \\"hi\\"", "a\\\\b")');
  });

  it("leaves out priorities only when tickets with none are hidden too, as `not in` drops those", () => {
    expect(narrowJql(hide({ hiddenPriorities: ["Low"] }), ANY_NAMES)).toBe("");
    expect(narrowJql(hide({ hiddenPriorities: ["Low", NO_PRIORITY] }), ANY_NAMES)).toBe('priority not in ("Low")');
    expect(narrowJql(hide({ hiddenPriorities: [NO_PRIORITY] }), ANY_NAMES)).toBe("");
  });

  it("leaves out assignees by account id, keeping unassigned tickets unless they're hidden", () => {
    const accounts = { Ada: ["acc-ada", "acc-ada-2"], Bo: ["acc-bo"] };
    expect(narrowJql(hide({ hiddenAssignees: ["Ada"] }), ANY_NAMES, accounts)).toBe(
      '(assignee not in ("acc-ada", "acc-ada-2") OR assignee is EMPTY)',
    );
    expect(narrowJql(hide({ hiddenAssignees: ["Ada", "Bo", UNASSIGNED] }), ANY_NAMES, accounts)).toBe(
      'assignee not in ("acc-ada", "acc-ada-2", "acc-bo")',
    );
    expect(narrowJql(hide({ hiddenAssignees: [UNASSIGNED] }), ANY_NAMES)).toBe("assignee is not EMPTY");
  });

  it("reads only a site's own names, so one like constructor without ids is left to Domino", () => {
    expect(narrowJql(hide({ hiddenAssignees: ["constructor", "toString"] }), ANY_NAMES, {})).toBe("");
  });

  it("leaves a hidden assignee without known account ids to Domino", () => {
    expect(narrowJql(hide({ hiddenAssignees: ["Ada"] }), ANY_NAMES)).toBe("");
    expect(narrowJql(hide({ hiddenAssignees: ["Ada", "Cy"] }), ANY_NAMES, { Ada: ["acc-ada"] })).toBe(
      '(assignee not in ("acc-ada") OR assignee is EMPTY)',
    );
  });
});

describe("assigneeAccountsOf", () => {
  const sites = mockConfig.sites;
  const node = (siteId: string, assigneeName?: string, assigneeAccountId?: string, ghost = false): GraphNode =>
    ({ siteId, assigneeName, assigneeAccountId, ghost }) as GraphNode;

  it("collects the ids behind hidden names on Jira sites, from full tickets and what's known", () => {
    const nodes = [
      node("acme", "Ada", "acc-ada"),
      node("acme", "Ada", "acc-ada-2"),
      node("acme", "Bo", "acc-bo"), // not hidden
      node("acme", "Ada", "acc-ghost", true),
      node("gh", "Ada", "ada-login"), // GitHub: left out
      node("acme"),
    ];
    expect(assigneeAccountsOf(nodes, ["Ada", "Cy", UNASSIGNED], sites, { acme: { Cy: ["acc-cy"], Bo: ["acc-bo"] } })).toEqual({
      acme: { Ada: ["acc-ada", "acc-ada-2"], Cy: ["acc-cy"] },
    });
    expect(assigneeAccountsOf(nodes, [], sites)).toEqual({});
  });

  it("forgets a known id the tickets now show under another name, as Jira would leave out that name's tickets", () => {
    const nodes = [node("acme", "Bo", "acc-ada")]; // Ada's account, renamed Bo
    expect(assigneeAccountsOf(nodes, ["Ada"], sites, { acme: { Ada: ["acc-ada", "acc-ada-2"] } })).toEqual({
      acme: { Ada: ["acc-ada-2"] },
    });
  });
});

describe("narrowGitHub", () => {
  it("writes closed, types and merged as search qualifiers, and leaves the rest to Domino", () => {
    expect(narrowGitHub(NO_ISSUE_FILTERS)).toBe("");
    expect(narrowGitHub(hide({ hiddenCategories: ["done"], hiddenTypes: ["Pull request"], hiddenStatuses: ["Merged", "Draft"] }))).toBe(
      "is:open is:issue -is:merged",
    );
    // Not `is:pr`: an issue with a type of its own (Bug, say) isn't an "Issue", so the filter shows it.
    expect(narrowGitHub(hide({ hiddenTypes: ["Issue"], hiddenAssignees: ["Ada"] }))).toBe("");
  });
});

/**
 * Against the fixtures: for each filter that hides one value, a site's search with the clauses must
 * still find every ticket the filter shows (and, where the clause is exact, only those).
 */
describe("narrowed searches keep everything the filters show", () => {
  const sites = new Map(mockConfig.sites.map((s) => [s.id, s]));
  const jira = new FixtureSource(mockSites, mockLinkTypes);
  const github = new GitHubSource(new FixtureGitHubApi(mockGitHub));

  async function check(
    source: JiraSource,
    siteId: string,
    base: string,
    narrowed: (f: IssueFilters, nodes: readonly GraphNode[]) => string,
  ): Promise<number> {
    const site = getOrThrow(sites, siteId);
    const all = (await source.fetchByJql(siteId, base)).issues;
    const nodes = all.map((i) => issueNode(i, site));
    const filters: IssueFilters[] = [
      ...[...new Set(nodes.map((n) => n.statusCategory))].map((c) => hide({ hiddenCategories: [c] })),
      ...[...new Set(nodes.map((n) => n.statusName))].map((s) => hide({ hiddenStatuses: [s] })),
      ...[...new Set(nodes.map((n) => n.issueType))].map((t) => hide({ hiddenTypes: [t] })),
      ...[...new Set(nodes.map((n) => n.priority?.name ?? NO_PRIORITY))].map((p) => hide({ hiddenPriorities: [p, NO_PRIORITY] })),
      ...[...new Set(nodes.map((n) => n.assigneeName ?? UNASSIGNED))].flatMap((a) => [
        hide({ hiddenAssignees: [a] }),
        hide({ hiddenAssignees: [a, UNASSIGNED] }),
      ]),
    ];
    let narrowedAny = 0;
    for (const f of filters) {
      const shown = nodes.filter((n) => passesIssueFilters(n, f)).map((n) => n.key);
      const found = (await source.fetchByJql(siteId, narrowed(f, nodes))).issues.map((i) => i.key);
      expect(found, JSON.stringify(f)).toEqual(expect.arrayContaining(shown));
      if (found.length < all.length) narrowedAny++;
    }
    return narrowedAny;
  }

  it("on Jira", async () => {
    const site = getOrThrow(sites, "acme");
    const base = site.baseJql ?? "";
    const narrowed = (f: IssueFilters, nodes: readonly GraphNode[]): string =>
      combineJql(base, narrowJql(f, ANY_NAMES, assigneeAccountsOf(nodes, f.hiddenAssignees, mockConfig.sites).acme));
    expect(await check(jira, "acme", base, narrowed)).toBeGreaterThan(0);
  });

  it("on Jira, leaving out exactly the hidden assignees", async () => {
    const site = getOrThrow(sites, "acme");
    const base = site.baseJql ?? "";
    const nodes = (await jira.fetchByJql("acme", base)).issues.map((i) => issueNode(i, site));
    const name = defined(nodes.find((n) => n.assigneeName)?.assigneeName, "an assignee");
    for (const hiddenAssignees of [[name], [name, UNASSIGNED], [UNASSIGNED]]) {
      const f = hide({ hiddenAssignees });
      const jql = combineJql(base, narrowJql(f, ANY_NAMES, assigneeAccountsOf(nodes, hiddenAssignees, mockConfig.sites).acme));
      const shown = nodes.filter((n) => passesIssueFilters(n, f)).map((n) => n.key);
      expect((await jira.fetchByJql("acme", jql)).issues.map((i) => i.key).sort(), jql).toEqual(shown.sort());
    }
  });

  it("keeps GitHub issues with a type of their own when Issue is hidden", async () => {
    const base = getOrThrow(sites, "gh").baseJql ?? "";
    const typed = (await github.fetchByJql("gh", base)).issues.filter(
      (i) => !["Issue", "Pull request"].includes(i.fields.issuetype?.name ?? ""),
    );
    expect(typed.length).toBeGreaterThan(0);
    const found = await github.fetchByJql("gh", combineGitHubQuery(base, narrowGitHub(hide({ hiddenTypes: ["Issue"] }))));
    expect(found.issues.map((i) => i.key)).toEqual(expect.arrayContaining(typed.map((i) => i.key)));
  });

  it("on GitHub", async () => {
    const site = getOrThrow(sites, "gh");
    const base = site.baseJql ?? "";
    expect(await check(github, "gh", base, (f) => combineGitHubQuery(base, narrowGitHub(f)))).toBeGreaterThan(0);
  });
});
